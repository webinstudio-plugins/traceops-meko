import { TraceOpsOrchestrator } from './lib/engine.mjs';

// Only server.mjs marks its own HTML as API-backed. Static hosting never
// probes an unrelated /api endpoint or receives a credential.
const server = document.documentElement.dataset.runtime === 'server';
const engine = server ? null : new TraceOpsOrchestrator({ mcpUrl: '', token: '' });

async function request(path, data, event) {
  const response = await fetch('./api/' + path, { cache: 'no-store', ...(data && {
    method: 'POST', body: JSON.stringify(data),
    headers: { 'Content-Type': 'application/json', Accept: event ? 'application/x-ndjson' : 'application/json' }
  }) });
  if (!response.ok) throw Error((await response.json()).error || 'TraceOps API error');
  if (!event) return response.json();
  let pending = '';
  const decoder = new TextDecoder();
  for await (const bytes of response.body) {
    const lines = (pending + decoder.decode(bytes, { stream: true })).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      const item = JSON.parse(line);
      if (item.type === 'error') throw Error(item.error);
      if (item.type === 'complete') return item;
      await event(item);
    }
  }
  throw Error('TraceOps stream ended before the incident completed');
}

export async function state() {
  if (server) return request('state');
  await engine.ensureInitialized();
  return engine.getState();
}

export async function run(incidentId, pruneRejected, event) {
  if (server) return (await request('run-incident', { incidentId, pruneRejected }, event)).state;
  await engine.runIncident(incidentId, { pruneRejected, onProgress: event, onFrame: frame => event({ type: 'frame', frame }) });
  return engine.getState();
}

export async function review(ids, revoke = false) {
  const reviewer = { approvedBy: 'war-room-operator' };
  if (server) return (await request(revoke ? 'revoke' : 'promote', {
    ...(revoke ? { memoryId: ids[0] } : { memoryIds: ids }), ...reviewer
  })).state;
  if (revoke) await engine.revokeMemory(ids[0], reviewer);
  else await engine.promoteMemories(ids, reviewer);
  return engine.getState();
}

export async function reset() {
  return server ? (await request('reset', {})).state : engine.reset();
}
