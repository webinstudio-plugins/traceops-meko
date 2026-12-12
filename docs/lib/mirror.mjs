import { sha256 } from './integrity.mjs';

export function base64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
export const unbase64 = str => Uint8Array.from(atob(str), ch => ch.charCodeAt(0));
export const uuid = seed => sha256(seed).slice(0, 32).replace(
  /^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, '$1-$2-4$3-8$4-$5'
);

const guides = [
  ['KB-001', 'Tablet load', 'Compare tablet key distribution, read requests and lock waits during a split.'],
  ['KB-002', 'PostgreSQL maintenance', 'Compare transaction age, VACUUM progress and SQLSTATE from the retry log.'],
  ['KB-003', 'Read locality', 'Compare the client region and tablespace placement with replica latency.']
].map(([id, title, content]) => ({ id, title, content }));

export function newStore(log) {
  return {
    datapacks: new Map(), conversations: new Map(), artifacts: new Map(), memories: [],
    knowledgeBase: structuredClone(guides), decisionTraces: [], tokenUsage: [], reviews: [], toolLog: log
  };
}

export function counts(store, pack) {
  const here = item => item.datapackId === pack;
  const mems = store.memories.filter(here);
  return {
    privateMemories: mems.filter(m => m.scope === 'private').length,
    sharedMemories: mems.filter(m => m.scope === 'shared').length,
    conversations: [...store.conversations.values()].filter(here).length,
    artifacts: [...store.artifacts.values()].filter(here).length,
    knowledgeBaseDocs: store.knowledgeBase.length,
    decisionTraces: store.decisionTraces.filter(here).length
  };
}

function words(text) {
  return new Set(String(text).toLowerCase().match(/[\p{L}\d_]+/gu) || []);
}

// Reproducible lexical overlap. No embedding model or vector database runs here.
function ranked(docs, query, limit) {
  const terms = words(query);
  return docs.map(doc => {
    const corpus = words([doc.title, doc.content, ...(doc.tags || [])].join(' '));
    const hits = [...terms].filter(term => corpus.has(term)).length;
    return { ...doc, score: terms.size ? Number((hits / terms.size).toFixed(4)) : 1 };
  }).filter(doc => doc.score > 0).sort((a,b) => b.score - a.score).slice(0, limit);
}

export function canRead(memory, options) {
  if (memory.datapackId !== options.datapack_id || memory.blocked) return false;
  if (memory.scope === 'shared') return options.scope !== 'private';
  if (options.scope === 'shared' || !options.agent_id || options.agent_id !== memory.agentId) return false;
  // An owner alone is insufficient. Every private read must be incident-local.
  if (memory.incidentId && options.incident_id !== memory.incidentId) return false;
  if (memory.conversationId && options.conversation_id !== memory.conversationId) return false;
  return Boolean(memory.incidentId || memory.conversationId);
}

function knowledgeRows(store, query, pack, limit) {
  const shared = store.memories.filter(m => canRead(m, { datapack_id: pack, scope: 'shared' }));
  return ranked([...shared, ...store.knowledgeBase], query, limit).map(m => ({
    id: m.memoryId || m.id, document_id: m.conversationId || m.id, chunk_text: m.content,
    metadata_filters: m.memoryId ? { source: 'memory', agent_id: m.agentId, memory_id: m.memoryId } : { source: 'guide' },
    distance: 1 - m.score, match_type: 'keyword', rerank_score: m.score
  }));
}

function conversationRow(conv) {
  return { id: conv.conversationId, agent_id: conv.agentId, user_id: 'mirror', app_id: null,
    run_id: conv.runId, title: conv.title, metadata: conv.metadata,
    created_at: conv.createdAt, updated_at: conv.updatedAt };
}

function datapackRow(pack) {
  return { datapack_id: pack.datapackId, datapack_name: pack.name, description: pack.description,
    grant: 'owner', user_id: 'mirror', created_at: pack.createdAt, updated_at: pack.createdAt };
}

// Produce the server-side JSON value only. The client projects the acknowledged
// reply into its local view in exactly one place for both transports.
export function simulate(store, tool, args, options, seq) {
  const pack = options.datapack_id, agent = args.agent_id || 'meko_agent';
  const id = uuid(`${tool}/${pack}/${seq}`);
  const time = new Date(Date.UTC(2026, 0, 1) + seq * 1000).toISOString();
  const conv = store.conversations.get(args.conversation_id);
  const limit = args.limit ?? 10;
  const memoryRows = () => ranked(store.memories.filter(m => canRead(m, options)
    && (!args.run_id || m.conversationId === args.run_id)), args.query, limit).map(m => ({
    id: m.memoryId, memory: m.content, agent_id: m.agentId, run_id: m.conversationId,
    metadata: m.metadata, created_at: m.createdAt, score: m.score
  }));
  switch (tool) {
    case 'datapack_create':
      if (store.datapacks.has(pack)) throw Error('Datapack already exists');
      return { datapack_id: pack, agent_id: agent, name: args.name };
    case 'datapack_list':
      return [...store.datapacks.values()].reverse().filter(dp =>
        dp.name.toLowerCase().includes((args.query || '').toLowerCase())).slice(0, limit || undefined).map(datapackRow);
    case 'datapack_describe': {
      const dp = store.datapacks.get(pack);
      if (!dp) throw Error('Datapack not found');
      const c = counts(store, pack);
      return { ...datapackRow(dp), memory_count: c.privateMemories, collective_memory_count: c.sharedMemories,
        conversation_count: c.conversations, knowledge_count: c.knowledgeBaseDocs + c.sharedMemories };
    }
    case 'conversation_create': {
      const prior = args.session_id && [...store.conversations.values()].find(c =>
        c.datapackId === pack && c.sessionId === args.session_id && c.agentId === agent);
      if (prior) return conversationRow(prior);
      return { id: id.replaceAll('-', ''), agent_id: agent, user_id: 'mirror', app_id: null,
        title: args.title || 'Untitled conversation', run_id: args.run_id || null,
        metadata: JSON.parse(args.metadata || '{}'), created_at: time, updated_at: time };
    }
    case 'conversation_add_message':
    case 'conversation_get': {
      if (conv?.datapackId !== pack || conv?.agentId !== agent) throw Error('Conversation not found for this agent');
      if (tool === 'conversation_get') {
        const start = args.offset || 0;
        return { ...conversationRow(conv), message_count: conv.messages.length,
          ...(args.include_messages && { messages: conv.messages.slice(start, start + (args.limit || 100)) }) };
      }
      const previous = args.seed && conv.messages.find(msg => msg.seed === args.seed);
      return { status: 'accepted', message_id: previous?.message_id || id, conversation_id: conv.conversationId };
    }
    case 'memory_add':
      return { results: [{ id, memory: args.text, event: 'ADD', actor_id: agent, role: 'assistant' }] };
    case 'memory_search':
      return { results: memoryRows() };
    case 'memory_promote':
      return { inserted_ids: args.memory_ids, updated_ids: [], not_found_ids: [] };
    case 'knowledgebase_search': {
      const results = knowledgeRows(store, args.query, pack, limit);
      return { results, count: results.length };
    }
    case 'context_search': {
      const source = args.force_source || 'auto';
      return { results: {
        memory: ['memory', 'auto'].includes(source) ? memoryRows() : null,
        knowledge_base: ['knowledge_base', 'auto'].includes(source) ? knowledgeRows(store, args.query, pack, limit) : null,
        conversation: null
      } };
    }
    case 'artifact_put': {
      const bytes = unbase64(args.content_base64);
      if (bytes.length > 5 * 1024 * 1024) throw Error('Artifact exceeds 5 MiB');
      const hash = sha256(bytes);
      return store.artifacts.get(pack + '/' + hash)?.row || { artifact_id: id, content_hash: hash,
        filename: args.filename, content_type: args.content_type, size_bytes: bytes.length, stored_in: 'memory', created_at: time };
    }
    case 'artifact_get': {
      const art = store.artifacts.get(pack + '/' + args.content_hash);
      if (!art) throw Error('Artifact not found in this datapack');
      return { ...art.row, content_base64: art.content_base64 };
    }
    case 'track_token_usage':
      return { status: 'recorded', input_tokens: args.input_tokens, output_tokens: args.output_tokens, total_tokens: args.total_tokens };
    default:
      throw Error('Unknown Meko tool');
  }
}
