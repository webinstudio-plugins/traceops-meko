import { analyzePostgresWorkload, INCIDENT_SCENARIOS } from './lib/engine.mjs';
import { $, btn, esc, fmt, heading, highlight, icon, note } from './ui.js';

const examples = [
  { label: 'Blocking DDL',
    sql: `CREATE INDEX idx_orders_customer
  ON orders (customer_id, created_at DESC)
  INCLUDE (total_cents);

ALTER TABLE orders ADD COLUMN region
  TEXT DEFAULT 'us-east' NOT NULL;

SELECT id, total_cents FROM orders
WHERE customer_id = 8421 ORDER BY created_at DESC;`,
    explain: `Sort  (actual time=824.21..841.15 rows=3200 loops=1)
  Sort Key: created_at DESC
  Sort Method: external merge  Disk: 18432kB
  Buffers: shared hit=612 read=4810
  -> Seq Scan on orders (actual time=0..741 rows=3200 loops=1)
       Filter: (customer_id = 8421)
       Rows Removed by Filter: 412000
Execution Time: 846.62 ms`
  },
  { ...INCIDENT_SCENARIOS['INC-201'], label: 'Tablet scan' },
  { ...INCIDENT_SCENARIOS['INC-301'], label: '40001 storm' },
  { ...INCIDENT_SCENARIOS['INC-401'], label: 'Geo latency' }
];

function editor(id, title, tag, glyph) {
  return `<section class="panel editor"><div class="panel-head">${heading(glyph,title)}
    <span class="language">${tag}</span><button data-clear="${id}" class="soft">Clear</button></div>
    <div class="editor-body"><pre class="numbers" aria-hidden="true"></pre>
      <div class="input-box"><pre class="syntax" aria-hidden="true"></pre>
      <textarea id="${id}-input" aria-label="${title}" spellcheck="false" autocomplete="off" autocapitalize="off" wrap="off" placeholder="Paste ${id === 'sql' ? 'SQL' : 'text or JSON plan'} here…"></textarea></div>
    </div></section>`;
}

export function sqlView() {
  return `<div class="page-heading"><div><h1>SQL &amp; EXPLAIN analyzer</h1>
    <p>Static review for PostgreSQL and YugabyteDB YSQL. Input stays in this tab.</p></div>
    <div class="presets" role="group" aria-label="SQL presets">${examples.map((e,i) =>
      `<button data-preset="${i}">${e.label}</button>`).join('')}</div></div>
    <div class="sql-layout"><div class="editor-stack">
      ${editor('sql','SQL migration','SQL','terminal')}${editor('explain','EXPLAIN (ANALYZE, BUFFERS)','Text / JSON','steps')}
      <div class="editor-foot">${note('Live diagnostics · SQL is never executed') }${btn('analyze','Analyze SQL','pulse','primary','id="btn-analyze-sql"')}</div>
    </div>
    <div class="analysis-stack" id="sql-analysis-output"></div></div>`;
}

function paint(input) {
  const code = input.closest('.editor-body');
  const text = input.value;
  code.querySelector('.syntax').innerHTML = text.length > 64000 ? esc(text) : highlight(text) + '\n';
  code.querySelector('.numbers').textContent = text.split('\n').map((_, i) => i+1).join('\n');
  syncEditor(input);
}
function syncEditor(input) {
  const code = input.closest('.editor-body');
  code.querySelector('.syntax').style.transform = `translate(${-input.scrollLeft}px,${-input.scrollTop}px)`;
  code.querySelector('.numbers').style.transform = `translateY(${-input.scrollTop}px)`;
}

let updateTimer;
export function initSql(model) {
  $('#sql').innerHTML = sqlView();
  for (const input of document.querySelectorAll('.editor textarea')) {
    input.addEventListener('scroll', () => syncEditor(input));
    input.addEventListener('input', () => {
      paint(input);
      model.analysis = null;
      const copy = $('#copy-patch');
      if (copy) copy.disabled = true;
      for (const button of document.querySelectorAll('[data-preset]')) button.setAttribute('aria-pressed','false');
      clearTimeout(updateTimer);
      updateTimer = setTimeout(() => analyze(model), 120);
    });
  }
  preset(model, 0);
}

export function preset(model, index) {
  const value = examples[index];
  for (const id of ['sql','explain']) {
    const input = $('#' + id + '-input');
    input.value = value[id];
    input.scrollTop = input.scrollLeft = 0;
    paint(input);
  }
  for (const button of document.querySelectorAll('[data-preset]')) {
    button.setAttribute('aria-pressed', String(Number(button.dataset.preset) === index));
  }
  analyze(model);
}

export function analyze(model) {
  clearTimeout(updateTimer);
  const sql = $('#sql-input').value, explain = $('#explain-input').value;
  const holder = $('#sql-analysis-output');
  if (sql.length + explain.length > 131072) {
    holder.innerHTML = '<p class="notice">Use a SQL and plan excerpt under 128 Ki characters.</p>';
    model.analysis = null;
    return;
  }
  const a = model.analysis = analyzePostgresWorkload({ sql, explain, serviceName: 'workbench' });
  const riskColor = a.riskScore >= 70 ? 'red' : a.riskScore >= 15 ? 'orange' : 'green';
  const m = a.explainMetrics;
  const metrics = [[m.executionTimeMs != null ? fmt(m.executionTimeMs) + ' ms' : '—','Execution'],
    [m.scannedRows ? fmt(m.scannedRows) : '—','Scan rows'], [m.storageReadRequests ? fmt(m.storageReadRequests) : '—','Read RPCs']];
  holder.innerHTML = `<div class="panel risk">
    <div class="score-box"><div class="score-ring ${riskColor}">
      <svg viewBox="0 0 84 84" aria-hidden="true"><circle cx="42" cy="42" r="36" class="track"/>
      <circle cx="42" cy="42" r="36" pathLength="100" stroke-dasharray="${a.riskScore} 100"/></svg>
      <b>${a.riskScore}</b><small>/ 100</small></div>
      <div class="risk-info"><div><h2>Risk score</h2> <span class="severity-tag ${riskColor}">${a.severity}</span></div>
      <p>${a.findingsCount} static findings · ${esc(a.tableName)}</p>
      <button data-action="lock-guide" class="lock-line" title="Compare PostgreSQL and YSQL locking">${icon('lock',14)}PG lock <b>${a.lockLevel}</b>${icon('info',13)}</button></div>
      <div class="plan-stats">${metrics.map(([v,k]) => `<span>${k} <b>${v}</b></span>`).join('')}</div>
    </div>
    <div class="hazards"><div class="panel-head">${heading('alert','Safety diagnostics')}<span class="count">${a.findingsCount}</span><span class="annotation">Select a finding</span></div>
      <div class="finding-scroll">${a.findings.map(f => `<details>
        <summary><span class="severity-tag ${f.severity === 'critical' || f.severity === 'high' ? 'red' : f.severity === 'low' ? 'cyan' : 'orange'}">${f.severity}</span>
        <strong>${esc(f.title)}</strong>${icon('down',15)}</summary>
        <div><code>${esc(f.id)}</code><p>${esc(f.evidence)} ${esc(f.impact)}</p><p>${esc(f.recommendation)}</p></div></details>`).join('') ||
        `<p class="quiet">${sql.trim() || explain.trim() ? 'No known rule matched. Check the catalog and validate on staging.' : 'Paste SQL or an execution plan to start.'}</p>`}
      </div></div>
    </div>
    <div class="panel patch"><div class="panel-head">${heading('code','Migration proposal')}
      ${btn('copy-patch','Copy SQL','copy','compact','id="copy-patch"')}</div>
      <pre class="syntax" tabindex="0">${highlight(a.safeSqlPatch)}</pre>
      <button class="checksum-line" data-action="analysis-digest" title="View SHA-256 integrity checksum">
        ${icon('shield',15)}SHA-256 integrity checksum <code>${a.checksum.slice(0,16)}…</code>${icon('link',14)}</button>
    </div>`;
}
