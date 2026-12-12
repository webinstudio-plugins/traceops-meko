import { PAIRS, handoff, canonicalJson, verifyPacket } from './lib/engine.mjs';
import { $, $$, btn, icon } from './ui.js';
import { context, traceDetail, feed, war } from './war.js';
import { memory, wire, wirePayload } from './memory.js';
import { initSql, preset, analyze } from './sql.js';
import { audit, benchmark, postmortem } from './benchmark.js';
import { codeDialog, dialog, inspect, reviewDialog } from './dialogs.js';
import * as runtime from './runtime.js';

const model = { view: 'war', pair: 'A', state: null, selected: 'alert', prune: true, busy: false,
  progress: null, filter: 'All', frame: null, response: false, metric: 'Tokens', tampered: null, verified: false };
const views = ['war','memory','sql','benchmark'];
const current = () => views.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'war';
const close = () => $('#dialog').close();
$('#dialog').addEventListener('close', () => {
  if (!$('#dialog').open) $('#dialog').replaceChildren();
});
function toast(message) {
  $('#toast').textContent = message;
  const button = document.activeElement;
  if (button?.dataset.action?.startsWith('copy')) {
    const original = button.innerHTML;
    button.innerHTML = icon('check',16) + (button.classList.contains('icon-btn') ? '' : 'Copied');
    button.disabled = true;
    setTimeout(() => { button.innerHTML = original; button.disabled = false; }, 1500);
  }
}
function error(e) {
  $('#error').hidden = false;
  $('#error').textContent = e.message || 'Operation could not be completed.';
}

function render() {
  if (!model.state) return;
  $('#runtime-badge').textContent = model.state.modeLabel;
  $('.runtime').classList.toggle('live',model.state.mode === 'remote');
  $('#btn-reset').disabled = model.busy;
  for (const link of $$('nav a')) {
    const on = link.dataset.view === model.view;
    if (on) link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
    $('#' + link.dataset.view).hidden = !on;
  }
  if (model.view === 'war') $('#war').innerHTML = war(model);
  if (model.view === 'memory') $('#memory').innerHTML = memory(model);
  if (model.view === 'benchmark') $('#benchmark').innerHTML = benchmark(model);
  if (model.view === 'sql' && !$('#sql-input')) initSql(model);
  $('#print-report').innerHTML = postmortem(model.state);
  if (model.busy) {
    for (const b of $$('[data-memory], [data-action="run-all"]')) b.disabled = true;
  }
}

function refreshWire(keep = false) {
  const top = keep ? $('#mcp-log-list').scrollTop : 0;
  $('#inspector').innerHTML = wire(model);
  $('#mcp-log-list').scrollTop = top;
}

async function task(work) {
  if (model.busy) return;
  $('#error').hidden = true;
  model.busy = true;
  model.tampered = null;
  model.verified = false;
  render();
  try {
    await work();
  } catch (err) {
    error(err);
    // A failed live batch may have completed a prefix of the reviewed writes.
    try { model.state = await runtime.state(); } catch { /* Keep the previous view. */ }
  } finally {
    model.busy = false;
    model.progress = null;
    render();
  }
}

async function execute(id, animate = true) {
  model.state = await runtime.run(id, model.prune, async event => {
    if (event.type === 'frame') {
      model.state.toolLog.push(event.frame);
      if (model.view === 'war') $('.feed').innerHTML = feed(model.state.toolLog);
      if (model.view === 'memory') refreshWire(true);
      return;
    }
    model.progress = event;
    if (model.view === 'war') render();
    if (animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      // UI pacing between agent stages is outside all RPC measurements.
      await new Promise(resolve => setTimeout(resolve, 360));
    }
  });
  model.progress = null;
  const run = model.state.incidentRuns[id];
  model.selected = run.mode === 'cold-start' ? 'fix' : run.sharedRecallHit ? 'hub' : 'warm';
}

async function reviewAll() {
  await task(async () => {
    for (const p of Object.values(PAIRS)) {
      if (!model.state.incidentRuns[p.cold]) await execute(p.cold, false);
    }
    reviewDialog(model, true);
  });
}

async function applyReview() {
  const { ids, all } = model.review;
  const selected = new Set($$('.review-item input:checked').map(input => input.value));
  const targets = model.state.memories.filter(m => ids.includes(m.memoryId));
  const add = targets.filter(m => selected.has(m.memoryId) && m.scope === 'private').map(m => m.memoryId);
  const remove = targets.filter(m => !selected.has(m.memoryId) && m.scope === 'shared');
  close();
  await task(async () => {
    for (const m of remove) model.state = await runtime.review([m.memoryId], true);
    if (add.length) model.state = await runtime.review(add);
    model.selected = 'hub';
    if (all) {
      model.prune = true;
      for (const p of Object.values(PAIRS)) await execute(p.warm, false);
      toast('All three incident pairs replayed');
    } else {
      toast(`Review applied · ${selected.size} selected for recall`);
    }
  });
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.className = 'clipboard';
    ($('#dialog').open ? $('#dialog') : document.body).append(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    if (!copied) throw Error('Clipboard access denied. Select and copy the text manually.');
  }
  toast('Copied to clipboard');
}

function download() {
  const packet = handoff(model.state);
  if (model.tampered || !verifyPacket(packet)) throw Error('Restore and verify the original packet first');
  const link = document.createElement('a');
  link.download = 'traceops-handoff.json';
  link.href = URL.createObjectURL(new Blob([canonicalJson(packet)], { type: 'application/json' }));
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 2000);
}
function selectNode(key) {
  model.selected = key;
  for (const node of $$('[data-node]')) node.setAttribute('aria-pressed', String(node.dataset.node === key));
  for (const detail of $$('.trace-detail')) detail.innerHTML = traceDetail(context(model));
}

const actions = {
  close,
  cold: () => task(() => execute(PAIRS[model.pair].cold)),
  warm: () => task(() => execute(PAIRS[model.pair].warm)),
  review: () => reviewDialog(model),
  approve: applyReview,
  'run-all': reviewAll,
  promote: el => model.state.mode === 'remote' ? reviewDialog(model,false,el.dataset.memory)
    : task(async () => { model.state = await runtime.review([el.dataset.memory]); }),
  revoke: el => task(async () => { model.state = await runtime.review([el.dataset.memory],true); }),
  reset: () => dialog('Reset session?', `<div class="dialog-body"><p>Clear the current replay, traces and wire log from TraceOps. Remote Meko data is unchanged.</p></div>
    <div class="dialog-actions">${btn('close','Cancel')}${btn('confirm-reset','Reset session','reset','primary')}</div>`),
  'confirm-reset': () => {
    close();
    return task(async () => {
      model.state = await runtime.reset();
      Object.assign(model,{ pair:'A',selected:'alert',prune:true,frame:null,response:false,filter:'All',metric:'Tokens' });
      toast('Session reset');
    });
  },
  analyze: () => {
    analyze(model);
    $('#sql-analysis-output').scrollIntoView({ block: 'nearest' });
    if (model.analysis) toast(`${model.analysis.findingsCount} findings · Static review complete`);
  },
  'copy-patch': () => { if (model.analysis) return copy(model.analysis.safeSqlPatch); },
  'analysis-digest': () => {
    analyze(model);
    if (model.analysis) codeDialog('SHA-256 integrity checksum', JSON.stringify(model.analysis,null,2),true);
  },
  'copy-frame': () => copy(wirePayload(model)),
  'copy-dialog': () => copy($('#dialog-code').textContent),
  packet: () => codeDialog('Canonical incident handoff', JSON.stringify(model.tampered || handoff(model.state),null,2),true),
  verify: async () => {
    const packet = model.tampered || handoff(model.state);
    const bytes = new TextEncoder().encode(canonicalJson(packet.payload));
    const native = await crypto.subtle.digest('SHA-256',bytes);
    const hex = Array.from(new Uint8Array(native), n => n.toString(16).padStart(2,'0')).join('');
    model.verified = hex === packet.checksum && verifyPacket(packet);
    $('#audit').innerHTML = audit(model);
    toast(model.verified ? 'SHA-256 checksum matches' : 'Checksum mismatch detected');
  },
  tamper: () => {
    if (model.tampered) model.tampered = null;
    else {
      model.tampered = handoff(model.state);
      model.tampered.payload.aggregate.warmRecallTokens += 1;
    }
    model.verified = false;
    $('#audit').innerHTML = audit(model);
  },
  export: download,
  print: () => window.print()
};

async function handleClick(event) {
  const el = event.target.closest('button,[data-node]');
  if (!el || el.disabled || !model.state) return;
  const d = el.dataset;
  if (d.node) return selectNode(d.node);
  if (d.agent) return inspect(model,'agent',d.agent);
  if (d.inspect) return inspect(model,'memory',d.inspect);
  if (d.artifact) return inspect(model,'artifact',d.artifact);
  if (d.frame) {
    model.frame = Number(d.frame);
    model.response = false;
    if (model.view !== 'memory') {
      model.filter = 'All';
      location.hash = 'memory';
    } else {
      refreshWire(true);
      if (innerWidth <= 900) $('#wire-drawer').scrollIntoView({ block: 'nearest' });
    }
  } else if (d.payload) {
    model.response = d.payload === 'response';
    refreshWire(true);
  } else if (d.filter) {
    model.filter = d.filter; model.frame = null; model.response = false;
    refreshWire();
  } else if (d.preset) preset(model, Number(d.preset));
  else if (d.clear) {
    const input = $('#' + d.clear + '-input');
    input.value = '';
    input.dispatchEvent(new Event('input'));
    input.focus();
  } else if (d.metric) {
    model.metric = d.metric;
    render();
  } else if (d.action && Object.hasOwn(actions,d.action)) await actions[d.action](el);
  else if (d.action) inspect(model,d.action);
}

document.addEventListener('click', event => handleClick(event).catch(error));
document.addEventListener('keydown', event => {
  if (event.target.matches('[data-node]') && ['Enter',' '].includes(event.key)) {
    event.preventDefault();
    selectNode(event.target.dataset.node);
  }
});
document.addEventListener('change', event => {
  if (event.target.id === 'pair-select') {
    model.pair = event.target.value;
    const { warm, cold } = context(model);
    model.prune = warm?.pruneRejected ?? true;
    model.selected = warm ? 'hub' : cold ? 'fix' : 'alert';
    render();
  } else if (event.target.id === 'prune') {
    model.prune = event.target.checked;
    if (context(model).warm) task(() => execute(PAIRS[model.pair].warm));
  }
});
window.addEventListener('hashchange', () => {
  close();
  model.view = current();
  render();
  window.scrollTo(0,0);
});
matchMedia('(max-width: 640px)').addEventListener('change', () => {
  if ($('#dialog').open && $('#dialog').classList.contains('large')) inspect(model,'expand');
  render();
});
for (const el of $$('[data-icon]')) el.outerHTML = icon(el.dataset.icon,18);
try {
  model.view = current();
  model.state = await runtime.state();
  render();
} catch (e) { error(e); }
