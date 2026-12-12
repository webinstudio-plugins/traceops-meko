import { PAIRS, BENCHMARK_LABEL, handoff, verifyPacket } from './lib/engine.mjs';
import { btn, esc, fmt, heading, icon, legend, note, pct } from './ui.js';

const measures = { Tokens: ['coldStartTokens','warmRecallTokens'], Steps: ['stepsBefore','stepsAfter'], 'Dead ends': ['deadEndsBefore','deadEndsAfter'] };
const pairList = Object.values(PAIRS);

function chart(model) {
  const { benchmarks } = model.state;
  const [a,b] = measures[model.metric];
  const mobile = matchMedia('(max-width: 640px)').matches;
  const width = mobile ? 310 : 700;
  const range = width - (mobile ? 63 : 85);
  const max = Math.max(1, ...Object.values(benchmarks).flatMap(s => [s[a],s[b]]));
  const names = ['Tablet hot-shard', '40001 read restart', 'Geo-partition latency'];
  const bar = (value, y, color) => {
    const pixels = range * (value || 0) / max;
    return `<rect y="${y}" width="${range}" height="13" rx="3" fill="#1b252f"/>
      <rect y="${y}" width="${pixels}" height="13" rx="3" fill="${color}"/>
      <text x="${pixels + 10}" y="${y+11.5}" class="bar-value">${fmt(value)}</text>`;
  };
  return `<svg class="bars" viewBox="0 0 ${width} 323" role="img" aria-label="Cold and warm ${model.metric} by pair">
    ${pairList.map((pair, i) => {
      const s = benchmarks[pair.id];
      const delta = s.ready ? pct(100*(1 - s[b]/s[a])) : 'Pending';
      return `<g transform="translate(0 ${i*111})">
        <text class="bar-name" y="19">${pair.id} · ${names[i]}</text>
        ${mobile ? '' : `<text class="bar-ids" x="208" y="19">${pair.cold} → ${pair.warm}</text>`}
        <text class="bar-delta ${s.ready ? '' : 'pending'}" x="${width-2}" y="19" text-anchor="end">${s.ready && s[b] < s[a] ? '↓ ' : ''}${delta}</text>
        ${bar(s[a],36,'#f97316')}${bar(s[b],62,'#06b6d4')}
        ${i < 2 ? `<path d="M0 96 H${width}" stroke="#26313c"/>` : ''}
      </g>`;
    }).join('')}</svg>`;
}

export function audit(model) {
  const tampered = !!model.tampered;
  const packet = model.tampered || handoff(model.state);
  const valid = verifyPacket(packet);
  const pairs = packet.payload.pairs;
  const reviewed = model.state.counts.sharedMemories;
  const none = !pairs.length;
  const disabled = none ? 'disabled' : '';
  const status = none ? 'No incidents yet' : !valid ? 'Checksum mismatch' : model.verified ? 'Checksum verified' : 'Checksum ready';
  return `<div class="panel-head">${heading('shield','Handoff integrity')}<span class="protocol">JSON · v2</span></div>
    <div class="audit-body">
      <div class="file-info"><span class="file-icon">${icon('brackets',23)}</span><div><strong>traceops-handoff.json</strong>
        <p>${pairs.length} pairs · ${reviewed} approved traces</p></div>
        <button class="icon-btn" title="Inspect packet" aria-label="Inspect packet" data-action="packet" ${disabled}>${icon('expand')}</button></div>
      <div class="audit-list">${pairList.map(p => {
        const b = model.state.benchmarks[p.id];
        return `<div><span class="pair-key">${p.id}</span> <span>${p.cold} → ${p.warm}</span>
          <span class="${b.ready ? 'green' : 'muted'}">${b.ready ? icon('good',15) + ' Complete' : 'Pending'}</span></div>`;
      }).join('')}</div>
      <div class="digest"><h3>SHA-256 integrity checksum</h3>
        <code>${none ? 'Run an incident to create a handoff.' : esc(packet.checksum)}</code>
        <p class="${none ? 'muted' : valid ? 'green' : 'red'}" id="verify-status" role="status">${icon(!valid ? 'bad' : none ? 'info' : 'good',16)}${status}</p></div>
      <div class="audit-checks">${btn('verify','Verify','shield','',disabled)}
        ${btn('tamper',tampered ? 'Restore original' : 'Simulate Tamper',tampered ? 'reset' : 'alert','',disabled)}</div>
      ${btn('export','Export JSON','download','primary',none || tampered ? 'disabled' : '')}
      <p class="audit-caption">${tampered ? 'The test copy has one extra token. Restore the original to export.' : 'Covers the canonical JSON payload. Anyone can recompute it.'}</p>
    </div>`;
}

export function benchmark(model) {
  const a = model.state.aggregate;
  const items = [['Token usage', a.coldStartTokens, a.warmRecallTokens],['Steps',a.stepsBefore,a.stepsAfter],['Dead ends',a.deadEndsBefore,a.deadEndsAfter]];
  return `<div class="page-heading"><div><h1>Cold vs warm benchmark</h1>
    <p>${BENCHMARK_LABEL} · ${a.completed} of 3 pairs complete</p></div>
    <div class="head-actions">${btn('print','Print postmortem','print','',a.completed ? '' : 'disabled')}
      ${btn('run-all','Review &amp; replay all','play','primary',model.busy ? 'disabled' : '')}</div>
    </div>
    <div class="benchmark-layout"><div class="bench-main">
      <div class="panel summary">
        <div><span>Aggregate savings</span><strong class="green">${pct(a.tokenSavingsPct)}</strong><small>${fmt(a.tokensSaved)} tokens saved</small></div>
        ${items.map(([label, before, after]) => `<div><span>${label}</span>
          <strong>${a.completed ? fmt(after) : '—'}</strong><small>from ${a.completed ? fmt(before) : '—'} cold</small></div>`).join('')}
      </div>
      <div class="panel chart"><div class="panel-head">${heading('chart','Incident pairs')}${legend()}</div>
        <div class="chart-body"><div class="chart-tabs">${Object.keys(measures).map(k =>
          `<button data-metric="${k}" aria-pressed="${model.metric === k}">${k}</button>`).join('')}</div>
          ${chart(model)}</div>
      </div>
    </div><section class="panel audit" id="audit">${audit(model)}</section></div>
    <div class="footer">${note('Fixed per-step token costs · Only completed pairs contribute to totals · No database execution')}
      <button data-action="method" class="text-link">Benchmark method ${icon('link',15)}</button></div>`;
}

export function postmortem(state) {
  const { payload, checksum } = handoff(state);
  return `<h1>TraceOps · Incident postmortem</h1><p>${esc(payload.runtime)} · ${BENCHMARK_LABEL}</p>
    <p>Fixed per-step fixture costs. No model spend or database performance was measured.</p>
    <h2>${pct(state.aggregate.tokenSavingsPct)} token savings · ${state.aggregate.completed} complete pairs</h2>
    ${payload.pairs.map(p => {
      const b = p.benchmark;
      return `<article><h2>${p.id} · ${esc(p.title)}</h2>
        <p>${p.cold?.incidentId || '—'} → ${p.warm?.incidentId || '—'} · Tokens ${fmt(b.coldStartTokens)} → ${fmt(b.warmRecallTokens)} · Steps ${fmt(b.stepsBefore)} → ${fmt(b.stepsAfter)} · Dead ends ${fmt(b.deadEndsBefore)} → ${fmt(b.deadEndsAfter)}</p>
        ${p.approvedTraces.map(m => `<p><strong>${esc(m.title)}</strong> · ${esc(m.text)}</p>`).join('')}</article>`;
    }).join('')}
    <h3>Canonical JSON · SHA-256 integrity checksum</h3><code>${checksum}</code>`;
}
