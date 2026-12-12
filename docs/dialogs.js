import { $, btn, esc, dialogHead, fmt, highlight, icon, shortId } from './ui.js';
import { context, traceDetail } from './war.js';
import { graph } from './graph.js';
import { AGENTS, INCIDENT_SCENARIOS, OFFICIAL_MEKO_TOOLS, PAIRS } from './lib/engine.mjs';

export function dialog(title, body, cls = '') {
  const el = $('#dialog');
  el.className = cls;
  el.innerHTML = dialogHead(title) + body;
  if (!el.open) el.showModal();
  el.scrollTop = 0;
}

export function codeDialog(title, code, json = false) {
  dialog(title, `<pre id="dialog-code" class="syntax">${highlight(code, json)}</pre>
    <div class="dialog-actions">${btn('copy-dialog','Copy','copy')}${btn('close','Done',null,'primary')}</div>`, 'code-dialog');
}

export function reviewDialog(model, all = false, id) {
  const live = model.state.mode === 'remote';
  const candidates = model.state.memories.filter(m => id ? m.memoryId === id : all || m.pair === model.pair);
  model.review = { all, ids: candidates.map(m => m.memoryId) };
  const copy = live
    ? 'Promotion permanently moves a private trace into team-visible Meko knowledge. Unchecking a shared trace blocks recall in this TraceOps session only.'
    : 'Checked traces enter shared Meko memory. Uncheck a trace to keep it private or revoke its promotion.';
  dialog('Review & memory_promote', `<div class="dialog-body">
    <p>${copy}</p>
    <div class="review-list">${candidates.map(m => {
      const rejected = m.traceType === 'rejected_hypothesis';
      return `<label class="review-item"><input type="checkbox" value="${esc(m.memoryId)}" checked>
        <span><span class="review-label ${rejected ? 'red' : 'green'}">${m.incidentId} · ${rejected ? 'DEAD END' : 'VERIFIED'} · ${m.blocked ? 'BLOCKED' : m.scope.toUpperCase()}</span>
          <strong>${esc(m.title)}</strong><span>${esc(m.content)}</span></span></label>`;
    }).join('')}</div>
    ${all ? '<p>Replay uses the selected traces with rejected trace pruning enabled.</p>' : ''}
    </div><div class="dialog-actions">${btn('close','Cancel')}${btn('approve',all ? 'Apply & replay all' : 'Apply review', 'shield','primary','id="confirm-review"')}</div>`, 'review-dialog');
}

export function inspect(model, key, value) {
  const { state } = model;
  const ctx = context(model);
  const { pair, cold, warm } = ctx;
  const scenario = INCIDENT_SCENARIOS[warm?.incidentId || pair.cold];
  switch (key) {
    case 'lock-guide':
      return dialog('PostgreSQL & YSQL lock guidance', `<div class="dialog-body">
        <p>PostgreSQL reference modes in this input</p>
        <p class="mono cyan">${model.analysis?.lockLevels.join(' · ') || 'Undetermined'}</p>
        <article><strong>SHARE</strong><p>A plain PostgreSQL index build allows reads and blocks ordinary table writes.</p></article>
        <article><strong>SHARE UPDATE EXCLUSIVE</strong><p>CREATE INDEX CONCURRENTLY permits ordinary reads and writes. Run it outside a transaction block and check for invalid indexes after a failure.</p></article>
        <article><strong>ACCESS EXCLUSIVE</strong><p>Adding a column can block reads and writes, even when a constant default avoids a table rewrite.</p></article>
        <p>YSQL online index behavior depends on the release, table type and transaction context. Verify the target cluster's support before using a proposal. No locks were observed on a running database.</p>
      </div>`);
    case 'expand':
      return dialog('Causal decision trace', `<div class="canvas">${graph(ctx, 'expanded-')}</div><div class="trace-detail">${traceDetail(ctx)}</div>`, 'large');
    case 'scenario':
      return codeDialog(`${scenario.id} · ${scenario.serviceName}`, scenario.alert + '\n\n' + scenario.sql + '\n\n' + scenario.explain);
    case 'patch': {
      const patch = state.artifacts.find(a => a.artifactId === (warm || cold).patchArtifactId);
      return codeDialog(`${patch.name} · Static proposal`, patch.content);
    }
    case 'agent': {
      const index = Number(value);
      const run = warm || cold;
      const steps = run?.steps.filter(s => s.agent === AGENTS[index]) || [];
      const body = index === 2 && run ? run.usage.map((u,i) =>
        `<article><strong>${i+1}. ${esc(run.steps[i].action)}</strong><p>${fmt(u.inputTokens)} in + ${fmt(u.outputTokens)} out = ${fmt(u.totalTokens)} tokens</p></article>`).join('')
        : steps.map(s => `<article><strong class="${s.status === 'rejected' ? 'red' : 'green'}">${esc(s.action)}</strong>
          <p>${esc(s.detail)}</p><span class="mono">${fmt(s.inputTokens + s.outputTokens)} tokens</span></article>`).join('');
      return dialog(AGENTS[index], `<div class="dialog-body">${run ?
        `<p>${run.incidentId} · Conversation ${shortId(run.conversationIds[index])}</p>${body}` :
        `<p>${['Review the alert and test hypotheses against the supplied plan.', 'Check the evidence artifact and proposed SQL before handoff.',
          'Record input and output token costs for each executed step.'][index]}</p>`}</div>`);
    }
    case 'memory': {
      const m = state.memories.find(item => item.memoryId === value);
      if (!m) return;
      return dialog(m.title, `<div class="dialog-body"><p class="mono">${m.incidentId} · ${esc(m.agentId)} · ${m.scope}</p>
        <p>${esc(m.content)}</p><code>${esc(m.memoryId)}</code>
        ${m.promotedBy ? `<p>Reviewer · ${esc(m.promotedBy)}</p>` : ''}</div>`);
    }
    case 'artifacts':
      return dialog('Incident artifacts', `<div class="dialog-body artifacts">${state.artifacts.map((a,i) =>
        `<button data-artifact="${i}">${icon('file',16)}${esc(a.name)} <span class="mono">${fmt(a.sizeBytes)} B</span></button>`
      ).join('') || '<p>Run a cold incident to store a diagnosis and proposed patch.</p>'}</div>`);
    case 'artifact': {
      const a = state.artifacts[Number(value)];
      return codeDialog(a.name, a.mimeType === 'application/json' ? JSON.stringify(JSON.parse(a.content),null,2) : a.content,
        a.mimeType === 'application/json');
    }
    case 'datapack':
      return codeDialog('Datapack & review history', JSON.stringify({ id: state.datapackId, datapack: state.datapack,
        counts: state.counts, referenceGuides: state.knowledgeBase, reviews: state.reviews },null,2),true);
    case 'coverage':
      return dialog('MCP tool coverage', `<div class="dialog-body"><p>Calls recorded in this session</p>
        ${OFFICIAL_MEKO_TOOLS.map(name => {
          const calls = state.toolLog.filter(f => f.tool === name);
          return `<div class="coverage-row">${icon(calls.length ? 'good' : 'info',15)} <code>${name}</code>
            <b>${calls.length}</b></div>`;
        }).join('')}</div>`);
    case 'method':
      return dialog('How the benchmark works', `<div class="dialog-body">
        <p>Each incident is a deterministic protocol trace. Each executed step has fixed input and output token counts. The postmortem agent records their sum. No model or database is timed.</p>
        <p>A reviewed fix skips diagnosis and design. Each reviewed rejection skips just its matching hypothesis when pruning is on. An empty recall repeats the cold path.</p>
        <p>Aggregate savings divide total saved tokens by total cold tokens across completed pairs. Inspect each recorded input and output in the Usage filter.</p>
        <p class="mono">Usage destination · ${esc(state.usageMode)}</p>
        ${Object.values(PAIRS).map(pair => `<article><strong>${pair.id} · ${pair.name}</strong>${[...Object.entries(pair.costs), ...pair.dead.map(d => [d.title,d.cost])].map(([name,[input,output]]) =>
          `<div class="coverage-row">${esc(name)} <b>${fmt(input)} + ${fmt(output)}</b></div>`).join('')}</article>`).join('')}
      </div>`);
  }
}
