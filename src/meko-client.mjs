import { McpTransport } from './transport.mjs';
import { base64, canRead, counts, newStore, simulate, unbase64, uuid } from './mirror.mjs';
import { sha256 } from './integrity.mjs';

export const MODE_LABEL = Object.freeze({
  mirror: 'Deterministic Local Meko Protocol Mirror',
  remote: 'Live Meko MCP Server (MEKO_MCP_URL)'
});

// Only documented arguments cross the wire. Local review, incident and
// visibility fields are policy inputs, not invented MCP parameters.
const common = 'conversation_id datapack_id agent_id';
const fields = {
  datapack_create: 'name conversation_id folder_id datapack_id',
  datapack_list: 'conversation_id query limit datapack_id',
  datapack_describe: 'datapack_id include_status conversation_id',
  conversation_create: 'agent_id title run_id metadata session_id datapack_id',
  conversation_add_message: common + ' input output plan reasoning metadata seed',
  conversation_get: common + ' include_messages limit offset',
  memory_add: common + ' text metadata run_id',
  memory_search: common + ' query limit run_id',
  memory_promote: common + ' memory_ids',
  artifact_put: common + ' filename content_base64 content_type',
  artifact_get: common + ' content_hash',
  knowledgebase_search: common + ' query limit',
  context_search: common + ' query limit force_source',
  track_token_usage: 'conversation_id name input_tokens output_tokens total_tokens model message_id datapack_id'
};
export const OFFICIAL_MEKO_TOOLS = Object.freeze(Object.keys(fields));

export function validateUsage(options) {
  const input = options.input_tokens ?? 0, output = options.output_tokens ?? 0;
  const total = options.total_tokens ?? input + output;
  if (![input, output, total].every(n => Number.isSafeInteger(n) && n >= 0) || total !== input + output) {
    throw Error('Token counts must be nonnegative integers and sum to total_tokens');
  }
  return { input_tokens: input, output_tokens: output, total_tokens: total };
}

const asMetadata = value => {
  const data = typeof value === 'string' ? JSON.parse(value) : value ?? {};
  if (typeof data !== 'object' || !data || Array.isArray(data)) throw Error('Expected a metadata object');
  return data;
};
const need = (value, field) => {
  if (typeof value !== 'string' || !value.trim()) throw Error(`Missing ${field}`);
  return value;
};

function argumentsFor(tool, options, live) {
  const a = { ...options };
  if (a.metadata != null) a.metadata = JSON.stringify(asMetadata(a.metadata));
  if (tool === 'conversation_add_message') {
    a.input ??= 'Incident handoff';
    a.output ??= a.content;
    need(a.output, 'output');
  }
  if (tool === 'conversation_get') a.include_messages ??= true;
  if (tool === 'memory_add') {
    if (a.scope && a.scope !== 'private') throw Error('memory_add is private. Review and use memory_promote');
    a.text = need(a.text ?? a.content, 'text');
    a.metadata = JSON.stringify({ ...asMetadata(a.metadata), incidentId: a.incident_id, traceType: a.trace_type,
      title: a.title, tags: a.tags, pair: a.pair, key: a.key, round: a.round });
  }
  if (tool === 'artifact_put') {
    a.filename = need(a.filename ?? a.name, 'filename');
    a.content_base64 ??= base64(a.content ?? '');
    a.content_type ??= a.mime_type || 'text/plain';
  }
  if (tool === 'artifact_get') a.content_hash = need(a.content_hash ?? a.artifact_id, 'content_hash');
  if (tool === 'track_token_usage') {
    Object.assign(a, validateUsage(a));
    a.name ??= a.step || 'traceops';
    a.model ??= 'traceops-protocol-fixture-v2';
  }
  if (tool.endsWith('_search')) {
    a.query ??= '';
    if (a.scope && !['shared','private','all'].includes(a.scope)) throw Error('Invalid search scope');
    if (tool === 'context_search' && (live || a.scope === 'shared')) a.force_source = 'knowledge_base';
    if (tool === 'context_search' && a.scope === 'private') a.force_source = 'memory';
    if (tool === 'memory_search' && live) a.run_id = a.conversation_id;
  }
  if (tool === 'datapack_create') need(a.name, 'name');
  if (tool !== 'conversation_create') need(a.conversation_id, 'conversation_id');
  if (a.limit != null && (!Number.isSafeInteger(a.limit) || a.limit < (tool === 'datapack_list' ? 0 : 1))) {
    throw Error('Invalid limit');
  }
  return Object.fromEntries(fields[tool].split(' ').filter(k => a[k] != null && !(k === 'datapack_id' && !a[k]))
    .map(k => [k, a[k]]));
}

function searchView(store, tool, data, options) {
  const byId = new Map(store.memories.filter(m => canRead(m, options)).map(m => [m.memoryId, m]));
  const inputs = tool === 'context_search' ? data.results : {};
  // A zero-hit Go slice may serialize as null. A missing key is still a bad response.
  const list = data.results === null ? [] : data.results;
  const kb = tool === 'knowledgebase_search' ? list : inputs?.knowledge_base ?? [];
  const rows = tool === 'memory_search' ? list : inputs?.memory ?? [];
  if (!Array.isArray(rows) || !Array.isArray(kb) || (tool === 'context_search' &&
    (!inputs || typeof inputs !== 'object' || Array.isArray(inputs) ||
      !['memory','knowledge_base','conversation'].some(key => Object.hasOwn(inputs,key))))) {
    throw Error('Invalid search response');
  }
  const found = new Map();
  const documents = [];
  for (const row of rows) {
    const m = byId.get(row.id);
    if (m) found.set(row.id, { ...m, score: row.score ?? null });
  }
  for (const row of kb) {
    const id = row.metadata_filters?.memory_id;
    if (id || row.metadata_filters?.source === 'memory') {
      const m = byId.get(id);
      if (m?.scope === 'shared') found.set(id, { ...m, score: row.rerank_score ?? null });
    } else {
      documents.push({ id: row.id, content: row.chunk_text, score: row.rerank_score ?? null, source: 'knowledge_base' });
    }
  }
  const memories = [...found.values()];
  const results = [...memories.map(m => ({ ...m, source: 'memory', id: m.memoryId, snippet: m.content })), ...documents];
  return { datapackId: options.datapack_id, query: options.query || '', results, memories, documents,
    count: results.length, sharedRecallHit: memories.some(m => m.scope === 'shared') };
}

export class MekoClient {
  constructor(options = {}) {
    const env = globalThis.process?.env ?? {};
    this.transport = new McpTransport({ ...options, mcpUrl: options.mcpUrl ?? env.MEKO_MCP_URL,
      token: options.token ?? env.MEKO_TOKEN });
    this.mcpUrl = this.transport.url;
    this.defaultDatapackId = options.defaultDatapackId ?? (env.MEKO_DATAPACK_ID ||
      (this.mcpUrl ? '' : uuid('traceops-yugabyte-warroom')));
    this.reportUsage = options.reportUsage ?? env.MEKO_REPORT_BENCHMARK_USAGE === '1';
    this.resetMirror();
  }

  resetMirror() {
    this.transport.reset();
    this.mirror = newStore(this.transport.frames);
    if (this.mcpUrl) this.mirror.knowledgeBase = [];
  }

  getMode() { return this.mcpUrl ? 'remote' : 'mirror'; }
  get modeLabel() { return MODE_LABEL[this.getMode()]; }
  get usageMode() {
    if (!this.mcpUrl) return 'mirror';
    return this.reportUsage && this.transport.tools?.has('track_token_usage') ? 'remote' : 'local-ledger';
  }
  _getDatapackCounts(id) { return counts(this.mirror, id); }

  buildJsonRpcPayload(name, args = {}) {
    if (!OFFICIAL_MEKO_TOOLS.includes(name)) throw Error(`Unknown Meko tool "${name}"`);
    return this.transport.payload('tools/call', { name, arguments: args });
  }

  #reviewTargets(options, scope) {
    need(options.approved_by, 'approved_by reviewer');
    const ids = options.memory_ids || [options.memory_id];
    if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) throw Error('Invalid memory_ids');
    return ids.map(id => {
      const memory = this.mirror.memories.find(m => m.memoryId === id && m.datapackId === options.datapack_id);
      if (!memory || memory.scope !== scope) throw Error(`No ${scope} memory in this datapack`);
      return memory;
    });
  }

  #setScope(memory, newScope, options) {
    const previousScope = memory.scope, shared = newScope === 'shared';
    memory.scope = newScope;
    memory.blocked = !shared && Boolean(this.mcpUrl);
    memory.candidateForPromotion = !shared;
    memory.promotedBy = shared ? options.approved_by : null;
    memory.promotionNote = options.note || '';
    const review = { memoryId: memory.memoryId, datapackId: memory.datapackId, previousScope, newScope,
      approvedBy: options.approved_by, note: memory.promotionNote, localOnly: Boolean(options.localOnly) };
    this.mirror.reviews.push(review);
    const trace = this.mirror.decisionTraces.find(t => t.memoryId === memory.memoryId);
    if (trace) trace.scope = newScope;
    return { ...review, promotedBy: memory.promotedBy, memory: structuredClone(memory) };
  }

  revokeMemory(id, { approvedBy, note, datapackId = this.defaultDatapackId } = {}) {
    const options = { memory_id: id, approved_by: approvedBy, note, datapack_id: datapackId, localOnly: true };
    const [memory] = this.#reviewTargets(options, 'shared');
    return this.#setScope(memory, 'private', options);
  }

  restoreRecall(id, { approvedBy, note, datapackId = this.defaultDatapackId } = {}) {
    const options = { memory_id: id, approved_by: approvedBy, note, datapack_id: datapackId, localOnly: true };
    const [memory] = this.#reviewTargets(options, 'private');
    if (!memory.blocked) throw Error('A private memory must go through memory_promote');
    return this.#setScope(memory, 'shared', options);
  }

  async callTool(tool, input = {}) {
    if (!OFFICIAL_MEKO_TOOLS.includes(tool)) throw Error(`Unknown Meko tool "${tool}"`);
    const o = structuredClone(input);
    o.datapack_id ??= o.datapackId ?? this.defaultDatapackId;
    if (tool === 'memory_promote') {
      const targets = this.#reviewTargets(o, 'private');
      if (targets.some(m => m.blocked)) throw Error('Use restoreRecall for a local recall block');
      o.memory_ids = targets.map(m => m.memoryId);
      o.agent_id ??= targets[0].agentId;
      o.conversation_id ??= targets[0].conversationId;
    }
    if (tool === 'memory_add') {
      const md = asMetadata(o.metadata);
      o.agent_id ??= 'meko_agent';
      o.incident_id ??= md.incidentId;
      o.title ??= md.title;
      o.trace_type ??= md.traceType;
    }
    if (!this.mcpUrl && tool !== 'conversation_create') {
      // Compatibility for direct v1 mirror calls outside the orchestrator.
      o.conversation_id ??= uuid(`implicit/${o.datapack_id}/${o.agent_id}/${o.incident_id}`).replaceAll('-', '');
    }
    const args = argumentsFor(tool, o, !!this.mcpUrl);
    const scope = tool === 'memory_promote' || tool.startsWith('datapack_') || tool === 'knowledgebase_search'
      || (tool.endsWith('_search') && (o.scope === 'shared' || !o.agent_id)) ? 'shared' : 'private';
    await this.transport.connect();
    if (this.transport.tools && !this.transport.tools.has(tool)) throw Error(`MCP server does not advertise ${tool}`);
    const request = this.buildJsonRpcPayload(tool, args);
    const seq = this.transport.sequence;
    return this.transport.exchange(request, { datapackId: o.datapack_id, scope, tokens: args.total_tokens || 0,
      execute: wire => simulate(this.mirror, tool, wire, o, seq),
      normalize: data => this.#project(tool, data, o, args, seq)
    });
  }

  async recordUsage(options) {
    if (this.usageMode === 'local-ledger') {
      const args = { ...options, ...validateUsage(options) };
      return this.#usage(args, args, 'local-ledger');
    }
    return (await this.callTool('track_token_usage', options)).result;
  }

  #usage(args, o, source) {
    const entry = { datapackId: o.datapack_id, incidentId: o.incident_id, agentId: o.agent_id, step: o.step,
      inputTokens: args.input_tokens, outputTokens: args.output_tokens, totalTokens: args.total_tokens, source };
    this.mirror.tokenUsage.push(entry);
    return structuredClone(entry);
  }

  #project(tool, data, o, args, seq) {
    const store = this.mirror, datapackId = o.datapack_id;
    const createdAt = data.created_at || (this.mcpUrl ? new Date().toISOString() : new Date(Date.UTC(2026,0,1) + seq*1000).toISOString());
    const agentId = args.agent_id || 'meko_agent';
    switch (tool) {
      case 'datapack_create':
      case 'datapack_describe': {
        const dp = { datapackId: need(data.datapack_id, 'datapack_id'), name: data.name || data.datapack_name,
          description: data.description || o.description || '', createdAt };
        store.datapacks.set(dp.datapackId, dp);
        return { ...dp, counts: counts(store, dp.datapackId) };
      }
      case 'datapack_list': {
        if (!Array.isArray(data)) throw Error('Invalid datapack_list response');
        return { datapacks: data.map(dp => ({ datapackId: dp.datapack_id, name: dp.datapack_name || dp.name })) };
      }
      case 'conversation_create': {
        const conversationId = need(data.id ?? data.conversation_id, 'conversation id');
        const conv = store.conversations.get(conversationId) ?? { conversationId, datapackId, agentId,
          title: data.title, createdAt, updatedAt: createdAt, runId: args.run_id ?? null,
          sessionId: args.session_id, metadata: data.metadata || {}, messages: [] };
        store.conversations.set(conversationId, conv);
        return conv;
      }
      case 'conversation_add_message': {
        const conv = store.conversations.get(args.conversation_id);
        const message = { message_id: need(data.message_id, 'message_id'), conversation_id: args.conversation_id,
          input: args.input, output: args.output, seed: args.seed, created_at: createdAt };
        if (conv && !conv.messages.some(m => m.message_id === message.message_id)) {
          conv.messages.push(message);
          conv.updatedAt = createdAt;
        }
        return { conversationId: args.conversation_id, message, messageCount: conv?.messages.length };
      }
      case 'conversation_get':
        return { ...data, conversationId: data.id, messages: data.messages || [] };
      case 'memory_add': {
        const memoryId = need(data.results?.[0]?.id, 'memory id');
        if (store.memories.some(m => m.memoryId === memoryId)) throw Error('Duplicate memory id');
        const memory = { memoryId, datapackId, agentId, conversationId: args.conversation_id, createdAt,
          incidentId: o.incident_id ?? null, title: o.title || 'Observation', content: args.text,
          scope: 'private', traceType: o.trace_type || 'observation', tags: o.tags || [], metadata: asMetadata(args.metadata),
          pair: o.pair ?? null, key: o.key ?? null, round: o.round ?? 0, promotedBy: null, blocked: false,
          candidateForPromotion: o.candidate_for_promotion ?? true };
        store.memories.push(memory);
        if (memory.traceType !== 'observation') store.decisionTraces.push({
          memoryId, datapackId, agentId, incidentId: memory.incidentId, scope: memory.scope,
          status: memory.traceType === 'rejected_hypothesis' ? 'rejected' : 'verified',
          title: memory.title, rationale: memory.content
        });
        return memory;
      }
      case 'memory_promote': {
        const accepted = new Set([...(data.inserted_ids || []), ...(data.updated_ids || [])]);
        if (!args.memory_ids.every(id => accepted.has(id)) || data.not_found_ids?.length) throw Error('Promotion not acknowledged');
        const reviews = this.#reviewTargets(o, 'private').map(m => this.#setScope(m, 'shared', o));
        return { ...reviews[0], reviews };
      }
      case 'context_search':
      case 'memory_search':
      case 'knowledgebase_search':
        return searchView(store, tool, data, o);
      case 'artifact_put':
      case 'artifact_get': {
        const hash = need(data.content_hash, 'content_hash');
        const content = data.content_base64 ?? args.content_base64;
        if (tool === 'artifact_get' && hash !== args.content_hash) throw Error('Artifact hash mismatch');
        const bytes = unbase64(content);
        if (hash !== sha256(bytes)) throw Error('Artifact checksum mismatch');
        const summary = { artifactId: hash, name: data.filename, mimeType: data.content_type, sizeBytes: bytes.length,
          datapackId, agentId, createdAt, incidentId: o.incident_id ?? null };
        const artifact = { ...summary, content: new TextDecoder().decode(bytes) };
        if (tool === 'artifact_put') store.artifacts.set(datapackId + '/' + hash, { ...artifact, content_base64: content, row: data });
        return tool === 'artifact_get' ? artifact : summary;
      }
      case 'track_token_usage':
        if (data.total_tokens != null && args.total_tokens !== data.total_tokens) throw Error('Token acknowledgement mismatch');
        return this.#usage(args, o, this.getMode());
    }
  }
}
