import { readFile } from 'node:fs/promises';
import { PAIRS, TraceOpsOrchestrator, BENCHMARK_LABEL } from '../src/orchestrator.mjs';
import { verifyPacket } from '../src/integrity.mjs';

const [option, path] = process.argv.slice(2);
if (option === '--verify') {
  const packet = JSON.parse(await readFile(path, 'utf8'));
  const valid = verifyPacket(packet);
  console.log(valid ? 'SHA-256 integrity checksum matches' : 'SHA-256 integrity checksum mismatch');
  process.exitCode = valid ? 0 : 1;
} else if (option !== '--approve-fixtures') {
  console.log('Review src/scenarios.mjs. Use --approve-fixtures to approve those fixed traces in a fresh mirror, or --verify packet.json.');
} else {
  const engine = new TraceOpsOrchestrator({ mcpUrl: '', token: '', defaultDatapackId: 'traceops-benchmark' });
  const results = [];
  for (const { id, cold, warm } of Object.values(PAIRS)) {
    const initial = await engine.runIncident(cold);
    const miss = await engine.runIncident(warm);
    await engine.promoteMemories(initial.candidateMemoryIds, { approvedBy: 'cli-fixture-review' });
    const unpruned = await engine.runIncident(warm, { pruneRejected: false });
    const after = await engine.runIncident(warm);
    results.push({ pair: id, cold: initial.totalTokens, withheld: miss.totalTokens, pruningOff: unpruned.totalTokens,
      warm: after.totalTokens, savingsPct: engine.getBenchmark(id).tokenSavingsPct, steps: [initial.stepsCount,after.stepsCount],
      deadEnds: [initial.deadEndsCount,after.deadEndsCount] });
  }
  const packet = engine.exportPacket();
  if (!verifyPacket(packet)) throw Error('Invalid packet');
  if (process.argv.includes('--json')) console.log(JSON.stringify(packet, null, 2));
  else {
    console.log(BENCHMARK_LABEL, '·', engine.meko.modeLabel);
    console.table(results);
    console.log(packet.payload.aggregate, '\nSHA-256 integrity checksum', packet.checksum);
  }
}
