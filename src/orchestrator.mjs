import { MekoClient } from './meko-client.mjs';
import { analyzePostgresWorkload } from './pg-analyzer.mjs';
import { AGENTS, PAIRS, INCIDENT_SCENARIOS, BENCHMARK_LABEL } from './scenarios.mjs';
import { aggregate, compare, handoff } from './benchmark.mjs';
import { canonicalJson, checksum } from './integrity.mjs';

export { AGENTS, PAIRS, INCIDENT_SCENARIOS, BENCHMARK_LABEL };
const fail = (message, status = 400) => { throw Object.assign(Error(message), { status }); };
const agentIds = ['triage-agent', 'patch-agent', 'postmortem-agent'];
const PACK_NAME = 'TraceOps Yugabyte War Room v2';

export class TraceOpsOrchestrator {
  #init;
  #busy = false;
  constructor(options = {}) {
    this.meko = options.mekoClient || new MekoClient(options);
    this.defaultPack = options.datapackId ?? this.meko.defaultDatapackId;
    this.datapackId = this.defaultPack;
    this.incidentRuns = {};
    this.rounds = {};
    this.initialized = false;
  }

  async #exclusive(operation) {
    if (this.#busy) fail('An incident or review is already in progress', 409);
    this.#busy = true;
    try { return await operation(); } finally { this.#busy = false; }
  }

  async #call(tool, options) {
    return (await this.meko.callTool(tool, { datapack_id: this.datapackId, ...options })).result;
  }

  async #initialize() {
    const live = this.meko.getMode() === 'remote';
    const control = await this.#call('conversation_create', {
      title: 'TraceOps control', session_id: 'traceops-control-v2', agent_id: 'traceops-control'
    });
    const trace = { conversation_id: control.conversationId };
    if (!live || !this.datapackId) {
      const list = await this.#call('datapack_list', { ...trace, query: PACK_NAME });
      const existing = list.datapacks.find(dp => dp.name === PACK_NAME);
      const selected = existing || await this.#call('datapack_create', { ...trace, name: PACK_NAME });
      this.datapackId = selected.datapackId;
    }
    const pack = await this.#call('datapack_describe', trace);
    if (pack.datapackId !== this.datapackId) fail('Meko returned a different datapack', 502);
    this.initialized = true;
  }

  async ensureInitialized() {
    this.#init ??= this.#initialize().catch(error => { this.#init = null; throw error; });
    return this.#init;
  }

  async reset() {
    return this.#exclusive(async () => {
      if (this.#init) await this.#init;
      this.meko.resetMirror();
      this.incidentRuns = {};
      this.rounds = {};
      this.initialized = false;
      this.#init = null;
      this.datapackId = this.defaultPack;
      if (!this.meko.mcpUrl) await this.ensureInitialized();
      return this.getState();
    });
  }

  async runIncident(incidentId = 'INC-201', options = {}) {
    return this.#exclusive(async () => {
      if (!Object.hasOwn(INCIDENT_SCENARIOS, incidentId)) fail('Unknown incident scenario');
      if (options.autoPromote) fail('Automatic promotion is disabled. Review each memory first.');
      const transport = this.meko.transport, prior = transport.onFrame;
      if (options.onFrame) transport.onFrame = options.onFrame;
      try {
        await this.ensureInitialized();
        return await this.#run(INCIDENT_SCENARIOS[incidentId], options);
      } finally {
        transport.onFrame = prior;
      }
    });
  }

  async #run(scenario, { pruneRejected = true, onProgress } = {}) {
    const pair = PAIRS[scenario.pair], incidentId = scenario.id;
    const cold = pair.cold === incidentId;
    const round = (this.rounds[pair.id] || 0) + Number(cold);
    const steps = [], candidates = [], usage = [], conversations = [];
    const stage = async index => {
      await onProgress?.({ type: 'stage', index, incidentId, agent: AGENTS[index], steps: structuredClone(steps) });
      const result = await this.#call('conversation_create', {
        title: `${incidentId} · ${AGENTS[index]}`, agent_id: agentIds[index], run_id: incidentId
      });
      conversations[index] = { conversation_id: result.conversationId, agent_id: agentIds[index], incident_id: incidentId };
      return conversations[index];
    };
    const step = (key, index, action, detail, status, cost) => steps.push({
      step: steps.length + 1, key, agent: AGENTS[index], agentId: agentIds[index], action, detail, status,
      inputTokens: cost[0], outputTokens: cost[1]
    });
    const remember = async (actor, key, title, observation, traceType) => {
      // A promoted memory can be retrieved as a standalone knowledge chunk.
      // Include its topic, verdict, and symptom signature in the indexed text itself.
      const verdict = traceType === 'verified_fix' ? 'Verified' : 'Rejected';
      const text = `${pair.title} · ${verdict} — ${title}. ${observation} Symptoms: ${pair.query}.`;
      const item = await this.#call('memory_add', { ...actor, pair: pair.id, round, key, title, text,
        trace_type: traceType, scope: 'private', candidate_for_promotion: true, tags: pair.query.split(' ') });
      candidates.push(item.memoryId);
      return item.memoryId;
    };

    const triage = await stage(0);
    const query = { ...triage, query: pair.query, limit: 30 };
    // The only private query is confined to the new conversation. Context and
    // knowledge searches feed recall through reviewed IDs from this round.
    await this.#call('memory_search', { ...query, scope: 'private', run_id: triage.conversation_id });
    const approved = new Map();
    if (!cold) {
      const context = await this.#call('context_search', { ...query, scope: 'shared' });
      const kb = await this.#call('knowledgebase_search', { ...query, scope: 'shared' });
      const ids = new Set(this.incidentRuns[pair.cold]?.candidateMemoryIds || []);
      for (const m of [...context.memories, ...kb.memories]) {
        if (m.scope === 'shared' && m.pair === pair.id && m.incidentId === pair.cold
            && m.round === round && ids.has(m.memoryId) && (m.key === 'fix' || pruneRejected)) approved.set(m.key, m);
      }
    }
    const fix = approved.get('fix');
    const skipped = pair.dead.filter(d => approved.has(d.key)).map(d => d.key);
    step('triage', 0, cold ? 'Open incident' : 'Search reviewed context',
      cold ? scenario.alert : `${approved.size} approved matches used. ${skipped.length} repeated hypotheses pruned.`,
      approved.size ? 'promoted' : 'completed', pair.costs.triage);

    for (const d of pair.dead) {
      if (approved.has(d.key)) continue;
      if (cold) await remember(triage, d.key, d.title, d.detail, 'rejected_hypothesis');
      step(d.key, 0, d.title, d.detail, 'rejected', d.cost);
    }

    const analysis = analyzePostgresWorkload(scenario);
    if (!pair.checks.every(rule => analysis.findings.some(f => f.id === rule))) fail('Scenario evidence did not verify', 500);
    if (!fix) step('diagnose', 0, pair.cause, pair.evidence, 'verified', pair.costs.diagnose);
    const diagnostic = await this.#call('artifact_put', { ...triage, filename: incidentId + '-diagnosis.json',
      content: canonicalJson(analysis), content_type: 'application/json' });
    await this.#call('conversation_add_message', { ...triage, input: scenario.alert,
      output: `${analysis.summary}. Evidence ${diagnostic.artifactId}` });

    const patcher = await stage(1);
    const artifact = await this.#call('artifact_get', { ...patcher, content_hash: diagnostic.artifactId });
    const { checksum: digest, ...report } = JSON.parse(artifact.content);
    if (digest !== analysis.checksum || checksum(report) !== digest) fail('Diagnosis checksum mismatch', 502);
    if (!fix) step('design', 1, 'Prepare runbook', pair.runbook, 'verified', pair.costs.design);
    const patch = await this.#call('artifact_put', { ...patcher, filename: incidentId + '-proposal.sql',
      content_type: 'application/sql', content: scenario.patch });
    const patchAnalysis = analyzePostgresWorkload({ sql: scenario.patch });
    if (patchAnalysis.findings.length) fail('Proposed patch failed static checks', 500);
    const candidateMemoryId = cold ? await remember(patcher, 'fix', pair.remedy, pair.runbook, 'verified_fix') : null;
    const rule = fix?.content || pair.runbook;
    step('verify', 1, fix ? 'Verify recalled runbook' : 'Verify proposed patch', rule, 'verified', pair.costs.verify);
    await this.#call('conversation_add_message', { ...patcher, input: diagnostic.artifactId,
      output: `Static checks passed for ${patch.artifactId}. No database execution.` });
    const thread = await this.#call('conversation_get', { ...patcher, include_messages: true });
    if (!thread.messages.some(msg => msg.output?.includes(patch.artifactId))) fail('Patch handoff could not be verified', 502);

    const postmortem = await stage(2);
    for (const s of steps) {
      const entry = await this.meko.recordUsage({
        ...postmortem, datapack_id: this.datapackId, agent_id: s.agentId, step: s.key,
        name: `benchmark/${incidentId}/${s.key}`, input_tokens: s.inputTokens, output_tokens: s.outputTokens,
        total_tokens: s.inputTokens + s.outputTokens, model: 'traceops-protocol-fixture-v2'
      });
      usage.push(entry);
    }
    const totalTokens = usage.reduce((sum, u) => sum + u.totalTokens, 0);
    const deadEndsCount = steps.filter(s => s.status === 'rejected').length;
    await this.#call('conversation_add_message', { ...postmortem, input: 'Close the deterministic protocol trace',
      output: `${steps.length} steps, ${deadEndsCount} dead ends, ${totalTokens} fixture tokens.` });
    const run = {
      incidentId, pair: pair.id, round, title: scenario.title, serviceName: scenario.serviceName,
      mode: cold ? 'cold-start' : !approved.size ? 'recall-miss' : fix && skipped.length === pair.dead.length ? 'warm-recall' : 'partial-recall',
      sharedRecallHit: approved.size > 0, recalledMemoryIds: [...approved.values()].map(m => m.memoryId),
      candidateMemoryId, candidateMemoryIds: candidates, skipped, pruneRejected: cold ? false : pruneRejected,
      stepsCount: steps.length, deadEndsCount, totalTokens, steps, usage, analysis, patchArtifactId: patch.artifactId,
      diagnosticArtifactId: diagnostic.artifactId, conversationIds: conversations.map(c => c.conversation_id)
    };
    if (cold) {
      this.rounds[pair.id] = round;
      delete this.incidentRuns[pair.warm];
    }
    this.incidentRuns[incidentId] = run;
    return structuredClone(run);
  }

  async #review(memoryIds, { approvedBy, note } = {}, revoke) {
    return this.#exclusive(async () => {
      if (typeof approvedBy !== 'string' || !approvedBy.trim()) fail('A human reviewer is required');
      if (!Array.isArray(memoryIds) || !memoryIds.length || new Set(memoryIds).size !== memoryIds.length) fail('Select unique memories');
      const targets = memoryIds.map(id => {
        const memory = this.meko.mirror.memories.find(m => m.memoryId === id);
        if (!memory || !this.incidentRuns[memory.incidentId]?.candidateMemoryIds.includes(id)) fail('Unknown or archived memory', 404);
        if (memory.scope !== (revoke ? 'shared' : 'private')) fail('Review is stale', 409);
        return memory;
      });
      const reviewed = [];
      for (const m of targets) {
        const policy = { approvedBy, note, datapackId: this.datapackId };
        const result = revoke ? this.meko.revokeMemory(m.memoryId, policy)
          : m.blocked ? this.meko.restoreRecall(m.memoryId, policy)
          : await this.#call('memory_promote', { memory_ids: [m.memoryId], approved_by: approvedBy,
            note, conversation_id: m.conversationId, agent_id: m.agentId });
        reviewed.push(result);
        // Never leave a comparison claiming the previous policy is current.
        delete this.incidentRuns[PAIRS[m.pair].warm];
      }
      return reviewed;
    });
  }

  async promoteMemory(id, options) { return (await this.#review([id], options, false))[0]; }
  async promoteMemories(ids, options) { return this.#review(ids, options, false); }
  async revokeMemory(id, options) { return (await this.#review([id], options, true))[0]; }

  async analyzeCustomSql({ sql = '', explain = '', title = 'custom-migration', share = false } = {}) {
    return this.#exclusive(async () => {
      const analysis = analyzePostgresWorkload({ sql, explain, serviceName: title });
      if (this.meko.mcpUrl && !share) return { analysis, recalledContext: [], patchArtifactId: null };
      await this.ensureInitialized();
      const agent_id = 'triage-agent';
      const { conversationId } = await this.#call('conversation_create', { title, agent_id });
      const trace = { conversation_id: conversationId, agent_id, incident_id: 'CUSTOM' };
      const ctx = await this.#call('context_search', { ...trace, scope: 'shared',
        query: analysis.findings.map(f => f.title).join(' ') || 'SQL review', limit: 4 });
      const art = await this.#call('artifact_put', { ...trace, filename: `${title.replace(/[^\w-]/g, '_')}-patch.sql`,
        content_type: 'application/sql', content: analysis.safeSqlPatch });
      return { analysis, recalledContext: ctx.results, patchArtifactId: art.artifactId };
    });
  }

  getBenchmark(pairId = 'A') {
    if (!Object.hasOwn(PAIRS, pairId)) fail('Invalid pair');
    const pair = PAIRS[pairId];
    return compare(this.incidentRuns[pair.cold], this.incidentRuns[pair.warm]);
  }

  getState() {
    const m = this.meko.mirror;
    const benchmarks = Object.fromEntries(Object.keys(PAIRS).map(id => [id, this.getBenchmark(id)]));
    const active = new Set(Object.values(this.incidentRuns).flatMap(run => run.candidateMemoryIds));
    const memories = m.memories.filter(memory => active.has(memory.memoryId));
    const counts = this.meko._getDatapackCounts(this.datapackId);
    counts.sharedMemories = memories.filter(item => item.scope === 'shared').length;
    counts.privateMemories = memories.length - counts.sharedMemories;
    counts.decisionTraces = memories.length;
    return structuredClone({
      mode: this.meko.getMode(), modeLabel: this.meko.modeLabel, usageMode: this.meko.usageMode,
      mcpUrl: this.meko.mcpUrl || null, datapackId: this.datapackId, datapack: m.datapacks.get(this.datapackId) || null,
      counts, memories, reviews: m.reviews, decisionTraces: m.decisionTraces.filter(t => active.has(t.memoryId)),
      knowledgeBase: m.knowledgeBase, artifacts: [...m.artifacts.values()].map(({ row, content_base64, ...art }) => art),
      conversations: [...m.conversations.values()], tokenUsage: m.tokenUsage, toolLog: m.toolLog,
      incidentRuns: this.incidentRuns, benchmark: benchmarks.A, benchmarks, aggregate: aggregate(benchmarks)
    });
  }

  exportPacket() { return handoff(this.getState()); }
}
