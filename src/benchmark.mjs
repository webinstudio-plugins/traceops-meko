import { makePacket } from './integrity.mjs';
import { AGENTS, BENCHMARK_LABEL, PAIRS } from './scenarios.mjs';

export const pct = (before, after) => before ? Number((100 * (before - after) / before).toFixed(1)) : 0;

export function compare(cold, warm) {
  const ready = Boolean(cold && warm);
  return {
    ready, coldStartTokens: cold?.totalTokens ?? null, warmRecallTokens: warm?.totalTokens ?? null,
    tokensSaved: ready ? cold.totalTokens - warm.totalTokens : null,
    tokenSavingsPct: ready ? pct(cold.totalTokens, warm.totalTokens) : null,
    stepsBefore: cold?.stepsCount ?? null, stepsAfter: warm?.stepsCount ?? null,
    stepsSaved: ready ? cold.stepsCount - warm.stepsCount : null,
    deadEndsBefore: cold?.deadEndsCount ?? null, deadEndsAfter: warm?.deadEndsCount ?? null,
    deadEndsAvoided: ready ? cold.deadEndsCount - warm.deadEndsCount : null
  };
}

export function aggregate(benchmarks) {
  const completed = Object.values(benchmarks).filter(b => b.ready);
  const sum = key => completed.reduce((n,b) => n + b[key], 0);
  const before = sum('coldStartTokens'), after = sum('warmRecallTokens');
  return {
    completed: completed.length, coldStartTokens: before, warmRecallTokens: after, tokensSaved: before - after,
    tokenSavingsPct: before ? pct(before, after) : null, stepsBefore: sum('stepsBefore'), stepsAfter: sum('stepsAfter'),
    deadEndsBefore: sum('deadEndsBefore'), deadEndsAfter: sum('deadEndsAfter')
  };
}

// Handoff is a whitelist. No raw responses, private observations, credentials,
// user-pasted SQL, wall-clock timestamps or transient latencies leave the session.
function runEvidence(run) {
  return {
    incidentId: run.incidentId, service: run.serviceName, mode: run.mode, stepsCount: run.stepsCount,
    deadEndsCount: run.deadEndsCount, totalTokens: run.totalTokens, analysisChecksum: run.analysis.checksum,
    patchChecksum: run.patchArtifactId, recalledMemoryIds: run.recalledMemoryIds, pruneRejected: run.pruneRejected,
    usage: run.usage.map(({ inputTokens, outputTokens, totalTokens, source, agentId }) =>
      ({ inputTokens, outputTokens, totalTokens, source, agentId }))
  };
}

export function handoff(state) {
  const pairs = [];
  for (const pair of Object.values(PAIRS)) {
    const cold = state.incidentRuns[pair.cold], warm = state.incidentRuns[pair.warm];
    if (!cold && !warm) continue;
    const shared = state.memories.filter(m => m.pair === pair.id && m.scope === 'shared');
    pairs.push({
      id: pair.id, title: pair.title, cold: cold ? runEvidence(cold) : null, warm: warm ? runEvidence(warm) : null,
      benchmark: state.benchmarks[pair.id],
      approvedTraces: shared.map(m => ({ id: m.memoryId, type: m.traceType, title: m.title, text: m.content, reviewer: m.promotedBy }))
    });
  }
  return makePacket({ format: 'traceops/handoff-v2', benchmarkType: BENCHMARK_LABEL, runtime: state.modeLabel,
    agents: AGENTS, datapackId: state.datapackId, pairs, aggregate: state.aggregate });
}
