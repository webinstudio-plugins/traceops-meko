import { TraceOpsOrchestrator, INCIDENT_SCENARIOS } from './lib/engine.mjs';

const localEngine = new TraceOpsOrchestrator();
let useServerApi = false;
let currentState = null;
let activeTab = 'memories';
let selectedLogSeq = null;

const el = {
  runtimeBadge: document.getElementById('runtime-badge'),
  btnCold: document.getElementById('btn-run-cold'),
  btnPromoteTop: document.getElementById('btn-promote-top'),
  btnWarm: document.getElementById('btn-run-warm'),
  btnReset: document.getElementById('btn-reset'),
  toolCountPill: document.getElementById('tool-count-pill'),
  agentTimeline: document.getElementById('agent-timeline'),
  mcpLogList: document.getElementById('mcp-log-list'),
  mcpInspector: document.getElementById('mcp-inspector'),
  traceSvg: document.getElementById('trace-svg'),
  traceCards: document.getElementById('trace-cards'),
  datapackIdPill: document.getElementById('datapack-id-pill'),
  datapackStats: document.getElementById('datapack-stats'),
  datapackTabBody: document.getElementById('datapack-tab-body'),
  savingsPill: document.getElementById('savings-pill'),
  kpiTokens: document.getElementById('kpi-tokens'),
  kpiTokensSub: document.getElementById('kpi-tokens-sub'),
  kpiSteps: document.getElementById('kpi-steps'),
  kpiStepsSub: document.getElementById('kpi-steps-sub'),
  kpiDeadends: document.getElementById('kpi-deadends'),
  kpiDeadendsSub: document.getElementById('kpi-deadends-sub'),
  tokenBars: document.getElementById('token-bars'),
  sqlInput: document.getElementById('sql-input'),
  explainInput: document.getElementById('explain-input'),
  btnPresetHazard: document.getElementById('btn-preset-hazard'),
  btnPresetSafe: document.getElementById('btn-preset-safe'),
  btnAnalyzeSql: document.getElementById('btn-analyze-sql'),
  sqlAnalysisOutput: document.getElementById('sql-analysis-output')
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function apiPost(endpoint, payload = {}) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function initRuntime() {
  el.sqlInput.value = INCIDENT_SCENARIOS['INC-201'].sql;
  el.explainInput.value = INCIDENT_SCENARIOS['INC-201'].explain;

  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (res.ok) {
      const health = await res.json();
      useServerApi = true;
      el.runtimeBadge.textContent = `Server API (${health.mode === 'remote' ? 'Meko Cloud MCP' : 'Meko Protocol Mirror'})`;
      el.runtimeBadge.className = 'pill pill-green';
      const stateRes = await fetch('/api/state', { cache: 'no-store' });
      currentState = await stateRes.json();
      render();
      return;
    }
  } catch {
    // Fallback cleanly to standalone browser mode for GitHub Pages
  }

  useServerApi = false;
  await localEngine.ensureInitialized();
  currentState = localEngine.getState();
  el.runtimeBadge.textContent = 'GitHub Pages Standalone (Meko Mirror)';
  el.runtimeBadge.className = 'pill pill-blue';
  render();
}

async function runIncidentAction(incidentId) {
  if (useServerApi) {
    const data = await apiPost('/api/run-incident', { incidentId });
    currentState = data.state;
  } else {
    await localEngine.runIncident(incidentId);
    currentState = localEngine.getState();
  }
  render();
}

async function promoteMemoryAction(memoryId) {
  if (!memoryId) return;
  if (useServerApi) {
    const data = await apiPost('/api/promote', { memoryId, approvedBy: 'judge-operator@traceops' });
    currentState = data.state;
  } else {
    await localEngine.promoteMemory(memoryId, { approvedBy: 'judge-operator@traceops' });
    currentState = localEngine.getState();
  }
  render();
}

async function resetAction() {
  if (useServerApi) {
    const data = await apiPost('/api/reset');
    currentState = data.state;
  } else {
    currentState = await localEngine.reset();
  }
  selectedLogSeq = null;
  el.sqlAnalysisOutput.innerHTML = '';
  render();
}

async function analyzeSqlAction() {
  const payload = {
    sql: el.sqlInput.value,
    explain: el.explainInput.value,
    title: 'interactive-warroom-check'
  };
  let result;
  if (useServerApi) {
    result = await apiPost('/api/analyze-sql', payload);
    currentState = result.state;
  } else {
    result = await localEngine.analyzeCustomSql(payload);
    currentState = localEngine.getState();
  }
  renderSqlAnalysis(result);
  render();
}

function render() {
  if (!currentState) return;
  const candidate = currentState.memories.find((m) => m.candidateForPromotion && m.scope === 'private');
  el.btnPromoteTop.disabled = !candidate;
  if (candidate) {
    el.btnPromoteTop.textContent = `2. Promote Rule (${candidate.memoryId})`;
  } else {
    const hasShared = currentState.memories.some((m) => m.scope === 'shared');
    el.btnPromoteTop.textContent = hasShared ? '2. Shared Rule Active' : '2. Promote Rule (memory_promote)';
  }

  renderTimelineAndMcp();
  renderDecisionGraph();
  renderDatapackInspector();
  renderBenchmark();
}

function renderTimelineAndMcp() {
  const runs = Object.values(currentState.incidentRuns || {});
  const allSteps = [];
  for (const r of runs) {
    for (const s of r.steps) {
      allSteps.push({ incidentId: r.incidentId, ...s });
    }
  }

  if (allSteps.length === 0) {
    el.agentTimeline.innerHTML = `<div class="empty-state">Click <strong>1. Cold Start (INC-201)</strong> to run the 3-agent Meko incident loop.</div>`;
  } else {
    el.agentTimeline.innerHTML = allSteps
      .map(
        (s) => `
      <div class="timeline-item status-${escapeHtml(s.status)}">
        <div class="timeline-top">
          <span>[${escapeHtml(s.incidentId)}] Step ${s.step} · ${escapeHtml(s.agent)}</span>
          <span class="pill ${s.status === 'rejected' ? 'pill-red' : s.status === 'promoted' ? 'pill-blue' : 'pill-green'}">${escapeHtml(s.status.toUpperCase())}</span>
        </div>
        <div class="timeline-detail"><strong>${escapeHtml(s.action)}:</strong> ${escapeHtml(s.detail)}</div>
      </div>`
      )
      .join('');
  }

  const log = currentState.toolLog || [];
  el.toolCountPill.textContent = `${log.length} MCP calls`;
  if (log.length === 0) {
    el.mcpLogList.innerHTML = `<div class="empty-state">No Meko tool calls yet.</div>`;
  } else {
    el.mcpLogList.innerHTML = [...log]
      .reverse()
      .map(
        (entry) => `
      <button class="mcp-row ${selectedLogSeq === entry.seq ? 'active' : ''}" data-seq="${entry.seq}" type="button">
        <span>#${entry.seq} <strong>${escapeHtml(entry.tool)}</strong> (${escapeHtml(entry.mode)})</span>
        <span>${entry.latencyMs}ms</span>
      </button>`
      )
      .join('');

    el.mcpLogList.querySelectorAll('.mcp-row').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedLogSeq = Number(btn.dataset.seq);
        const item = log.find((x) => x.seq === selectedLogSeq);
        if (item) {
          el.mcpInspector.textContent = JSON.stringify({ requestPayload: item.requestPayload, result: item.result }, null, 2);
        }
        renderTimelineAndMcp();
      });
    });

    if (!selectedLogSeq && log.length > 0) {
      const latest = log[log.length - 1];
      el.mcpInspector.textContent = JSON.stringify({ requestPayload: latest.requestPayload, result: latest.result }, null, 2);
    }
  }
}

function renderDecisionGraph() {
  const traces = currentState.decisionTraces || [];
  const hasCold = Boolean(currentState.incidentRuns?.['INC-201']);
  const hasShared = currentState.memories.some((m) => m.scope === 'shared');
  const hasWarm = Boolean(currentState.incidentRuns?.['INC-202']);

  const nodeColor = (active, fill, stroke) => (active ? `fill="${fill}" stroke="${stroke}"` : 'fill="#f1f5f9" stroke="#cbd5e1"');

  el.traceSvg.innerHTML = `
    <defs>
      <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b" />
      </marker>
    </defs>
    <line x1="120" y1="60" x2="180" y2="35" stroke="#dc2626" stroke-width="2" stroke-dasharray="4 3" marker-end="url(#arrow)" />
    <line x1="120" y1="60" x2="180" y2="95" stroke="#dc2626" stroke-width="2" stroke-dasharray="4 3" marker-end="url(#arrow)" />
    <line x1="120" y1="60" x2="180" y2="165" stroke="#16a34a" stroke-width="2.2" marker-end="url(#arrow)" />
    <line x1="345" y1="165" x2="405" y2="110" stroke="#2563eb" stroke-width="2.2" marker-end="url(#arrow)" />
    <line x1="540" y1="110" x2="540" y2="145" stroke="#16a34a" stroke-width="2.2" marker-end="url(#arrow)" />

    <rect x="10" y="38" width="110" height="44" rx="7" ${nodeColor(hasCold, '#ffedd5', '#ea580c')} stroke-width="1.8" />
    <text x="65" y="57" text-anchor="middle" font-size="11" font-weight="700" fill="#0f172a">INC-201 Alert</text>
    <text x="65" y="72" text-anchor="middle" font-size="9.5" fill="#475569">P99 4,820ms</text>

    <rect x="185" y="14" width="160" height="40" rx="6" ${nodeColor(hasCold, '#fee2e2', '#dc2626')} stroke-width="1.6" />
    <text x="265" y="32" text-anchor="middle" font-size="10.5" font-weight="700" fill="#991b1b">REJECTED: Pool Size</text>
    <text x="265" y="45" text-anchor="middle" font-size="9" fill="#b91c1c">Dead End #1 (Never Repeat)</text>

    <rect x="185" y="74" width="160" height="40" rx="6" ${nodeColor(hasCold, '#fee2e2', '#dc2626')} stroke-width="1.6" />
    <text x="265" y="92" text-anchor="middle" font-size="10.5" font-weight="700" fill="#991b1b">REJECTED: Raft Lease</text>
    <text x="265" y="105" text-anchor="middle" font-size="9" fill="#b91c1c">Dead End #2 (Never Repeat)</text>

    <rect x="185" y="140" width="160" height="50" rx="6" ${nodeColor(hasCold, '#dcfce7', '#16a34a')} stroke-width="1.8" />
    <text x="265" y="160" text-anchor="middle" font-size="10.5" font-weight="700" fill="#166534">VERIFIED ROOT CAUSE</text>
    <text x="265" y="175" text-anchor="middle" font-size="9" fill="#15803d">BIGSERIAL + Blocking DDL</text>

    <rect x="410" y="65" width="215" height="46" rx="7" ${nodeColor(hasShared, '#dbeafe', '#2563eb')} stroke-width="1.8" />
    <text x="517" y="84" text-anchor="middle" font-size="10.5" font-weight="700" fill="#1e40af">memory_promote (SHARED)</text>
    <text x="517" y="99" text-anchor="middle" font-size="9" fill="#1d4ed8">Cross-Agent Guardrail Active</text>

    <rect x="410" y="150" width="215" height="54" rx="7" ${nodeColor(hasWarm, '#dcfce7', '#16a34a')} stroke-width="2" />
    <text x="517" y="171" text-anchor="middle" font-size="10.5" font-weight="700" fill="#166534">INC-202 Warm Recall</text>
    <text x="517" y="187" text-anchor="middle" font-size="9.5" fill="#15803d">2 Steps · 0 Dead Ends · -71.5% Tokens</text>
  `;

  if (traces.length === 0) {
    el.traceCards.innerHTML = `<div class="empty-state" style="grid-column: 1 / -1;">Decision traces will populate as agents evaluate hypotheses.</div>`;
  } else {
    el.traceCards.innerHTML = traces
      .map(
        (t) => `
      <div class="trace-card ${escapeHtml(t.status)}">
        <div class="trace-card-title">${escapeHtml(t.status.toUpperCase())} · ${escapeHtml(t.title)}</div>
        <div class="trace-card-body">${escapeHtml(t.rationale)}</div>
      </div>`
      )
      .join('');
  }
}

function renderDatapackInspector() {
  el.datapackIdPill.textContent = currentState.datapackId;
  const c = currentState.counts || {};
  el.datapackStats.innerHTML = `
    <div class="stat-chip"><strong>${c.privateMemories ?? 0}</strong><span>Private Mem</span></div>
    <div class="stat-chip"><strong>${c.sharedMemories ?? 0}</strong><span>Shared Mem</span></div>
    <div class="stat-chip"><strong>${c.decisionTraces ?? 0}</strong><span>Traces</span></div>
    <div class="stat-chip"><strong>${c.artifacts ?? 0}</strong><span>Artifacts</span></div>
    <div class="stat-chip"><strong>${c.knowledgeBaseDocs ?? 0}</strong><span>KB Docs</span></div>
  `;

  if (activeTab === 'memories') {
    const mems = currentState.memories || [];
    if (mems.length === 0) {
      el.datapackTabBody.innerHTML = `<div class="empty-state">No memories recorded yet in Datapack.</div>`;
      return;
    }
    el.datapackTabBody.innerHTML = [...mems]
      .reverse()
      .map((m) => {
        const isShared = m.scope === 'shared';
        const canPromote = !isShared && m.candidateForPromotion;
        return `
        <div class="memory-card">
          <div class="memory-card-top">
            <div>
              <span class="pill ${isShared ? 'pill-blue' : 'pill-amber'}">${escapeHtml(m.scope.toUpperCase())}</span>
              <strong>${escapeHtml(m.title)}</strong>
            </div>
            ${canPromote ? `<button class="btn btn-amber promote-inline-btn" data-mem="${escapeHtml(m.memoryId)}" type="button">Promote Memory (memory_promote)</button>` : ''}
          </div>
          <div>${escapeHtml(m.content)}</div>
          <div class="tag-row">
            <span class="tag">${escapeHtml(m.memoryId)}</span>
            <span class="tag">agent:${escapeHtml(m.agentId)}</span>
            ${(m.tags || []).map((t) => `<span class="tag">#${escapeHtml(t)}</span>`).join('')}
          </div>
        </div>`;
      })
      .join('');

    el.datapackTabBody.querySelectorAll('.promote-inline-btn').forEach((btn) => {
      btn.addEventListener('click', () => promoteMemoryAction(btn.dataset.mem));
    });
  } else if (activeTab === 'kb') {
    el.datapackTabBody.innerHTML = (currentState.knowledgeBase || [])
      .map(
        (doc) => `
      <div class="memory-card">
        <div class="memory-card-top"><strong>${escapeHtml(doc.id)} · ${escapeHtml(doc.title)}</strong></div>
        <div>${escapeHtml(doc.content)}</div>
        <div class="tag-row">${(doc.tags || []).map((t) => `<span class="tag">#${escapeHtml(t)}</span>`).join('')}</div>
      </div>`
      )
      .join('');
  } else {
    const arts = currentState.artifacts || [];
    if (arts.length === 0) {
      el.datapackTabBody.innerHTML = `<div class="empty-state">No artifacts stored yet.</div>`;
      return;
    }
    el.datapackTabBody.innerHTML = [...arts]
      .reverse()
      .map(
        (a) => `
      <div class="memory-card">
        <div class="memory-card-top">
          <strong>${escapeHtml(a.name)}</strong>
          <span class="tag">${escapeHtml(a.artifactId)}</span>
        </div>
        <pre class="code-box compact-code">${escapeHtml(a.content)}</pre>
      </div>`
      )
      .join('');
  }
}

function renderBenchmark() {
  const b = currentState.benchmark || {};
  if (!b.coldStartTokens && !b.warmRecallTokens) {
    el.savingsPill.textContent = 'Run INC-201 & INC-202';
    el.kpiTokens.textContent = '—';
    el.kpiTokensSub.textContent = 'Waiting for benchmark';
    el.kpiSteps.textContent = '—';
    el.kpiDeadends.textContent = '—';
    el.tokenBars.innerHTML = '';
    return;
  }

  const coldTok = b.coldStartTokens || 9420;
  const warmTok = b.warmRecallTokens;
  el.kpiTokens.textContent = warmTok ? `${coldTok.toLocaleString('en-US')} → ${warmTok.toLocaleString('en-US')}` : `${coldTok.toLocaleString('en-US')} (Cold)`;
  el.kpiTokensSub.textContent = b.ready ? `${b.tokenSavingsPct}% token reduction` : 'Run Step 2 & 3 for comparison';
  el.kpiSteps.textContent = b.ready ? `${b.stepsBefore} → ${b.stepsAfter}` : `${b.stepsBefore || 6} steps`;
  el.kpiDeadends.textContent = b.ready ? `${b.deadEndsBefore} → ${b.deadEndsAfter}` : `${b.deadEndsBefore ?? 2} dead ends`;
  el.savingsPill.textContent = b.ready ? `-${b.tokenSavingsPct}% Tokens · 0 Dead Ends` : 'Cold Start Captured';

  const warmPct = warmTok ? Math.max(8, Math.round((warmTok / coldTok) * 100)) : 0;
  el.tokenBars.innerHTML = `
    <div class="bar-row">
      <span>INC-201 Cold Start</span>
      <div class="bar-track"><div class="bar-fill-cold" style="width: 100%"></div></div>
      <strong>${coldTok.toLocaleString('en-US')} tok</strong>
    </div>
    ${warmTok ? `
    <div class="bar-row">
      <span>INC-202 Warm Recall</span>
      <div class="bar-track"><div class="bar-fill-warm" style="width: ${warmPct}%"></div></div>
      <strong>${warmTok.toLocaleString('en-US')} tok</strong>
    </div>` : ''}
  `;
}

function renderSqlAnalysis(result) {
  const { analysis, recalledContext, patchArtifactId } = result;
  const findingsHtml = analysis.findings.length === 0
    ? `<div class="pill pill-green">0 hazards detected — safe to deploy</div>`
    : analysis.findings
        .map(
          (f) => `
        <div class="trace-card rejected" style="margin-bottom:6px">
          <div class="trace-card-title">[${escapeHtml(f.severity.toUpperCase())}] ${escapeHtml(f.id)} — ${escapeHtml(f.title)}</div>
          <div class="trace-card-body">${escapeHtml(f.evidence)} <strong>Fix:</strong> ${escapeHtml(f.recommendation)}</div>
        </div>`
        )
        .join('');

  el.sqlAnalysisOutput.innerHTML = `
    <div style="margin:6px 0">
      <span class="pill ${analysis.riskScore >= 40 ? 'pill-red' : 'pill-green'}">Risk ${analysis.riskScore}/100 (${escapeHtml(analysis.severity)})</span>
      <span class="pill pill-blue">Artifact: ${escapeHtml(patchArtifactId)}</span>
      <span class="pill pill-neutral">Meko Context Hits: ${recalledContext.length}</span>
    </div>
    ${findingsHtml}
    <pre class="code-box compact-code">${escapeHtml(analysis.safeSqlPatch)}</pre>
  `;
}

el.btnCold.addEventListener('click', () => runIncidentAction('INC-201'));
el.btnPromoteTop.addEventListener('click', () => {
  const cand = currentState?.memories?.find((m) => m.candidateForPromotion && m.scope === 'private');
  if (cand) promoteMemoryAction(cand.memoryId);
});
el.btnWarm.addEventListener('click', () => runIncidentAction('INC-202'));
el.btnReset.addEventListener('click', resetAction);
el.btnAnalyzeSql.addEventListener('click', analyzeSqlAction);

el.btnPresetHazard.addEventListener('click', () => {
  el.sqlInput.value = INCIDENT_SCENARIOS['INC-202'].sql;
  el.explainInput.value = INCIDENT_SCENARIOS['INC-202'].explain;
});
el.btnPresetSafe.addEventListener('click', () => {
  el.sqlInput.value = `SET lock_timeout = '2s';\nCREATE TABLE safe_events (\n  id UUID NOT NULL DEFAULT gen_random_uuid(),\n  tenant_id TEXT NOT NULL,\n  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),\n  PRIMARY KEY ((tenant_id) HASH, id ASC)\n);\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_safe_events_created ON safe_events (created_at);`;
  el.explainInput.value = `Index Scan using idx_safe_events_created on safe_events  (cost=0.42..8.44 rows=12 width=64) (actual time=0.021..0.044 rows=12 loops=1)\nExecution Time: 0.12 ms`;
});

document.querySelectorAll('.tab').forEach((tabBtn) => {
  tabBtn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    tabBtn.classList.add('active');
    activeTab = tabBtn.dataset.tab;
    renderDatapackInspector();
  });
});

initRuntime();
