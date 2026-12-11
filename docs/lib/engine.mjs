/**
 * Browser-compatible standalone TraceOps + Meko MCP Mirror Engine for GitHub Pages ($0 static deployment).
 * Mirrors src/pg-analyzer.mjs, src/meko-client.mjs, and src/orchestrator.mjs with zero dependencies.
 */

export const OFFICIAL_MEKO_TOOLS = [
  'datapack_create',
  'datapack_list',
  'datapack_describe',
  'conversation_create',
  'conversation_add_message',
  'conversation_get',
  'memory_add',
  'memory_search',
  'memory_promote',
  'artifact_put',
  'artifact_get',
  'knowledgebase_search',
  'context_search',
  'track_token_usage'
];

function extractTableName(sql, fallback = 'target_table') {
  const createMatch = sql.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_."]+)/i);
  if (createMatch) return createMatch[1].replace(/"/g, '');
  const alterMatch = sql.match(/ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([a-zA-Z0-9_."]+)/i);
  if (alterMatch) return alterMatch[1].replace(/"/g, '');
  const indexMatch = sql.match(/ON\s+([a-zA-Z0-9_."]+)\s*\(/i);
  if (indexMatch) return indexMatch[1].replace(/"/g, '');
  return fallback;
}

function parseExplainMetrics(explainInput) {
  const metrics = {
    hasSeqScan: false,
    seqScanTable: null,
    actualRows: 0,
    executionTimeMs: null,
    sharedBuffersRead: 0,
    sharedBuffersHit: 0,
    planSource: 'none'
  };
  if (!explainInput || typeof explainInput !== 'string' || !explainInput.trim()) return metrics;
  const trimmed = explainInput.trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const root = Array.isArray(parsed) ? parsed[0] : parsed;
      const plan = root?.Plan || root;
      metrics.planSource = 'json';
      if (typeof root?.['Execution Time'] === 'number') metrics.executionTimeMs = root['Execution Time'];
      const visit = (node) => {
        if (!node || typeof node !== 'object') return;
        if (node['Node Type'] === 'Seq Scan') {
          metrics.hasSeqScan = true;
          metrics.seqScanTable = node['Relation Name'] || metrics.seqScanTable;
        }
        const rows = Number(node['Actual Rows'] ?? node['Plan Rows'] ?? 0);
        if (rows > metrics.actualRows) metrics.actualRows = rows;
        metrics.sharedBuffersRead += Number(node['Shared Read Blocks'] ?? 0);
        metrics.sharedBuffersHit += Number(node['Shared Hit Blocks'] ?? 0);
        if (Array.isArray(node.Plans)) node.Plans.forEach(visit);
      };
      visit(plan);
      return metrics;
    } catch {
      // Fall through to text parser
    }
  }
  metrics.planSource = 'text';
  const seqMatch = trimmed.match(/Seq Scan on\s+([a-zA-Z0-9_."]+)/i);
  if (seqMatch) {
    metrics.hasSeqScan = true;
    metrics.seqScanTable = seqMatch[1].replace(/"/g, '');
  }
  for (const m of trimmed.matchAll(/actual\s+time=[\d.]+\.\.[\d.]+\s+rows=(\d+)/gi)) {
    const val = Number(m[1]);
    if (val > metrics.actualRows) metrics.actualRows = val;
  }
  if (metrics.actualRows === 0) {
    for (const m of trimmed.matchAll(/rows=(\d+)/gi)) {
      const val = Number(m[1]);
      if (val > metrics.actualRows) metrics.actualRows = val;
    }
  }
  const execMatch = trimmed.match(/Execution Time:\s*([\d.]+)\s*ms/i);
  if (execMatch) metrics.executionTimeMs = Number(execMatch[1]);
  const readMatch = trimmed.match(/shared\s+(?:hit=\d+\s+)?read=(\d+)/i);
  if (readMatch) metrics.sharedBuffersRead = Number(readMatch[1]);
  const hitMatch = trimmed.match(/shared\s+hit=(\d+)/i);
  if (hitMatch) metrics.sharedBuffersHit = Number(hitMatch[1]);
  return metrics;
}

export function analyzePostgresWorkload({ sql = '', explain = '', serviceName = 'postgres-service' } = {}) {
  const sqlText = String(sql || '');
  const explainText = String(explain || '');
  const tableName = extractTableName(sqlText, 'workload_table');
  const explainMetrics = parseExplainMetrics(explainText);
  const findings = [];
  const patchLines = [
    `-- Zero-Downtime Verified Migration & Guardrail Patch (${serviceName})`,
    `SET lock_timeout = '2s';`,
    `SET statement_timeout = '15s';`,
    ''
  ];

  const hasMonotonicPk =
    /\b(?:BIGSERIAL|SERIAL|SMALLSERIAL)\b[\s\S]{0,80}\bPRIMARY\s+KEY\b/i.test(sqlText) ||
    /\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY\b[\s\S]{0,80}\bPRIMARY\s+KEY\b/i.test(sqlText) ||
    /PRIMARY\s+KEY\s*\(\s*[a-zA-Z0-9_]+\s+ASC\s*\)/i.test(sqlText);
  const hasHashSharding = /\bHASH\b/i.test(sqlText) || /\bgen_random_uuid\s*\(/i.test(sqlText);

  if (hasMonotonicPk && !hasHashSharding) {
    findings.push({
      id: 'YB-HOT-SHARD-PK',
      category: 'distributed-sharding',
      severity: 'critical',
      weight: 38,
      title: 'Monotonic SERIAL/BIGSERIAL Primary Key Causes YugabyteDB Single-Tablet Hot-Sharding',
      evidence: `Detected sequential identity/SERIAL primary key on "${tableName}" without HASH sharding or UUID distribution.`,
      impact: 'All concurrent INSERT writes route to a single Raft tablet leader, saturating CPU and causing retry storms.',
      recommendation: 'Use HASH sharding on the partition/primary key (e.g. PRIMARY KEY ((tenant_id) HASH, id ASC)) or UUIDv4 via gen_random_uuid().'
    });
    patchLines.push(
      `-- Fix 1: Eliminate single-tablet hot-shard by using UUID or HASH-sharded composite key`,
      `CREATE TABLE IF NOT EXISTS ${tableName}_v2 (`,
      `  id UUID NOT NULL DEFAULT gen_random_uuid(),`,
      `  tenant_id TEXT NOT NULL,`,
      `  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),`,
      `  PRIMARY KEY ((tenant_id) HASH, id ASC)`,
      `);`,
      ''
    );
  }

  const nonConcurrentIndexRegex = /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!CONCURRENTLY\b)([a-zA-Z0-9_."]+)?\s*(?:IF\s+NOT\s+EXISTS\s+)?ON\s+([a-zA-Z0-9_."]+)\s*\(([^)]+)\)/gi;
  for (const m of sqlText.matchAll(nonConcurrentIndexRegex)) {
    const idxName = (m[1] || `idx_${tableName}_safe`).replace(/"/g, '');
    const idxTable = m[2].replace(/"/g, '');
    const idxCols = m[3].trim();
    findings.push({
      id: 'PG-LOCK-INDEX',
      category: 'lock-contention',
      severity: 'critical',
      weight: 32,
      title: `Non-Concurrent Index Build Blocks Writes (${idxName})`,
      evidence: `Found "CREATE INDEX ... ON ${idxTable}(${idxCols})" without CONCURRENTLY.`,
      impact: 'Acquires SHARE / blocks concurrent DML; queued behind long-running transactions.',
      recommendation: 'Use CREATE INDEX CONCURRENTLY with lock_timeout.'
    });
    patchLines.push(
      `-- Fix 2: Build index online without blocking active transactions`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idxName} ON ${idxTable} (${idxCols});`,
      ''
    );
  }

  const alterDefaultRegex = /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([a-zA-Z0-9_."]+)\s+ADD\s+(?:COLUMN\s+)?([a-zA-Z0-9_."]+)\s+([^\n;]*\bDEFAULT\b[^\n;]*)/gi;
  const alterMatches = [...sqlText.matchAll(alterDefaultRegex)];
  const hasAlterTypeOrDrop = /ALTER\s+TABLE\s+[^\n;]*(?:\bTYPE\b|\bDROP\s+COLUMN\b)/i.test(sqlText);
  if (alterMatches.length > 0 || hasAlterTypeOrDrop) {
    const targetTbl = alterMatches[0]?.[1]?.replace(/"/g, '') || tableName;
    const colName = alterMatches[0]?.[2]?.replace(/"/g, '') || 'new_column';
    findings.push({
      id: 'PG-ACCESS-EXCLUSIVE-DDL',
      category: 'lock-contention',
      severity: 'high',
      weight: 24,
      title: 'DDL Acquires ACCESS EXCLUSIVE Lock Without Lock Timeout Guard',
      evidence: alterMatches.length > 0
        ? `ALTER TABLE ${targetTbl} ADD COLUMN ${colName} ... DEFAULT triggers ACCESS EXCLUSIVE lock queue.`
        : `ALTER TABLE ${targetTbl} TYPE/DROP COLUMN requires ACCESS EXCLUSIVE lock.`,
      impact: 'Open transactions force DDL to wait while subsequent SELECT/UPDATE queries pile up behind it.',
      recommendation: 'Set lock_timeout, add nullable column first, set DEFAULT in metadata, and backfill in batches.'
    });
    patchLines.push(
      `-- Fix 3: Safe two-phase ALTER TABLE without long lock-queue stalls`,
      `ALTER TABLE ${targetTbl} ADD COLUMN IF NOT EXISTS ${colName} TEXT;`,
      `ALTER TABLE ${targetTbl} ALTER COLUMN ${colName} SET DEFAULT 'pending';`,
      ''
    );
  }

  for (const fk of sqlText.matchAll(/([a-zA-Z0-9_"]+)\s+[A-Z0-9_() ]+\s+REFERENCES\s+([a-zA-Z0-9_."]+)/gi)) {
    const fkCol = fk[1].replace(/"/g, '');
    const hasIndexOnCol = new RegExp(`CREATE\\s+(?:UNIQUE\\s+)?INDEX[\\s\\S]{0,120}\\(${fkCol}\\b`, 'i').test(sqlText);
    if (!hasIndexOnCol) {
      findings.push({
        id: 'PG-UNINDEXED-FK',
        category: 'indexing',
        severity: 'high',
        weight: 20,
        title: `Unindexed Foreign Key Column "${fkCol}"`,
        evidence: `Column "${fkCol}" references ${fk[2]} without a supporting index on "${tableName}".`,
        impact: 'Parent DELETE/UPDATE and child JOINs fall back to full sequential scans.',
        recommendation: `Create a concurrent index on ${tableName}(${fkCol}).`
      });
      patchLines.push(
        `-- Fix 4: Index foreign key column online`,
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_${tableName}_${fkCol} ON ${tableName} (${fkCol});`,
        ''
      );
    }
  }

  if (explainMetrics.hasSeqScan && explainMetrics.actualRows >= 100000) {
    const scanTbl = explainMetrics.seqScanTable || tableName;
    findings.push({
      id: 'PG-LARGE-SEQ-SCAN',
      category: 'query-plan',
      severity: 'critical',
      weight: 28,
      title: `High-Volume Sequential Scan on "${scanTbl}" (${explainMetrics.actualRows.toLocaleString('en-US')} rows)`,
      evidence: `EXPLAIN reports Seq Scan on ${scanTbl} scanning ${explainMetrics.actualRows} rows.`,
      impact: 'Drives P99 latency spikes and connection-pool retry storms.',
      recommendation: `Add a selective composite/partial index CONCURRENTLY on ${scanTbl}.`
    });
    patchLines.push(
      `-- Fix 5: Eliminate ${explainMetrics.actualRows.toLocaleString('en-US')}-row Seq Scan`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_${scanTbl}_status_created ON ${scanTbl} (status, created_at DESC);`,
      ''
    );
  }

  const riskScore = Math.min(100, findings.reduce((acc, f) => acc + f.weight, 0));
  const severity = riskScore >= 70 ? 'CRITICAL' : riskScore >= 40 ? 'HIGH' : riskScore >= 15 ? 'MEDIUM' : 'LOW';
  if (findings.length === 0) patchLines.push('-- No blocking DDL, monotonic hot-shard, or large Seq Scan hazards detected.');

  return {
    serviceName,
    tableName,
    riskScore,
    severity,
    findingsCount: findings.length,
    findings,
    explainMetrics,
    safeSqlPatch: patchLines.join('\n').trim(),
    summary: findings.length === 0
      ? `Clean check for ${tableName}: 0 high-risk Postgres/YugabyteDB anti-patterns detected.`
      : `Detected ${findings.length} hazard(s) on "${tableName}" (Risk ${riskScore}/100, ${severity}): ${findings.map((f) => f.id).join(', ')}.`
  };
}

const DEFAULT_KB_DOCS = [
  {
    id: 'KB-001',
    datapackId: 'traceops-yugabyte-warroom',
    title: 'YugabyteDB Tablet Splitting, BIGSERIAL Hot-Sharding & Raft Leader Saturation',
    tags: ['yugabyte', 'hot-shard', 'bigserial', 'serial', 'hash', 'tablet', 'raft', 'insert'],
    content: 'Sequential BIGSERIAL or ASC primary keys route all inserts to the last tablet leader, creating CPU and Raft write bottlenecks. Replace with HASH sharding or UUIDv4 (gen_random_uuid()).'
  },
  {
    id: 'KB-002',
    datapackId: 'traceops-yugabyte-warroom',
    title: 'PostgreSQL Lock Queue Contention & Non-Concurrent DDL Hazards',
    tags: ['postgres', 'yugabyte', 'lock', 'access-exclusive', 'concurrently', 'alter', 'index', 'timeout'],
    content: 'CREATE INDEX without CONCURRENTLY or ALTER TABLE ADD COLUMN DEFAULT without lock_timeout waits behind long transactions and blocks concurrent SELECT/UPDATE queries.'
  },
  {
    id: 'KB-003',
    datapackId: 'traceops-yugabyte-warroom',
    title: 'Connection Pool Saturation vs Underlying Query Latency Diagnosis',
    tags: ['pool', 'hikaricp', 'pgbouncer', 'retry', 'seq-scan', 'p99', 'buffers'],
    content: 'Increasing pool max_connections during a lock queue or 100k+ row Seq Scan amplifies contention. Always inspect pg_stat_activity and EXPLAIN (ANALYZE, BUFFERS).'
  }
];

function tokenize(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9_.-]+/g, ' ').split(/\s+/).filter((t) => t.length >= 2);
}

function scoreSemanticMatch(queryText, candidateText, candidateTags = [], boost = 1) {
  const qTokens = tokenize(queryText);
  if (!qTokens.length) return 0;
  const docTokens = tokenize(candidateText);
  const tagSet = new Set(candidateTags.map((t) => String(t).toLowerCase()));
  const docFreq = new Map();
  for (const tok of docTokens) docFreq.set(tok, (docFreq.get(tok) || 0) + 1);
  let score = 0;
  for (const qt of qTokens) {
    if (tagSet.has(qt)) score += 2.6;
    else if ([...tagSet].some((tag) => tag.includes(qt) || qt.includes(tag))) score += 1.4;
    const tf = docFreq.get(qt) || 0;
    if (tf > 0) score += 1 + Math.log(1 + tf);
    else if (docTokens.some((dt) => dt.includes(qt) || qt.includes(dt))) score += 0.55;
  }
  return Number(Math.min(0.99, (score / (qTokens.length * 2.2)) * boost).toFixed(3));
}

function makeId(prefix) {
  const uuid = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${uuid}`;
}

export class MekoClient {
  constructor(options = {}) {
    this.mcpUrl = options.mcpUrl ?? '';
    this.token = options.token ?? '';
    this.defaultDatapackId = options.defaultDatapackId ?? 'traceops-yugabyte-warroom';
    this._rpcSeq = 0;
    this.resetMirror();
  }

  resetMirror() {
    this.mirror = {
      datapacks: new Map(),
      conversations: new Map(),
      memories: [],
      artifacts: new Map(),
      knowledgeBase: DEFAULT_KB_DOCS.map((d) => ({ ...d, tags: [...d.tags] })),
      decisionTraces: [],
      tokenUsage: [],
      toolLog: []
    };
  }

  getMode() {
    return this.mcpUrl ? 'remote' : 'mirror';
  }

  buildJsonRpcPayload(toolName, args = {}) {
    this._rpcSeq += 1;
    return {
      jsonrpc: '2.0',
      id: `meko-rpc-${this._rpcSeq}`,
      method: 'tools/call',
      params: { name: toolName, arguments: args }
    };
  }

  _ensureDatapack(datapackId) {
    const id = datapackId || this.defaultDatapackId;
    if (!this.mirror.datapacks.has(id)) {
      this.mirror.datapacks.set(id, {
        datapackId: id,
        name: id,
        description: 'TraceOps YugabyteDB & PostgreSQL Self-Learning Incident Datapack',
        createdAt: new Date().toISOString(),
        schemaVersion: 'meko-v1'
      });
    }
    return this.mirror.datapacks.get(id);
  }

  _getDatapackCounts(datapackId) {
    const mems = this.mirror.memories.filter((m) => m.datapackId === datapackId);
    return {
      conversations: [...this.mirror.conversations.values()].filter((c) => c.datapackId === datapackId).length,
      privateMemories: mems.filter((m) => m.scope === 'private').length,
      sharedMemories: mems.filter((m) => m.scope === 'shared').length,
      artifacts: [...this.mirror.artifacts.values()].filter((a) => a.datapackId === datapackId).length,
      knowledgeBaseDocs: this.mirror.knowledgeBase.length,
      decisionTraces: this.mirror.decisionTraces.filter((t) => t.datapackId === datapackId).length
    };
  }

  publishKnowledgeDoc({ datapackId, title, tags, content }) {
    const id = `KB-${String(this.mirror.knowledgeBase.length + 1).padStart(3, '0')}`;
    const doc = { id, datapackId: datapackId || this.defaultDatapackId, title, tags: tags || [], content, createdAt: new Date().toISOString() };
    this.mirror.knowledgeBase.push(doc);
    return doc;
  }

  _executeMirrorTool(toolName, args = {}) {
    const datapackId = args.datapack_id || args.datapackId || this.defaultDatapackId;
    const now = new Date().toISOString();
    switch (toolName) {
      case 'datapack_create': {
        const id = args.datapack_id || args.name || this.defaultDatapackId;
        const pack = { datapackId: id, name: args.name || id, description: args.description || 'TraceOps Collective Memory Datapack', createdAt: now, schemaVersion: 'meko-v1' };
        this.mirror.datapacks.set(id, pack);
        return pack;
      }
      case 'datapack_list':
        return { datapacks: [...this.mirror.datapacks.values()].map((dp) => ({ ...dp, counts: this._getDatapackCounts(dp.datapackId) })) };
      case 'datapack_describe': {
        const dp = this._ensureDatapack(datapackId);
        return { ...dp, counts: this._getDatapackCounts(dp.datapackId) };
      }
      case 'conversation_create': {
        this._ensureDatapack(datapackId);
        const convId = args.conversation_id || makeId('conv');
        const conv = { conversationId: convId, datapackId, title: args.title || 'Incident Thread', agentId: args.agent_id || 'triage-agent', createdAt: now, messages: [] };
        this.mirror.conversations.set(convId, conv);
        return conv;
      }
      case 'conversation_add_message': {
        const conv = this.mirror.conversations.get(args.conversation_id);
        if (!conv) throw new Error(`Conversation not found: ${args.conversation_id}`);
        const msg = { messageId: makeId('msg'), role: args.role || 'assistant', agentId: args.agent_id || 'agent', content: args.content || '', createdAt: now };
        conv.messages.push(msg);
        return { conversationId: conv.conversationId, message: msg, messageCount: conv.messages.length };
      }
      case 'conversation_get':
        return this.mirror.conversations.get(args.conversation_id);
      case 'memory_add': {
        this._ensureDatapack(datapackId);
        const scope = args.scope === 'shared' ? 'shared' : 'private';
        const traceType = args.trace_type || 'observation';
        const mem = {
          memoryId: args.memory_id || makeId('mem'),
          datapackId,
          agentId: args.agent_id || 'triage-agent',
          scope,
          title: args.title || 'Captured Memory',
          content: args.content || '',
          tags: Array.isArray(args.tags) ? args.tags : [],
          traceType,
          incidentId: args.incident_id || null,
          candidateForPromotion: Boolean(args.candidate_for_promotion),
          createdAt: now,
          promotedAt: scope === 'shared' ? now : null,
          promotedBy: scope === 'shared' ? 'system' : null
        };
        this.mirror.memories.push(mem);
        if (traceType === 'rejected_hypothesis' || traceType === 'verified_fix' || traceType === 'runbook_rule') {
          this.mirror.decisionTraces.push({
            traceId: makeId('trace'),
            datapackId,
            incidentId: mem.incidentId,
            agentId: mem.agentId,
            memoryId: mem.memoryId,
            status: traceType === 'rejected_hypothesis' ? 'rejected' : (scope === 'shared' ? 'promoted' : 'verified'),
            title: mem.title,
            rationale: mem.content,
            tags: mem.tags,
            createdAt: now
          });
        }
        return mem;
      }
      case 'memory_search': {
        this._ensureDatapack(datapackId);
        const query = args.query || '';
        const scopeFilter = args.scope || 'all';
        const agentFilter = args.agent_id || null;
        const hits = this.mirror.memories
          .filter((m) => m.datapackId === datapackId)
          .filter((m) => {
            if (scopeFilter === 'shared') return m.scope === 'shared';
            if (scopeFilter === 'private') return m.scope === 'private' && (!agentFilter || m.agentId === agentFilter);
            if (agentFilter) return m.scope === 'shared' || m.agentId === agentFilter;
            return true;
          })
          .map((m) => ({
            ...m,
            score: query ? scoreSemanticMatch(query, `${m.title} ${m.content}`, m.tags, m.scope === 'shared' ? 1.25 : 1.0) : 0.9
          }))
          .filter((m) => !query || m.score > 0.12)
          .sort((a, b) => b.score - a.score)
          .slice(0, args.limit || 8);
        return { datapackId, query, count: hits.length, memories: hits };
      }
      case 'memory_promote': {
        const mem = this.mirror.memories.find((m) => m.memoryId === args.memory_id);
        if (!mem) throw new Error(`Memory not found: ${args.memory_id}`);
        mem.scope = 'shared';
        mem.candidateForPromotion = false;
        mem.promotedAt = now;
        mem.promotedBy = args.approved_by || 'human-operator';
        mem.promotionNote = args.note || 'Approved via Human-in-the-Loop review';
        const trace = this.mirror.decisionTraces.find((t) => t.memoryId === mem.memoryId);
        if (trace) {
          trace.status = 'promoted';
          trace.promotedAt = now;
          trace.promotedBy = mem.promotedBy;
        }
        return { memoryId: mem.memoryId, datapackId: mem.datapackId, previousScope: 'private', newScope: 'shared', promotedBy: mem.promotedBy, promotedAt: mem.promotedAt, memory: mem };
      }
      case 'artifact_put': {
        this._ensureDatapack(datapackId);
        const artifactId = args.artifact_id || makeId('art');
        const artifact = { artifactId, datapackId, name: args.name || `${artifactId}.txt`, mimeType: args.mime_type || 'text/plain', incidentId: args.incident_id || null, agentId: args.agent_id || 'agent', content: args.content || '', createdAt: now };
        this.mirror.artifacts.set(artifactId, artifact);
        return { artifactId, datapackId, name: artifact.name, mimeType: artifact.mimeType, sizeBytes: artifact.content.length, createdAt: now };
      }
      case 'artifact_get':
        return this.mirror.artifacts.get(args.artifact_id);
      case 'knowledgebase_search': {
        this._ensureDatapack(datapackId);
        const query = args.query || '';
        const docs = this.mirror.knowledgeBase
          .map((d) => ({ ...d, score: query ? scoreSemanticMatch(query, `${d.title} ${d.content}`, d.tags, 1.0) : 0.8 }))
          .filter((d) => !query || d.score > 0.1)
          .sort((a, b) => b.score - a.score)
          .slice(0, args.limit || 5);
        return { datapackId, query, count: docs.length, documents: docs };
      }
      case 'context_search': {
        this._ensureDatapack(datapackId);
        const query = args.query || '';
        const memHits = this._executeMirrorTool('memory_search', { datapack_id: datapackId, query, scope: args.scope || 'all', agent_id: args.agent_id, limit: 6 }).memories
          .map((m) => ({ source: 'memory', id: m.memoryId, scope: m.scope, traceType: m.traceType, title: m.title, snippet: m.content, tags: m.tags, score: m.score }));
        const kbHits = this._executeMirrorTool('knowledgebase_search', { datapack_id: datapackId, query, limit: 4 }).documents
          .map((d) => ({ source: 'knowledge_base', id: d.id, scope: 'shared', traceType: 'runbook', title: d.title, snippet: d.content, tags: d.tags, score: d.score }));
        const combined = [...memHits, ...kbHits].sort((a, b) => b.score - a.score).slice(0, args.limit || 8);
        return { datapackId, query, count: combined.length, results: combined, sharedRecallHit: combined.some((c) => c.source === 'memory' && c.scope === 'shared') };
      }
      case 'track_token_usage': {
        this._ensureDatapack(datapackId);
        const entry = {
          usageId: makeId('tok'),
          datapackId,
          incidentId: args.incident_id || 'INC-UNKNOWN',
          agentId: args.agent_id || 'agent',
          step: args.step || 'execution',
          inputTokens: Number(args.input_tokens ?? 0),
          outputTokens: Number(args.output_tokens ?? 0),
          totalTokens: Number(args.total_tokens ?? 0),
          baselineTokens: Number(args.baseline_tokens ?? 0),
          recordedAt: now
        };
        this.mirror.tokenUsage.push(entry);
        return entry;
      }
      default:
        throw new Error(`Unsupported Meko MCP tool: ${toolName}`);
    }
  }

  async callTool(toolName, args = {}) {
    const datapackId = args.datapack_id || args.datapackId || this.defaultDatapackId;
    const requestPayload = this.buildJsonRpcPayload(toolName, { ...args, datapack_id: datapackId });
    const start = performance.now();
    const result = this._executeMirrorTool(toolName, { ...args, datapack_id: datapackId });
    const latencyMs = Number(Math.max(1, performance.now() - start).toFixed(2));
    const timestamp = new Date().toISOString();
    this.mirror.toolLog.push({ seq: this.mirror.toolLog.length + 1, tool: toolName, datapackId, mode: 'mirror', latencyMs, timestamp, requestPayload, result });
    return { tool: toolName, datapackId, result, latencyMs, mode: 'mirror', timestamp, requestPayload };
  }
}

export const INCIDENT_SCENARIOS = {
  'INC-201': {
    id: 'INC-201',
    title: 'Payments Settlement YugabyteDB Hot-Shard & Lock Contention',
    serviceName: 'payments-settlement',
    sql: `CREATE TABLE payments_settlement_ledger (\n  id BIGSERIAL PRIMARY KEY,\n  merchant_id TEXT NOT NULL,\n  order_id UUID REFERENCES orders(id),\n  amount_cents BIGINT NOT NULL,\n  status TEXT NOT NULL DEFAULT 'pending',\n  created_at TIMESTAMPTZ NOT NULL DEFAULT now()\n);\nCREATE INDEX idx_settlement_status ON payments_settlement_ledger (status, created_at);\nALTER TABLE payments_settlement_ledger ADD COLUMN reconciliation_tag TEXT DEFAULT 'v1';`,
    explain: `Seq Scan on payments_settlement_ledger  (cost=0.00..4912.40 rows=184200 width=96) (actual time=0.042..1842.71 rows=184200 loops=1)\n  Filter: ((status)::text = 'pending'::text)\n  Buffers: shared hit=312 read=4600\nExecution Time: 1894.33 ms`
  },
  'INC-202': {
    id: 'INC-202',
    title: 'Ledger Payouts Warm-Start Recall (Hot-Shard & Blocking DDL)',
    serviceName: 'ledger-payouts',
    sql: `CREATE TABLE ledger_payouts_batch (\n  id BIGSERIAL PRIMARY KEY,\n  partner_id TEXT NOT NULL,\n  settlement_id UUID REFERENCES settlements(id),\n  payout_cents BIGINT NOT NULL,\n  status TEXT NOT NULL DEFAULT 'queued',\n  created_at TIMESTAMPTZ NOT NULL DEFAULT now()\n);\nCREATE INDEX idx_payouts_status ON ledger_payouts_batch (status, created_at);\nALTER TABLE ledger_payouts_batch ADD COLUMN batch_region TEXT DEFAULT 'us-east';`,
    explain: `Seq Scan on ledger_payouts_batch  (cost=0.00..3890.10 rows=152400 width=88) (actual time=0.031..1411.20 rows=152400 loops=1)\n  Filter: ((status)::text = 'queued'::text)\n  Buffers: shared hit=210 read=3680\nExecution Time: 1455.80 ms`
  }
};

export class TraceOpsOrchestrator {
  constructor() {
    this.meko = new MekoClient();
    this.datapackId = this.meko.defaultDatapackId;
    this.incidentRuns = {};
    this.initialized = false;
  }

  async ensureInitialized() {
    if (this.initialized) return;
    await this.meko.callTool('datapack_create', {
      datapack_id: this.datapackId,
      name: 'TraceOps YugabyteDB War-Room',
      description: 'Shared memory, rejected hypothesis traces, verified SQL patches, and token telemetry.'
    });
    this.initialized = true;
  }

  async reset() {
    this.meko.resetMirror();
    this.incidentRuns = {};
    this.initialized = false;
    await this.ensureInitialized();
    return this.getState();
  }

  async runIncident(incidentId = 'INC-201', options = {}) {
    await this.ensureInitialized();
    const scenario = INCIDENT_SCENARIOS[incidentId];
    if (!scenario) throw new Error(`Unknown incident: ${incidentId}`);
    if (incidentId === 'INC-201') {
      const steps = [];
      const convRes = await this.meko.callTool('conversation_create', { datapack_id: this.datapackId, title: `${scenario.id}: ${scenario.title}`, agent_id: 'triage-agent' });
      const ctxRes = await this.meko.callTool('context_search', { datapack_id: this.datapackId, query: 'yugabyte bigserial hot shard lock contention', agent_id: 'triage-agent' });
      await this.meko.callTool('knowledgebase_search', { datapack_id: this.datapackId, query: 'BIGSERIAL hot shard lock contention' });
      await this.meko.callTool('memory_search', { datapack_id: this.datapackId, query: 'payments_settlement_ledger latency', scope: 'shared', agent_id: 'triage-agent' });
      steps.push({ step: 1, agent: 'Triage Agent', action: 'Initial Context & Memory Lookup (Cold Start)', status: 'completed', detail: `0 prior shared memories found; ${ctxRes.result.count} KB baseline docs retrieved.` });

      const artA = await this.meko.callTool('artifact_put', { datapack_id: this.datapackId, incident_id: scenario.id, agent_id: 'triage-agent', name: `${scenario.id}-hyp-a-pool-check.json`, mime_type: 'application/json', content: JSON.stringify({ hypothesis: 'PgBouncer pool exhaustion', verdict: 'REJECTED' }, null, 2) });
      await this.meko.callTool('memory_add', { datapack_id: this.datapackId, incident_id: scenario.id, agent_id: 'triage-agent', scope: 'private', trace_type: 'rejected_hypothesis', title: 'DEAD END #1: Raising PgBouncer/Hikari pool size worsens lock queue', content: 'Tested increasing pool size; connections stacked behind ACCESS EXCLUSIVE DDL lock.', tags: ['dead-end', 'pool-size', 'lock-contention', 'yugabyte'] });
      steps.push({ step: 2, agent: 'Triage Agent', action: 'Hypothesis A Failed: Connection Pool Tuning', status: 'rejected', detail: `Logged Rejected Decision Trace + artifact (${artA.result.artifactId}).` });

      const artB = await this.meko.callTool('artifact_put', { datapack_id: this.datapackId, incident_id: scenario.id, agent_id: 'triage-agent', name: `${scenario.id}-hyp-b-raft-lease.json`, mime_type: 'application/json', content: JSON.stringify({ hypothesis: 'Cross-AZ Raft lease oscillation', verdict: 'REJECTED' }, null, 2) });
      await this.meko.callTool('memory_add', { datapack_id: this.datapackId, incident_id: scenario.id, agent_id: 'triage-agent', scope: 'private', trace_type: 'rejected_hypothesis', title: 'DEAD END #2: Cross-AZ Raft lease oscillation ruled out', content: 'Raft RTT normal (<3ms). Single tablet saturation caused by monotonic BIGSERIAL PK.', tags: ['dead-end', 'raft-lease', 'bigserial', 'yugabyte'] });
      steps.push({ step: 3, agent: 'Triage Agent', action: 'Hypothesis B Failed: Raft Lease Network Jitter', status: 'rejected', detail: `Logged Rejected Decision Trace + artifact (${artB.result.artifactId}).` });

      const analysis = analyzePostgresWorkload({ sql: scenario.sql, explain: scenario.explain, serviceName: scenario.serviceName });
      const diagArt = await this.meko.callTool('artifact_put', { datapack_id: this.datapackId, incident_id: scenario.id, agent_id: 'triage-agent', name: `${scenario.id}-root-cause-analysis.json`, mime_type: 'application/json', content: JSON.stringify(analysis, null, 2) });
      await this.meko.callTool('memory_add', { datapack_id: this.datapackId, incident_id: scenario.id, agent_id: 'triage-agent', scope: 'private', trace_type: 'verified_fix', title: `Root Cause Isolated (${scenario.id}): BIGSERIAL Hot-Shard + Blocking DDL`, content: analysis.summary, tags: ['yugabyte', 'hot-shard', 'bigserial', 'lock-contention', 'concurrently'] });
      await this.meko.callTool('conversation_add_message', { datapack_id: this.datapackId, conversation_id: convRes.result.conversationId, role: 'assistant', agent_id: 'triage-agent', content: analysis.summary });
      steps.push({ step: 4, agent: 'Triage Agent', action: 'Root Cause Isolated via SQL + EXPLAIN Analyzer', status: 'verified', detail: analysis.summary });

      await this.meko.callTool('datapack_describe', { datapack_id: this.datapackId });
      await this.meko.callTool('artifact_get', { datapack_id: this.datapackId, artifact_id: diagArt.result.artifactId });
      const patchArt = await this.meko.callTool('artifact_put', { datapack_id: this.datapackId, incident_id: scenario.id, agent_id: 'patch-agent', name: `${scenario.id}-zero-downtime-patch.sql`, mime_type: 'application/sql', content: analysis.safeSqlPatch });
      const candidateMem = await this.meko.callTool('memory_add', { datapack_id: this.datapackId, incident_id: scenario.id, agent_id: 'patch-agent', scope: 'private', trace_type: 'runbook_rule', candidate_for_promotion: true, title: 'Playbook: YugabyteDB BIGSERIAL Hot-Shard & Non-Concurrent DDL Remediation', content: 'When BIGSERIAL PK + non-concurrent CREATE INDEX triggers P99 spikes: SKIP pool size bumps and Raft checks. Enforce lock_timeout=2s, CREATE INDEX CONCURRENTLY, and HASH/UUID PKs.', tags: ['yugabyte', 'postgres', 'hot-shard', 'bigserial', 'lock-contention', 'concurrently', 'seq-scan'] });
      if (options.autoPromote) await this.promoteMemory(candidateMem.result.memoryId, { approvedBy: 'sre-lead@traceops' });
      steps.push({ step: 5, agent: 'Patch & Verify Agent', action: 'Generated Zero-Downtime SQL Patch & Promotion Candidate', status: 'verified', detail: `Saved ${patchArt.result.name}; staged memory ${candidateMem.result.memoryId} for Human-in-the-Loop memory_promote.` });

      await this.meko.callTool('track_token_usage', { datapack_id: this.datapackId, incident_id: scenario.id, agent_id: 'postmortem-agent', step: 'cold-start-full-loop', input_tokens: 6840, output_tokens: 2580, total_tokens: 9420, baseline_tokens: 9420 });
      this.meko.publishKnowledgeDoc({ datapackId: this.datapackId, title: `Postmortem ${scenario.id}: Zero-Downtime Hot-Shard & Lock Queue Fix`, tags: ['inc-201', 'yugabyte', 'hot-shard', 'bigserial', 'concurrently'], content: 'Avoids 2 dead ends and applies HASH/UUID PK + CREATE INDEX CONCURRENTLY + lock_timeout.' });
      steps.push({ step: 6, agent: 'Postmortem & Guardrail Agent', action: 'Token Telemetry & KB Runbook Published', status: 'completed', detail: 'Tracked 9,420 tokens across 6 steps (2 dead ends).' });

      const run = { incidentId: scenario.id, title: scenario.title, mode: 'cold-start', stepsCount: 6, deadEndsCount: 2, totalTokens: 9420, candidateMemoryId: candidateMem.result.memoryId, patchArtifactId: patchArt.result.artifactId, analysis, steps };
      this.incidentRuns[scenario.id] = run;
      return run;
    }

    if (!this.incidentRuns['INC-201']) await this.runIncident('INC-201', { autoPromote: true });
    const steps = [];
    const convRes = await this.meko.callTool('conversation_create', { datapack_id: this.datapackId, title: `${scenario.id}: ${scenario.title}`, agent_id: 'triage-agent' });
    await this.meko.callTool('context_search', { datapack_id: this.datapackId, query: 'bigserial hot shard lock contention concurrently seq scan yugabyte', scope: 'all', agent_id: 'triage-agent' });
    const sharedMemRes = await this.meko.callTool('memory_search', { datapack_id: this.datapackId, query: 'BIGSERIAL hot-shard non-concurrent DDL', scope: 'shared', agent_id: 'triage-agent' });
    const recalled = sharedMemRes.result.memories.filter((m) => m.scope === 'shared');
    const sharedRecallHit = recalled.length > 0;
    steps.push({
      step: 1,
      agent: 'Triage Agent (Warm Recall)',
      action: sharedRecallHit ? 'Recalled Promoted Shared Rule + Rejected Dead-End Traces' : 'Context Search Completed (Promote INC-201 Rule First)',
      status: sharedRecallHit ? 'promoted' : 'completed',
      detail: sharedRecallHit ? `Immediate hit on "${recalled[0].title}" (score ${recalled[0].score}). Skipped PgBouncer & Raft dead ends.` : 'Shared rule not yet promoted.'
    });

    const analysis = analyzePostgresWorkload({ sql: scenario.sql, explain: scenario.explain, serviceName: scenario.serviceName });
    const patchArt = await this.meko.callTool('artifact_put', { datapack_id: this.datapackId, incident_id: scenario.id, agent_id: 'patch-agent', name: `${scenario.id}-recalled-zero-downtime-patch.sql`, mime_type: 'application/sql', content: analysis.safeSqlPatch });
    await this.meko.callTool('conversation_add_message', { datapack_id: this.datapackId, conversation_id: convRes.result.conversationId, role: 'assistant', agent_id: 'patch-agent', content: `Applied recalled playbook (${patchArt.result.artifactId}).` });
    const totalTokens = sharedRecallHit ? 2680 : 5940;
    await this.meko.callTool('track_token_usage', { datapack_id: this.datapackId, incident_id: scenario.id, agent_id: 'postmortem-agent', step: 'warm-recall-fast-path', input_tokens: sharedRecallHit ? 1890 : 4200, output_tokens: sharedRecallHit ? 790 : 1740, total_tokens: totalTokens, baseline_tokens: 9420 });
    steps.push({ step: 2, agent: 'Patch & Guardrail Agent', action: 'Verified SQL Patch Applied in Single Fast-Path', status: 'verified', detail: `Patch ${patchArt.result.name} generated with 0 dead ends (${totalTokens.toLocaleString('en-US')} tokens).` });

    const run = { incidentId: scenario.id, title: scenario.title, mode: sharedRecallHit ? 'warm-recall' : 'partial-recall', sharedRecallHit, stepsCount: 2, deadEndsCount: 0, totalTokens, patchArtifactId: patchArt.result.artifactId, analysis, steps };
    this.incidentRuns[scenario.id] = run;
    return run;
  }

  async promoteMemory(memoryId, { approvedBy = 'human-sre@traceops', note } = {}) {
    await this.ensureInitialized();
    const res = await this.meko.callTool('memory_promote', { datapack_id: this.datapackId, memory_id: memoryId, approved_by: approvedBy, note });
    return res.result;
  }

  async analyzeCustomSql({ sql, explain, title = 'custom-migration' }) {
    await this.ensureInitialized();
    const ctx = await this.meko.callTool('context_search', { datapack_id: this.datapackId, query: `${title} ${sql} ${explain}`, limit: 4 });
    const analysis = analyzePostgresWorkload({ sql, explain, serviceName: title });
    const art = await this.meko.callTool('artifact_put', { datapack_id: this.datapackId, incident_id: 'CUSTOM', agent_id: 'triage-agent', name: `${title.replace(/[^a-z0-9_-]/gi, '_')}-patch.sql`, mime_type: 'application/sql', content: analysis.safeSqlPatch });
    return { analysis, recalledContext: ctx.result.results, patchArtifactId: art.result.artifactId };
  }

  getBenchmark() {
    const cold = this.incidentRuns['INC-201'];
    const warm = this.incidentRuns['INC-202'];
    if (!cold || !warm) {
      return { ready: false, coldStartTokens: cold?.totalTokens ?? null, warmRecallTokens: warm?.totalTokens ?? null, tokenSavingsPct: null, stepsBefore: cold?.stepsCount ?? null, stepsAfter: warm?.stepsCount ?? null, deadEndsBefore: cold?.deadEndsCount ?? null, deadEndsAfter: warm?.deadEndsCount ?? null };
    }
    return {
      ready: true,
      coldStartTokens: cold.totalTokens,
      warmRecallTokens: warm.totalTokens,
      tokenSavingsPct: Number((((cold.totalTokens - warm.totalTokens) / cold.totalTokens) * 100).toFixed(1)),
      stepsBefore: cold.stepsCount,
      stepsAfter: warm.stepsCount,
      deadEndsBefore: cold.deadEndsCount,
      deadEndsAfter: warm.deadEndsCount
    };
  }

  getState() {
    const m = this.meko.mirror;
    return {
      mode: this.meko.getMode(),
      mcpUrl: null,
      datapackId: this.datapackId,
      datapack: m.datapacks.get(this.datapackId) || null,
      counts: this.meko._getDatapackCounts(this.datapackId),
      memories: [...m.memories],
      decisionTraces: [...m.decisionTraces],
      knowledgeBase: [...m.knowledgeBase],
      artifacts: [...m.artifacts.values()],
      conversations: [...m.conversations.values()],
      tokenUsage: [...m.tokenUsage],
      toolLog: [...m.toolLog].slice(-40),
      incidentRuns: this.incidentRuns,
      benchmark: this.getBenchmark()
    };
  }
}
