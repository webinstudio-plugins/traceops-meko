/**
 * Meko MCP JSON-RPC 2.0 Streamable-HTTP Client + Faithful Local Protocol Mirror.
 *
 * Official yugabyte/meko MCP tools implemented:
 *   datapack_create, datapack_list, datapack_describe,
 *   conversation_create, conversation_add_message, conversation_get,
 *   memory_add, memory_search, memory_promote,
 *   artifact_put, artifact_get,
 *   knowledgebase_search, context_search, track_token_usage
 *
 * Supports Meko Cloud (https://mcp.mekodata.ai/mcp), local `meko` binary (http://127.0.0.1:7777/mcp),
 * and deterministic zero-cost in-memory/browser mirror fallback when MEKO_MCP_URL is unset.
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

const DEFAULT_KB_DOCS = [
  {
    id: 'KB-001',
    datapackId: 'traceops-yugabyte-warroom',
    title: 'YugabyteDB Tablet Splitting, BIGSERIAL Hot-Sharding & Raft Leader Saturation',
    tags: ['yugabyte', 'hot-shard', 'bigserial', 'serial', 'hash', 'tablet', 'raft', 'insert'],
    content: 'Sequential BIGSERIAL or ASC primary keys route all inserts to the last tablet leader, creating CPU and Raft write bottlenecks. Replace with HASH sharding (PRIMARY KEY (tenant_id HASH, id ASC)) or UUIDv4 (gen_random_uuid()).'
  },
  {
    id: 'KB-002',
    datapackId: 'traceops-yugabyte-warroom',
    title: 'PostgreSQL Lock Queue Contention & Non-Concurrent DDL Hazards',
    tags: ['postgres', 'yugabyte', 'lock', 'access-exclusive', 'concurrently', 'alter', 'index', 'timeout'],
    content: 'CREATE INDEX without CONCURRENTLY or ALTER TABLE ADD COLUMN DEFAULT without lock_timeout waits behind long transactions and blocks all incoming SELECT/UPDATE queries. Always set lock_timeout and use CREATE INDEX CONCURRENTLY.'
  },
  {
    id: 'KB-003',
    datapackId: 'traceops-yugabyte-warroom',
    title: 'Connection Pool Saturation vs Underlying Query Latency Diagnosis',
    tags: ['pool', 'hikaricp', 'pgbouncer', 'retry', 'seq-scan', 'p99', 'buffers'],
    content: 'Increasing pool max_connections during a lock queue or 100k+ row Seq Scan amplifies contention. Always inspect pg_stat_activity wait_event and EXPLAIN (ANALYZE, BUFFERS) before tuning pool size.'
  }
];

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function scoreSemanticMatch(queryText, candidateText, candidateTags = [], boost = 1) {
  const qTokens = tokenize(queryText);
  if (qTokens.length === 0) return 0;

  const docTokens = tokenize(candidateText);
  const tagSet = new Set(candidateTags.map((t) => String(t).toLowerCase()));
  const docFreq = new Map();
  for (const tok of docTokens) {
    docFreq.set(tok, (docFreq.get(tok) || 0) + 1);
  }

  let score = 0;
  for (const qt of qTokens) {
    if (tagSet.has(qt)) {
      score += 2.6;
    } else if ([...tagSet].some((tag) => tag.includes(qt) || qt.includes(tag))) {
      score += 1.4;
    }
    const tf = docFreq.get(qt) || 0;
    if (tf > 0) {
      score += (1 + Math.log(1 + tf));
    } else if (docTokens.some((dt) => dt.includes(qt) || qt.includes(dt))) {
      score += 0.55;
    }
  }

  const normalized = (score / (qTokens.length * 2.2)) * boost;
  return Number(Math.min(0.99, normalized).toFixed(3));
}

function makeId(prefix) {
  const uuid = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${uuid}`;
}

export class MekoClient {
  /**
   * @param {object} [options]
   * @param {string} [options.mcpUrl] e.g. https://mcp.mekodata.ai/mcp or http://127.0.0.1:7777/mcp
   * @param {string} [options.token] Bearer token for Meko MCP server
   * @param {string} [options.defaultDatapackId]
   * @param {boolean} [options.fallbackToMirror]
   */
  constructor(options = {}) {
    const env = typeof process !== 'undefined' && process.env ? process.env : {};
    this.mcpUrl = options.mcpUrl ?? env.MEKO_MCP_URL ?? '';
    this.token = options.token ?? env.MEKO_TOKEN ?? '';
    this.defaultDatapackId = options.defaultDatapackId ?? env.MEKO_DATAPACK_ID ?? 'traceops-yugabyte-warroom';
    this.fallbackToMirror = options.fallbackToMirror ?? true;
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
      params: {
        name: toolName,
        arguments: args
      }
    };
  }

  async _postRemoteMcp(payload) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream'
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    const res = await fetch(this.mcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`Meko MCP HTTP ${res.status}: ${errBody || res.statusText}`);
    }

    const contentType = res.headers.get('content-type') || '';
    let rpcResponse;
    if (contentType.includes('text/event-stream')) {
      const sseText = await res.text();
      const dataLines = sseText
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .filter((line) => line && line !== '[DONE]');
      if (dataLines.length === 0) {
        throw new Error('Empty SSE stream from Meko MCP server');
      }
      rpcResponse = JSON.parse(dataLines[dataLines.length - 1]);
    } else {
      rpcResponse = await res.json();
    }

    if (rpcResponse.error) {
      throw new Error(`Meko MCP JSON-RPC error ${rpcResponse.error.code}: ${rpcResponse.error.message}`);
    }

    const rawResult = rpcResponse.result;
    if (rawResult?.content && Array.isArray(rawResult.content)) {
      const textBlock = rawResult.content.find((c) => c.type === 'text' && typeof c.text === 'string');
      if (textBlock) {
        try {
          return JSON.parse(textBlock.text);
        } catch {
          return { text: textBlock.text, raw: rawResult };
        }
      }
    }
    return rawResult;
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

  _executeMirrorTool(toolName, args = {}) {
    const datapackId = args.datapack_id || args.datapackId || this.defaultDatapackId;
    const now = new Date().toISOString();

    switch (toolName) {
      case 'datapack_create': {
        const id = args.datapack_id || args.name || this.defaultDatapackId;
        const pack = {
          datapackId: id,
          name: args.name || id,
          description: args.description || 'TraceOps Collective Memory Datapack',
          metadata: args.metadata || {},
          createdAt: now,
          schemaVersion: 'meko-v1'
        };
        this.mirror.datapacks.set(id, pack);
        return pack;
      }

      case 'datapack_list': {
        return {
          datapacks: [...this.mirror.datapacks.values()].map((dp) => ({
            ...dp,
            counts: this._getDatapackCounts(dp.datapackId)
          }))
        };
      }

      case 'datapack_describe': {
        const dp = this._ensureDatapack(datapackId);
        return {
          ...dp,
          counts: this._getDatapackCounts(dp.datapackId),
          recentSharedRules: this.mirror.memories
            .filter((m) => m.datapackId === dp.datapackId && m.scope === 'shared')
            .slice(-5)
        };
      }

      case 'conversation_create': {
        this._ensureDatapack(datapackId);
        const convId = args.conversation_id || makeId('conv');
        const conv = {
          conversationId: convId,
          datapackId,
          title: args.title || 'Incident War-Room Thread',
          agentId: args.agent_id || 'triage-agent',
          createdAt: now,
          messages: []
        };
        this.mirror.conversations.set(convId, conv);
        return conv;
      }

      case 'conversation_add_message': {
        const conv = this.mirror.conversations.get(args.conversation_id);
        if (!conv) {
          throw new Error(`Conversation not found: ${args.conversation_id}`);
        }
        const msg = {
          messageId: makeId('msg'),
          role: args.role || 'assistant',
          agentId: args.agent_id || 'agent',
          content: args.content || '',
          metadata: args.metadata || {},
          createdAt: now
        };
        conv.messages.push(msg);
        return { conversationId: conv.conversationId, message: msg, messageCount: conv.messages.length };
      }

      case 'conversation_get': {
        const conv = this.mirror.conversations.get(args.conversation_id);
        if (!conv) {
          throw new Error(`Conversation not found: ${args.conversation_id}`);
        }
        return conv;
      }

      case 'memory_add': {
        this._ensureDatapack(datapackId);
        const scope = args.scope === 'shared' ? 'shared' : 'private';
        const traceType = args.trace_type || args.metadata?.traceType || 'observation';
        const mem = {
          memoryId: args.memory_id || makeId('mem'),
          datapackId,
          agentId: args.agent_id || 'triage-agent',
          scope,
          title: args.title || 'Captured Memory',
          content: args.content || '',
          tags: Array.isArray(args.tags) ? args.tags : [],
          traceType,
          incidentId: args.incident_id || args.metadata?.incidentId || null,
          candidateForPromotion: Boolean(args.candidate_for_promotion ?? args.metadata?.candidateForPromotion),
          confidence: args.confidence ?? 0.9,
          metadata: args.metadata || {},
          createdAt: now,
          promotedAt: scope === 'shared' ? now : null,
          promotedBy: scope === 'shared' ? (args.promoted_by || 'system') : null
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
        const limit = args.limit || 8;

        const hits = this.mirror.memories
          .filter((m) => m.datapackId === datapackId)
          .filter((m) => {
            if (scopeFilter === 'shared') return m.scope === 'shared';
            if (scopeFilter === 'private') return m.scope === 'private' && (!agentFilter || m.agentId === agentFilter);
            if (agentFilter) return m.scope === 'shared' || m.agentId === agentFilter;
            return true;
          })
          .map((m) => {
            const boost = m.scope === 'shared' ? 1.25 : 1.0;
            const score = query
              ? scoreSemanticMatch(query, `${m.title} ${m.content}`, m.tags, boost)
              : (m.scope === 'shared' ? 0.95 : 0.75);
            return { ...m, score };
          })
          .filter((m) => !query || m.score > 0.12)
          .sort((a, b) => b.score - a.score)
          .slice(0, limit);

        return { datapackId, query, count: hits.length, memories: hits };
      }

      case 'memory_promote': {
        const mem = this.mirror.memories.find((m) => m.memoryId === args.memory_id);
        if (!mem) {
          throw new Error(`Memory not found: ${args.memory_id}`);
        }
        mem.scope = 'shared';
        mem.candidateForPromotion = false;
        mem.promotedAt = now;
        mem.promotedBy = args.approved_by || 'human-operator';
        mem.promotionNote = args.note || 'Approved via Human-in-the-Loop review for cross-agent recall';
        if (args.tags && Array.isArray(args.tags)) {
          mem.tags = [...new Set([...mem.tags, ...args.tags])];
        }

        // Upgrade matching trace node to promoted
        const trace = this.mirror.decisionTraces.find((t) => t.memoryId === mem.memoryId);
        if (trace) {
          trace.status = 'promoted';
          trace.promotedAt = now;
          trace.promotedBy = mem.promotedBy;
        }
        return {
          memoryId: mem.memoryId,
          datapackId: mem.datapackId,
          previousScope: 'private',
          newScope: 'shared',
          promotedBy: mem.promotedBy,
          promotedAt: mem.promotedAt,
          memory: mem
        };
      }

      case 'artifact_put': {
        this._ensureDatapack(datapackId);
        const artifactId = args.artifact_id || makeId('art');
        const artifact = {
          artifactId,
          datapackId,
          name: args.name || `${artifactId}.txt`,
          mimeType: args.mime_type || 'text/plain',
          incidentId: args.incident_id || null,
          agentId: args.agent_id || 'agent',
          content: args.content || '',
          metadata: args.metadata || {},
          createdAt: now
        };
        this.mirror.artifacts.set(artifactId, artifact);
        return {
          artifactId: artifact.artifactId,
          datapackId: artifact.datapackId,
          name: artifact.name,
          mimeType: artifact.mimeType,
          sizeBytes: artifact.content.length,
          createdAt: artifact.createdAt
        };
      }

      case 'artifact_get': {
        const art = this.mirror.artifacts.get(args.artifact_id);
        if (!art) {
          throw new Error(`Artifact not found: ${args.artifact_id}`);
        }
        return art;
      }

      case 'knowledgebase_search': {
        this._ensureDatapack(datapackId);
        const query = args.query || '';
        const limit = args.limit || 5;
        const results = this.mirror.knowledgeBase
          .filter((doc) => doc.datapackId === datapackId || doc.datapackId === 'traceops-yugabyte-warroom')
          .map((doc) => ({
            ...doc,
            score: query ? scoreSemanticMatch(query, `${doc.title} ${doc.content}`, doc.tags, 1.0) : 0.8
          }))
          .filter((doc) => !query || doc.score > 0.1)
          .sort((a, b) => b.score - a.score)
          .slice(0, limit);
        return { datapackId, query, count: results.length, documents: results };
      }

      case 'context_search': {
        this._ensureDatapack(datapackId);
        const query = args.query || '';
        const limit = args.limit || 8;
        const memHits = this._executeMirrorTool('memory_search', {
          datapack_id: datapackId,
          query,
          scope: args.scope || 'all',
          agent_id: args.agent_id,
          limit: 6
        }).memories.map((m) => ({
          source: 'memory',
          id: m.memoryId,
          scope: m.scope,
          traceType: m.traceType,
          title: m.title,
          snippet: m.content,
          tags: m.tags,
          score: m.score
        }));

        const kbHits = this._executeMirrorTool('knowledgebase_search', {
          datapack_id: datapackId,
          query,
          limit: 4
        }).documents.map((d) => ({
          source: 'knowledge_base',
          id: d.id,
          scope: 'shared',
          traceType: 'runbook',
          title: d.title,
          snippet: d.content,
          tags: d.tags,
          score: d.score
        }));

        const combined = [...memHits, ...kbHits]
          .sort((a, b) => b.score - a.score)
          .slice(0, limit);

        return {
          datapackId,
          query,
          count: combined.length,
          results: combined,
          sharedRecallHit: combined.some((c) => c.source === 'memory' && c.scope === 'shared')
        };
      }

      case 'track_token_usage': {
        this._ensureDatapack(datapackId);
        const inputTokens = Number(args.input_tokens ?? 0);
        const outputTokens = Number(args.output_tokens ?? 0);
        const totalTokens = Number(args.total_tokens ?? (inputTokens + outputTokens));
        const entry = {
          usageId: makeId('tok'),
          datapackId,
          incidentId: args.incident_id || 'INC-UNKNOWN',
          agentId: args.agent_id || 'agent',
          step: args.step || 'execution',
          model: args.model || 'gemini-2.5-flash',
          inputTokens,
          outputTokens,
          totalTokens,
          baselineTokens: Number(args.baseline_tokens ?? totalTokens),
          recordedAt: now
        };
        this.mirror.tokenUsage.push(entry);
        return entry;
      }

      default:
        throw new Error(`Unsupported Meko MCP tool: ${toolName}`);
    }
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

  /**
   * Internal helper used by Postmortem Agent to append a verified runbook into the KB.
   */
  publishKnowledgeDoc({ datapackId, title, tags, content }) {
    const id = `KB-${String(this.mirror.knowledgeBase.length + 1).padStart(3, '0')}`;
    const doc = {
      id,
      datapackId: datapackId || this.defaultDatapackId,
      title,
      tags: tags || [],
      content,
      createdAt: new Date().toISOString()
    };
    this.mirror.knowledgeBase.push(doc);
    return doc;
  }

  /**
   * Call any official yugabyte/meko MCP tool with unified envelope & telemetry.
   */
  async callTool(toolName, args = {}) {
    if (!OFFICIAL_MEKO_TOOLS.includes(toolName)) {
      throw new Error(`Unknown Meko tool "${toolName}". Expected one of: ${OFFICIAL_MEKO_TOOLS.join(', ')}`);
    }

    const datapackId = args.datapack_id || args.datapackId || this.defaultDatapackId;
    const requestPayload = this.buildJsonRpcPayload(toolName, { ...args, datapack_id: datapackId });
    const start = performance.now();
    let mode = 'mirror';
    let result;

    if (this.mcpUrl) {
      try {
        result = await this._postRemoteMcp(requestPayload);
        mode = 'remote';
      } catch (err) {
        if (!this.fallbackToMirror) throw err;
        result = this._executeMirrorTool(toolName, { ...args, datapack_id: datapackId });
        mode = 'mirror-fallback';
      }
    } else {
      result = this._executeMirrorTool(toolName, { ...args, datapack_id: datapackId });
      mode = 'mirror';
    }

    const latencyMs = Number(Math.max(1, performance.now() - start).toFixed(2));
    const envelope = {
      tool: toolName,
      datapackId,
      result,
      latencyMs,
      mode,
      timestamp: new Date().toISOString(),
      requestPayload
    };

    this.mirror.toolLog.push({
      seq: this.mirror.toolLog.length + 1,
      tool: toolName,
      datapackId,
      mode,
      latencyMs,
      timestamp: envelope.timestamp,
      argsSummary: this._summarizeArgs(args),
      requestPayload,
      result
    });

    return envelope;
  }

  _summarizeArgs(args) {
    const out = {};
    for (const [k, v] of Object.entries(args || {})) {
      if (typeof v === 'string' && v.length > 90) {
        out[k] = `${v.slice(0, 87)}...`;
      } else {
        out[k] = v;
      }
    }
    return out;
  }
}
