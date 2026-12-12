// Linux x64 CI only. Never connect this fixture review to an existing server,
// home, cloud account or arbitrary endpoint from the environment.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { TraceOpsOrchestrator, PAIRS } from '../src/orchestrator.mjs';
import { OFFICIAL_MEKO_TOOLS } from '../src/meko-client.mjs';
import { verifyPacket } from '../src/integrity.mjs';

if (process.platform !== 'linux' || !process.argv.includes('--approve-fixtures')) {
  throw Error('This test requires Linux and explicit approval of the isolated synthetic fixtures.');
}
const executable = resolve('.qa/upstream/bin/meko');
await access(executable);
const probe = createServer();
probe.listen(0,'127.0.0.1');
await once(probe,'listening');
const port = String(probe.address().port);
await new Promise(ok => probe.close(ok));
const base = 'http://127.0.0.1:' + port;
const prefix = resolve('.qa/meko-test-');
const home = await mkdtemp(prefix);
const env = {
  HOME:home, PATH:process.env.PATH, LANG:'C.UTF-8', TMPDIR:home, MEKO_HOME:home, MEKO_PORT:port,
  MEKO_SECRETS:'file', MEKO_CALL_HOME:'false', YB_DISABLE_CALLHOME:'1', MEKO_UPDATE_AUTO:'false',
  MEKO_MODELS_OFFLINE:'1', CUDA_VISIBLE_DEVICES:'', NVIDIA_VISIBLE_DEVICES:'none'
};
await writeFile(join(home,'config.toml'),'[web]\nenabled = false\n[update]\nchannel = "off"\n');
const server = spawn(executable,['serve','--port',port],{env,stdio:'ignore'});
const closed = once(server,'close');
let engine;
try {
  let ready = false;
  for (let i=0; i<180; i++) {
    if (server.exitCode !== null) throw Error('Pinned Meko exited before health check, status ' + server.exitCode);
    try {
      const res = await fetch(base + '/healthz',{redirect:'error',signal:AbortSignal.timeout(1000)});
      await res.body?.cancel();
      if (res.ok) { ready = true; break; }
    } catch { /* waiting for the local listener */ }
    await delay(500);
  }
  assert.ok(ready,'Meko did not become healthy');
  const accessInfo = JSON.parse(execFileSync(executable,['token','--json'],{
    env,encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:12000
  }));
  assert.ok(accessInfo.running && accessInfo.token && accessInfo.url === base + '/mcp','Unexpected Meko instance');
  engine = new TraceOpsOrchestrator({mcpUrl:base+'/mcp',token:accessInfo.token,defaultDatapackId:'',
    reportUsage:false,timeoutMs:60000});
  await engine.ensureInitialized();
  const tools = engine.meko.transport.tools;
  const relevant = OFFICIAL_MEKO_TOOLS.filter(tool=>tool!=='track_token_usage');
  assert.ok(relevant.every(t=>tools.has(t)),'Missing tools ' + relevant.filter(t=>!tools.has(t)).join(', '));
  console.log('MCP inventory supports',relevant.length,'storage and search tools. Usage stays in the fixture ledger.');
  for (const p of Object.values(PAIRS)) {
    const cold = await engine.runIncident(p.cold);
    const miss = await engine.runIncident(p.warm);
    assert.equal(miss.sharedRecallHit,false);
    assert.equal(miss.totalTokens,cold.totalTokens);
    await engine.promoteMemories(cold.candidateMemoryIds,{approvedBy:'ci-fixture-review'});
    const warm = await engine.runIncident(p.warm);
    console.log(p.id,'cold',cold.totalTokens,'unreviewed',miss.totalTokens,'reviewed',warm.totalTokens,
      'retrieved',warm.recalledMemoryIds.length,'of',cold.candidateMemoryIds.length,'approved traces');
    assert.equal(warm.mode,'warm-recall');
    assert.deepEqual(new Set(warm.recalledMemoryIds),new Set(cold.candidateMemoryIds));
    assert.equal(warm.deadEndsCount,0);
    assert.equal(warm.stepsCount,2);
  }
  const state=engine.getState();
  assert.ok(state.toolLog.every(f=>f.mode==='remote' && !f.error));
  assert.ok(!JSON.stringify(state).includes(accessInfo.token));
  assert.equal(state.usageMode,'local-ledger');
  assert.ok(state.tokenUsage.every(u=>u.source==='local-ledger'));
  assert.deepEqual([...new Set(state.toolLog.map(f=>f.tool).filter(Boolean))].sort(),relevant.sort());
  assert.equal(state.aggregate.tokensSaved,17020);
  assert.ok(verifyPacket(engine.exportPacket()));
  console.log('Meko loopback verified',state.toolLog.length,'frames,',state.counts.sharedMemories,'reviewed traces.');
} catch (error) {
  const last = engine?.meko.transport.frames.at(-1);
  if (last) console.error('Last RPC',last.method,last.tool || '',last.error || 'acknowledged');
  throw error;
} finally {
  if (server.exitCode===null) server.kill('SIGTERM');
  const timeout=setTimeout(()=>server.kill('SIGKILL'),10000);
  await closed;
  clearTimeout(timeout);
  if (home.startsWith(prefix)) await rm(home,{recursive:true,force:true,maxRetries:3});
}
