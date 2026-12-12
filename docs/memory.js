import { OFFICIAL_MEKO_TOOLS } from './lib/engine.mjs';
import { btn, esc, fmt, heading, icon, highlight, shortId } from './ui.js';

const filters = {
  All: () => true, Memory: t => t.startsWith('memory_'), Conversations: t => t.startsWith('conversation_'),
  Artifacts: t => t.startsWith('artifact_'), Datapacks: t => t.startsWith('datapack_'),
  Search: t => t.endsWith('_search'), Usage: t => t === 'track_token_usage'
};

function panel(state, shared) {
  const live = state.mode === 'remote';
  const items = state.memories.filter(m => (m.scope === 'shared') === shared);
  const title = shared ? 'Promoted shared datapack' : 'Private agent memory';
  const color = shared ? 'cyan' : 'orange';
  return `<section class="panel scope-panel ${color}"><div class="panel-head">
    ${heading(shared ? 'database' : 'lock',title)}<span class="count">${items.length}</span>
    <span class="annotation">${shared ? 'Cross-incident recall' : 'Review required'}</span></div>
    <div class="memory-list">${items.map(m => {
      const dead = m.traceType === 'rejected_hypothesis';
      const action = shared ? 'revoke' : 'promote';
      return `<div class="memory-row">
        <button data-inspect="${esc(m.memoryId)}" class="memory-data">
        <span class="decision-icon ${dead ? 'red' : 'green'}">${icon(dead ? 'bad' : 'good',17)}</span>
        <span><strong>${esc(m.title)}</strong>
        <span class="mono">${esc(m.incidentId)} · ${esc(m.agentId)} · ${esc(shortId(m.memoryId))}${m.blocked ? ' · recall blocked' : ''}</span></span></button>
        ${btn(action,shared ? live ? 'Block recall' : 'Revoke' : m.blocked ? 'Restore' : 'Promote', shared ? 'revoke' : 'up',
          'compact ' + (shared ? '' : 'promote'), `data-memory="${esc(m.memoryId)}"`)}</div>`;
    }).join('') || `<div class="empty">${icon(shared ? 'database' : 'lock',22)}
      <strong>${shared ? 'No shared traces yet' : state.memories.length ? 'All candidates reviewed' : 'No private traces yet'}</strong>
      <p>${shared ? 'Only reviewed traces can guide a later incident.' : state.memories.length ? 'New cold runs stage fresh private traces.' : 'Run a cold incident to create candidates.'}</p>
      ${!state.memories.length ? '<a class="text-link" href="#war">Open war-room →</a>' : ''}</div>`}
    </div></section>`;
}

function toolColor(name) {
  if (name.startsWith('memory_')) return 'cyan';
  if (name.includes('usage')) return 'orange';
  if (name.includes('artifact')) return 'purple';
  if (name.endsWith('search')) return 'green';
  return '';
}

export function currentFrame(model) {
  const rows = model.state.toolLog.filter(f => filters[model.filter](f.tool || f.method)).reverse();
  const selected = rows.find(f => f.seq === model.frame) || rows[0];
  return { rows, selected };
}
export function wirePayload(model) {
  const { selected } = currentFrame(model);
  if (!selected) return '';
  const value = model.response ? selected.responsePayload : selected.requestPayload;
  return JSON.stringify(value ?? (selected.error ? { error: selected.error } : null), null, 2);
}
export function wire(model) {
  const { rows, selected } = currentFrame(model);
  const all = model.state.toolLog;
  const coverage = new Set(all.map(f => f.tool).filter(t => OFFICIAL_MEKO_TOOLS.includes(t)));
  const request = wirePayload(model);
  return `<section class="panel wire">
    <div class="panel-head">${heading('wire','MCP wire inspector')}<span class="protocol">JSON-RPC 2.0</span>
      <button data-action="coverage" class="coverage text-link">${coverage.size} / 14 tools ${icon('link',15)}</button>
      <span class="mono muted">${fmt(all.length)} frames</span>
    </div>
    <div class="wire-box">
    <div class="wire-main"><div class="filters">${Object.keys(filters).map(k =>
      `<button data-filter="${k}" aria-pressed="${k === model.filter}">${k}${k === 'All' ? ` <small>${all.length}</small>` : ''}</button>`).join('')}</div>
      <div class="wire-scroll" id="mcp-log-list"><div class="wire-row wire-head"><span>ID</span><span>Method</span><span>Tool</span><span>Scope</span><span>Latency</span><span>Tokens</span></div>
      ${rows.map(f => `<button class="wire-row" data-frame="${f.seq}" aria-pressed="${f.seq === selected?.seq}">
        <span class="muted" title="${esc(f.id)}">#${String(f.seq).padStart(3,'0')}</span>
        <span title="${esc(f.method)}">${esc(f.method)}</span>
        <span class="${f.error ? 'red' : toolColor(f.tool || '')}">${esc(f.tool || '—')}</span>
        <span><b class="scope ${f.scope}">${f.scope}</b></span>
        <span>${f.latency_ms.toFixed(2)} ms</span><span>${f.error ? 'Error' : f.tokens ? fmt(f.tokens) : '—'}</span>
      </button>`).join('') || '<p class="empty">No frames match this filter.</p>'}
      </div>
    </div>
    <aside id="wire-drawer" aria-label="JSON payload drawer">
      <div class="payload-tabs"><span class="mono cyan">${esc(selected?.id || 'JSON')}</span>
        <button data-payload="request" aria-pressed="${!model.response}">Request</button>
        <button data-payload="response" aria-pressed="${model.response}">Response</button>
        <button class="icon-btn" title="Copy JSON" data-action="copy-frame" aria-label="Copy JSON">${icon('copy',16)}</button>
      </div>
      <pre tabindex="0" id="mcp-inspector" class="syntax">${request ? highlight(request, true) : 'Select a frame to view JSON.'}</pre>
      <div class="payload-foot">${selected ? `<span>${esc(selected.tool || selected.method)}</span><span>${selected.latency_ms.toFixed(3)} ms · ${fmt(selected.tokens)} tokens</span>` : ''}</div>
    </aside></div></section>`;
}

export function memory(model) {
  const { state } = model;
  return `<div class="page-heading"><div><h1>Meko shared memory</h1>
    <p>Review private decisions and control what the next incident can recall.</p></div>
    <div class="head-actions"><button data-action="artifacts" class="btn">${icon('file',16)}Artifacts <span class="mono">${state.artifacts.length}</span></button>
      <button data-action="datapack" class="btn">${icon('database',16)}Datapack <span class="mono">${esc(shortId(state.datapackId))}</span></button></div>
    </div>
    ${state.mode === 'remote' ? '<p class="notice">Live promotion is permanent. Blocking recall excludes a trace in this session only. The shared copy remains in Meko.</p>' : ''}
    <div class="memory-panels">${panel(state,false)}${panel(state,true)}</div>
    <div id="inspector">${wire(model)}</div>`;
}
