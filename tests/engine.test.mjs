import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENTS, PAIRS, INCIDENT_SCENARIOS, TraceOpsOrchestrator } from '../src/orchestrator.mjs';
import { checksum, sha256 } from '../src/integrity.mjs';

const make = () => new TraceOpsOrchestrator({ mcpUrl:'', token:'', defaultDatapackId:'isolated' });
const review = { approvedBy: 'test-reviewer' };
// Independent hand-calculated totals for each combination. Rejected hypotheses
// occupy low bits in capture order. The high bit is the reviewed fix.
const fixtures = {
  A: { cold:9420, warm:2680, unpruned:5940, savings:71.5, steps:6, costs:[1620,1640], remedy:/FOR UPDATE SKIP LOCKED/ },
  B: { cold:7760, warm:2400, unpruned:3940, savings:69.1, steps:5, costs:[1540], remedy:/VACUUM.*\n.*40001/ },
  C: { cold:7120, warm:2200, unpruned:3620, savings:69.1, steps:5, costs:[1420], remedy:/yb_read_from_followers = true/ }
};

async function runReviewed(engine,p) {
  const c = await engine.runIncident(p.cold);
  await engine.promoteMemories(c.candidateMemoryIds,review);
  return engine.runIncident(p.warm);
}
for (const pair of Object.values(PAIRS)) {
  const f = fixtures[pair.id];
  const n = f.costs.length;
  for (let mask = 0; mask < 2 ** (n+1); mask++) {
    for (const pruneRejected of [true,false]) {
      test(`${pair.warm} review mask ${mask.toString(2).padStart(n+1,'0')} · pruning ${pruneRejected}`, async () => {
        const engine = make();
        const c = await engine.runIncident(pair.cold);
        const ids = c.candidateMemoryIds.filter((_,i) => mask & (1<<i));
        if (ids.length) await engine.promoteMemories(ids, review);
        const w = await engine.runIncident(pair.warm,{pruneRejected});
        const fix = Boolean(mask & (1<<n));
        const skipped = f.costs.filter((_,i) => pruneRejected && mask & (1<<i));
        const expected = (fix ? f.unpruned : f.cold) - skipped.reduce((a,b)=>a+b,0);
        assert.equal(w.totalTokens,expected);
        assert.equal(w.stepsCount, f.steps - skipped.length - 2 * Number(fix));
        assert.equal(w.deadEndsCount, n - skipped.length);
        assert.equal(w.sharedRecallHit, fix || skipped.length > 0);
        assert.equal(w.steps.length, w.stepsCount);
        assert.equal(w.steps.filter(s=>s.status==='rejected').length, w.deadEndsCount);
        assert.equal(w.recalledMemoryIds.length, Number(fix) + skipped.length);
        assert.ok(w.recalledMemoryIds.every(id => ids.includes(id)));
        assert.equal(w.usage.reduce((sum,u) => sum+u.inputTokens+u.outputTokens,0),expected);
        assert.equal(w.usage.length, w.steps.length);
        const ledger = engine.getState().toolLog.filter(x => x.tool === 'track_token_usage' &&
          x.requestPayload.params.arguments.name.startsWith('benchmark/' + pair.warm + '/'));
        assert.equal(ledger.length,w.stepsCount);
        assert.equal(ledger.reduce((sum,l) => sum + l.tokens,0),expected);
        assert.equal(engine.getBenchmark(pair.id).tokensSaved,f.cold-expected);
      });
    }
  }
  test(`${pair.cold} cold handoff checks and isolated SQL artifacts`, async () => {
    const engine = make(), progress = [], frames = [];
    const c = await engine.runIncident(pair.cold, { onProgress:e => progress.push(e), onFrame:f => frames.push(f) });
    assert.deepEqual(progress.map(e=>e.agent), AGENTS);
    assert.equal(c.totalTokens,f.cold);
    assert.equal(c.deadEndsCount,n);
    assert.equal(c.stepsCount,f.steps);
    assert.equal(c.candidateMemoryIds.length,n+1);
    assert.equal(new Set(c.conversationIds).size,3);
    assert.equal(c.candidateMemoryIds.at(-1),c.candidateMemoryId);
    const state = engine.getState();
    assert.deepEqual(frames,state.toolLog);
    assert.ok(state.memories.every(m => m.scope==='private' && !m.promotedBy && m.candidateForPromotion));
    assert.equal(state.counts.sharedMemories,0);
    assert.equal(state.counts.privateMemories,n+1);
    assert.equal(state.reviews.length,0);
    assert.equal(state.decisionTraces.filter(t=>t.status==='rejected').length,n);
    const patch = state.artifacts.find(a=>a.artifactId===c.patchArtifactId);
    assert.match(patch.content,f.remedy);
    assert.equal(sha256(patch.content),c.patchArtifactId);
    const { checksum:hash, ...report } = c.analysis;
    assert.equal(hash,checksum(report));
    assert.ok(pair.checks.every(id=>report.findings.some(f=>f.id===id)));
  });
  test(`${pair.warm} cannot implicitly run cold or promote a private memory`, async () => {
    const engine = make();
    const w = await engine.runIncident(pair.warm);
    assert.equal(w.mode,'recall-miss');
    assert.equal(w.totalTokens,f.cold);
    assert.equal(w.deadEndsCount,n);
    assert.equal(engine.getState().memories.length,0);
    assert.equal(engine.getBenchmark(pair.id).ready,false);
    assert.ok(!engine.getState().toolLog.some(t=>t.tool==='memory_promote'));
  });
  test(`${pair.id} promotion independently reduces tokens, steps and dead ends`, async () => {
    const engine = make(), w = await runReviewed(engine,pair);
    const result = engine.getBenchmark(pair.id);
    assert.equal(w.mode,'warm-recall');
    assert.equal(result.tokenSavingsPct,f.savings);
    assert.equal(result.stepsAfter,2);
    assert.equal(result.deadEndsAfter,0);
    assert.equal(result.stepsSaved,f.steps-2);
    assert.equal(result.deadEndsAvoided,n);
    assert.equal(w.totalTokens,f.warm);
    assert.equal(w.totalTokens,engine.getState().tokenUsage.filter(t=>t.incidentId===pair.warm).reduce((n,t)=>n+t.totalTokens,0));
  });
  test(`${pair.id} revoking one rejection invalidates comparison and repeats exactly that branch`, async () => {
    const engine = make();
    await runReviewed(engine,pair);
    const first = engine.getState().memories[0];
    await engine.revokeMemory(first.memoryId,review);
    assert.equal(engine.getBenchmark(pair.id).ready,false);
    const w = await engine.runIncident(pair.warm);
    assert.equal(w.deadEndsCount,1);
    assert.equal(w.totalTokens,f.warm+f.costs[0]);
    assert.equal(w.steps.find(s=>s.status==='rejected').key,first.key);
    assert.equal(engine.getState().reviews.at(-1).localOnly,true);
    await engine.promoteMemory(first.memoryId,review);
    assert.equal((await engine.runIncident(pair.warm)).totalTokens,f.warm);
  });
  test(`${pair.id} rerunning cold retires old candidates, even after a full promotion`, async () => {
    const engine = make();
    await runReviewed(engine,pair);
    const old = engine.getState().memories[0].memoryId;
    await engine.runIncident(pair.cold);
    assert.equal(engine.getBenchmark(pair.id).ready,false);
    assert.equal(engine.getState().counts.sharedMemories,0);
    await assert.rejects(engine.promoteMemory(old,review),/archived/);
    const w = await engine.runIncident(pair.warm);
    assert.equal(w.round,2);
    assert.equal(w.sharedRecallHit,false);
    assert.equal(w.totalTokens,f.cold);
  });
}

test('All six IDs are stable and mapped to the expected pairs', () => {
  assert.deepEqual(Object.keys(INCIDENT_SCENARIOS), ['INC-201','INC-202','INC-301','INC-302','INC-401','INC-402']);
});
test('Overlapping vocabulary never grants cross-pair recall', async () => {
  const engine = make();
  await runReviewed(engine,PAIRS.A);
  await runReviewed(engine,PAIRS.B);
  await engine.runIncident('INC-401');
  const warm = await engine.runIncident('INC-402');
  assert.equal(warm.sharedRecallHit,false);
  assert.equal(warm.totalTokens,7120);
  assert.equal(engine.getBenchmark('A').ready,true);
});
test('Aggregate uses only complete pairs and weights by cold tokens', async () => {
  const engine = make();
  await runReviewed(engine,PAIRS.B);
  await engine.runIncident('INC-201');
  assert.equal(engine.getState().aggregate.coldStartTokens,7760);
  await runReviewed(engine,PAIRS.A);
  await runReviewed(engine,PAIRS.C);
  const state = engine.getState();
  assert.deepEqual(state.aggregate,{completed:3,coldStartTokens:24300,warmRecallTokens:7280,tokensSaved:17020,
    tokenSavingsPct:70,stepsBefore:16,stepsAfter:6,deadEndsBefore:4,deadEndsAfter:0});
  assert.ok(state.toolLog.length>100);
  assert.equal(state.toolLog[0].seq,1);
  assert.equal(state.toolLog.at(-1).seq,state.toolLog.length);
});
test('Memory promotion requires a named reviewer', async () => {
  const engine = make();
  const c = await engine.runIncident('INC-201');
  for (const approvedBy of ['',null,'   ',undefined]) await assert.rejects(engine.promoteMemory(c.candidateMemoryId,{approvedBy}),/reviewer/);
  assert.equal(engine.getState().counts.sharedMemories,0);
});
test('An invalid batch cannot partially approve valid IDs',async () => {
  const engine = make();
  const c = await engine.runIncident();
  await assert.rejects(engine.promoteMemories([c.candidateMemoryId,'unknown'],review),/archived/);
  await assert.rejects(engine.promoteMemories([c.candidateMemoryId,c.candidateMemoryId],review),/unique/);
  assert.equal(engine.getState().counts.sharedMemories,0);
});
test('Automatic promotion is explicitly rejected',async () => {
  const engine = make();
  await assert.rejects(engine.runIncident('INC-201',{autoPromote:true}),/disabled/);
  assert.equal(engine.getState().toolLog.length,0);
});
test('No inherited object keys are accepted as incidents or pairs',async () => {
  const engine = make();
  for (const id of ['constructor','__proto__','INC-999']) await assert.rejects(engine.runIncident(id),/Unknown/);
  assert.throws(()=>engine.getBenchmark('constructor'),/Invalid/);
});
test('Concurrent initializers use one datapack and one control conversation',async () => {
  const engine = make();
  await Promise.all(Array.from({length:5},()=>engine.ensureInitialized()));
  assert.equal(engine.getState().toolLog.length,4);
});
test('Concurrent writes are rejected without mixing incident evidence',async () => {
  const engine = make();
  const first = engine.runIncident();
  await assert.rejects(engine.runIncident('INC-301'),error=>error.status===409);
  await first;
  assert.deepEqual(Object.keys(engine.getState().incidentRuns),['INC-201']);
});
test('State and run summaries are detached snapshots',async () => {
  const engine = make();
  const c = await engine.runIncident();
  c.steps.length = 0;
  engine.getState().memories[0].scope = 'shared';
  assert.equal(engine.getState().incidentRuns['INC-201'].steps.length,6);
  assert.equal((await engine.runIncident('INC-202')).totalTokens,9420);
});
test('Reset yields the same repeatable mirror trace from a clean state',async () => {
  const engine = make();
  await runReviewed(engine,PAIRS.A);
  const packet = engine.exportPacket();
  const reset = await engine.reset();
  assert.equal(reset.memories.length,0);
  assert.equal(reset.tokenUsage.length,0);
  assert.equal(reset.reviews.length,0);
  assert.equal(reset.benchmark.ready,false);
  await runReviewed(engine,PAIRS.A);
  assert.deepEqual(engine.exportPacket(),packet);
});
