import { AGENTS, BENCHMARK_LABEL, PAIRS, INCIDENT_SCENARIOS } from './lib/engine.mjs';
import { btn, esc, fmt, heading, icon, legend, note, pct } from './ui.js';
import { graph } from './graph.js';

export function context(model) {
  const pair = PAIRS[model.pair];
  const cold = model.state.incidentRuns[pair.cold], warm = model.state.incidentRuns[pair.warm];
  const memories = model.state.memories.filter(m => m.pair === pair.id);
  return { pair, cold, warm, memories, selected: model.selected, mobile: matchMedia('(max-width: 640px)').matches };
}

export function traceDetail({ pair, cold, warm, memories, selected }) {
  const count = memories.filter(m => m.scope === 'shared').length;
  const dead = pair.dead.find(d => d.key === selected);
  let title = pair.title, detail = pair.alert, color = 'orange', glyph = 'pulse';
  if (dead) {
    title = dead.title; detail = dead.detail; color = 'red'; glyph = 'bad';
  } else if (selected === 'fix') {
    title = pair.remedy; detail = pair.evidence; color = 'green'; glyph = 'good';
  } else if (selected === 'hub') {
    title = count ? 'Promoted to shared Meko' : 'Human review required';
    detail = count ? `${count} approved ${count === 1 ? 'trace is' : 'traces are'} eligible for recall. ${warm ? `${warm.skipped.length} of ${pair.dead.length} dead ends skipped on ${pair.warm}.` : 'Run the warm incident to test recall.'}`
      : 'Each rejected hypothesis stays private until you explicitly promote it.';
    color = 'cyan'; glyph = 'database';
  } else if (selected === 'warm') {
    title = pair.warm + ' · ' + INCIDENT_SCENARIOS[pair.warm].serviceName;
    detail = warm ? `${fmt(warm.totalTokens)} tokens across ${warm.stepsCount} steps. ${warm.skipped.length} rejected hypotheses skipped.`
      : 'Run warm recall with or without promotions to measure the difference.';
    color = 'cyan'; glyph = 'bolt';
  }
  return `<div class="detail-text"><div class="detail-label ${color}">${icon(glyph,15)}${esc(title)}</div><p>${esc(detail)}</p></div>
    ${cold ? btn('patch','View patch', 'code','compact') : btn('scenario','View scenario','file','compact')}`;
}

function pipeline({ pair, cold, warm }, progress) {
  const latest = warm || cold;
  const active = progress?.index;
  const descriptions = !latest && !progress
    ? ['Inspect alerts and test hypotheses', 'Check SQL and prepare a fix', 'Record decisions and token usage']
    : [warm ? `${warm.recalledMemoryIds.length} shared traces recalled` : `${pair.dead.length} hypotheses rejected`,
        'Patch passed static checks', `${fmt(latest?.totalTokens)} fixture tokens logged`];
  return `<div class="panel pipeline">
    <div class="panel-head">${heading('agents','Agent handoff')}<span class="counter">${progress ? active : latest ? 3 : 0} / 3</span></div>
    <ol id="agent-timeline">${AGENTS.map((name,i) => {
      const done = progress ? i < active : !!latest;
      const running = active === i;
      const text = running ? ['Searching context…','Verifying proposal…','Recording usage…'][i] : descriptions[i];
      return `<li class="${running ? 'running' : done ? 'done' : ''}">
        <button type="button" data-agent="${i}" aria-label="Inspect ${esc(name)}">
        <span class="agent-icon ${['orange','cyan','green'][i]}">${icon(['inspect','code','shield'][i],19)}</span>
        <span class="agent-info"><strong>${esc(name)}</strong><small>${esc(text)}</small></span>
        ${running ? '<span class="spinner"></span>' : done ? icon('good',16) : `<span class="order">0${i+1}</span>`}</button>
      </li>`;
    }).join('')}</ol>
  </div>`;
}

export function feed(log) {
  return `<div class="panel-head">${heading('wire','MCP wire feed')}
    <a class="text-link" href="#memory">${log.length} frames ${icon('link',14)}</a></div>
    <div class="feed-rows">${log.slice(-4).reverse().map(entry =>
    `<button data-frame="${entry.seq}"><span class="seq">#${String(entry.seq).padStart(3,'0')}</span>
    <span class="tool ${entry.error ? 'red' : ''}">${esc(entry.tool || entry.method)}</span><span>${entry.latency_ms.toFixed(2)} ms</span></button>`
  ).join('') || '<p>Run an incident to inspect MCP traffic.</p>'}</div>`;
}

function kpis({ pair, cold, warm }, benchmark) {
  const costs = [...Object.values(pair.costs), ...pair.dead.map(d => d.cost)];
  const ref = costs.reduce((sum,cost) => sum + cost[0] + cost[1], 0);
  const items = [
    ['tokens','Token usage',cold?.totalTokens ?? ref,warm?.totalTokens,benchmark.tokenSavingsPct],
    ['steps','Resolution steps',cold?.stepsCount ?? costs.length,warm?.stepsCount],
    ['bad','Repeated dead ends',cold?.deadEndsCount ?? pair.dead.length,warm?.deadEndsCount]
  ];
  return `<div class="kpi-grid">${items.map(([glyph,label,before,after,delta]) => {
    const fraction = after == null ? 0 : after / before;
    return `<article class="panel kpi"><div class="kpi-head">${icon(glyph,17)}<h3>${label}</h3>
      ${after != null ? `<span class="change ${after === before ? 'flat' : ''}">${after === before ? '' : icon('decrease',13)}${pct(delta ?? 100 * (1 - fraction))}</span>` : `<span class="muted mono">${cold ? 'COLD' : 'BASELINE'}</span>`}
    </div><div class="kpi-bottom"><div class="kpi-value" id="kpi-${glyph === 'bad' ? 'deadends' : glyph}">${fmt(before)} ${icon('arrow',21)}
      <strong>${fmt(after)}</strong></div><div class="kpi-bars" aria-hidden="true"><i></i><i style="--width:${fraction*100}%"></i></div></div></article>`;
  }).join('')}</div>`;
}

export function war(model) {
  const ctx = context(model);
  const { pair, cold, warm, memories } = ctx;
  const pending = memories.filter(m => m.scope === 'private').length;
  const busy = model.busy;
  const phase = model.progress ? 'Running ' + model.progress.incidentId : warm ? (
    warm.mode === 'warm-recall' ? 'Recall complete' : warm.mode === 'partial-recall' ? 'Partial recall' : 'No recall hits'
  ) : !cold ? 'Scenario preview' : pending ? 'Review pending' : 'Ready for recall';
  return `<div class="page-heading war-heading">
    <div><div class="title-row"><h1>Incident war-room</h1><span class="severity"><i></i>SEV-1</span></div>
    <div class="scenario-row">
      <label class="select-label">${esc('Pair ' + pair.id + ': ' + pair.name)} ${icon('down',15)}
        <select aria-label="Incident pair" id="pair-select" ${busy ? 'disabled' : ''}>${Object.values(PAIRS).map(p =>
          `<option value="${p.id}" ${p.id === pair.id ? 'selected' : ''}>Pair ${p.id}: ${esc(p.name)}</option>`).join('')}</select>
      </label><span class="vr"></span><span class="mono">${pair.cold} ${icon('arrow',14)} ${pair.warm}</span>
      <span class="vr long"></span><span class="long">${pair.platform}</span>
    </div></div>
    <div class="workflow">
      ${btn('cold','Run Cold Start','play',!cold ? 'primary' : '',`id="btn-run-cold" ${busy ? 'disabled' : ''}`)}
      ${icon('next',15)}
      ${btn('review','Review &amp; memory_promote','up',cold && pending ? 'primary' : '',`id="btn-promote-top" ${!cold || busy ? 'disabled' : ''}`)}
      ${icon('next',15)}
      ${btn('warm','Run Warm Recall','bolt',cold && !pending ? 'primary' : 'recall',`id="btn-run-warm" ${!cold || busy ? 'disabled' : ''}`)}
    </div>
  </div>
  <div class="war-layout"><div class="panel trace">
    <div class="panel-head">${heading('branch','Causal decision trace')}
      <div class="head-actions"><span class="phase ${warm?.mode === 'warm-recall' ? 'green' : warm ? 'cyan' : 'orange'}"><b class="status-dot"></b>${phase}</span>
        <button class="icon-btn" title="Expand graph" aria-label="Expand graph" data-action="expand">${icon('expand')}</button></div>
    </div>
    <div class="canvas">${graph(ctx)}</div>
    <div class="trace-detail">${traceDetail(ctx)}</div>
  </div><aside class="war-side">${pipeline(ctx, model.progress)}<div class="panel feed">${feed(model.state.toolLog)}</div></aside></div>
  <div class="metrics-head"><h2>Cold vs warm</h2>${legend()}
    <label class="toggle"><input type="checkbox" role="switch" id="prune" ${model.prune ? 'checked' : ''} ${busy ? 'disabled' : ''}>
      <span class="switch"></span>Prune rejected traces</label>
  </div>
  ${kpis(ctx, model.state.benchmarks[pair.id])}
  <div class="footer">${note(BENCHMARK_LABEL + ' · Fixed token costs · No database execution')}
    <a class="text-link" href="#benchmark">Benchmark &amp; export ${icon('arrow',15)}</a></div>`;
}
