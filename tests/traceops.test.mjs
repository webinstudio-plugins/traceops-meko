import test from 'node:test';
import assert from 'node:assert/strict';
import { MekoClient, OFFICIAL_MEKO_TOOLS } from '../src/meko-client.mjs';
import { analyzePostgresWorkload } from '../src/pg-analyzer.mjs';
import { TraceOpsOrchestrator } from '../src/orchestrator.mjs';

test('MekoClient supports all 14 official yugabyte/meko MCP tool names and JSON-RPC 2.0 envelope', async () => {
  const client = new MekoClient({ mcpUrl: '', defaultDatapackId: 'dp-test' });
  assert.equal(OFFICIAL_MEKO_TOOLS.length, 14);

  const dp = await client.callTool('datapack_create', { datapack_id: 'dp-test', name: 'Test Datapack' });
  assert.equal(dp.tool, 'datapack_create');
  assert.equal(dp.datapackId, 'dp-test');
  assert.equal(dp.mode, 'mirror');
  assert.equal(dp.requestPayload.jsonrpc, '2.0');
  assert.equal(dp.requestPayload.method, 'tools/call');
  assert.equal(dp.requestPayload.params.name, 'datapack_create');

  const list = await client.callTool('datapack_list', {});
  assert.equal(list.result.datapacks.length, 1);

  const conv = await client.callTool('conversation_create', { datapack_id: 'dp-test', title: 'Triage' });
  await client.callTool('conversation_add_message', {
    datapack_id: 'dp-test',
    conversation_id: conv.result.conversationId,
    content: 'Starting triage'
  });
  const gotConv = await client.callTool('conversation_get', {
    datapack_id: 'dp-test',
    conversation_id: conv.result.conversationId
  });
  assert.equal(gotConv.result.messages.length, 1);

  const mem = await client.callTool('memory_add', {
    datapack_id: 'dp-test',
    agent_id: 'patch-agent',
    scope: 'private',
    trace_type: 'runbook_rule',
    title: 'Use CONCURRENTLY for online indexes',
    content: 'Avoid ACCESS EXCLUSIVE stalls on hot tables.',
    tags: ['postgres', 'concurrently', 'lock']
  });
  assert.equal(mem.result.scope, 'private');

  const promoted = await client.callTool('memory_promote', {
    datapack_id: 'dp-test',
    memory_id: mem.result.memoryId,
    approved_by: 'test-reviewer'
  });
  assert.equal(promoted.result.newScope, 'shared');

  const ctx = await client.callTool('context_search', {
    datapack_id: 'dp-test',
    query: 'online indexes concurrently lock',
    agent_id: 'triage-agent'
  });
  assert.equal(ctx.result.sharedRecallHit, true);

  const art = await client.callTool('artifact_put', {
    datapack_id: 'dp-test',
    name: 'fix.sql',
    content: 'CREATE INDEX CONCURRENTLY idx_x ON t(c);'
  });
  const artGet = await client.callTool('artifact_get', {
    datapack_id: 'dp-test',
    artifact_id: art.result.artifactId
  });
  assert.match(artGet.result.content, /CONCURRENTLY/);

  const tok = await client.callTool('track_token_usage', {
    datapack_id: 'dp-test',
    incident_id: 'INC-TEST',
    input_tokens: 1000,
    output_tokens: 500,
    total_tokens: 1500
  });
  assert.equal(tok.result.totalTokens, 1500);
});

test('pg-analyzer catches BIGSERIAL hot-shard, non-concurrent index lock, ALTER DEFAULT lock, unindexed FK, and >100k Seq Scan', () => {
  const analysis = analyzePostgresWorkload({
    serviceName: 'checkout-db',
    sql: `
      CREATE TABLE checkout_txns (
        id BIGSERIAL PRIMARY KEY,
        account_id UUID REFERENCES accounts(id),
        status TEXT NOT NULL
      );
      CREATE INDEX idx_checkout_status ON checkout_txns (status);
      ALTER TABLE checkout_txns ADD COLUMN region TEXT DEFAULT 'us';
    `,
    explain: `Seq Scan on checkout_txns (cost=0.00..4200.00 rows=145000 width=64) (actual time=0.04..920.11 rows=145000 loops=1)
      Buffers: shared hit=120 read=3400
      Execution Time: 950.40 ms`
  });

  const ids = analysis.findings.map((f) => f.id);
  assert.ok(ids.includes('YB-HOT-SHARD-PK'));
  assert.ok(ids.includes('PG-LOCK-INDEX'));
  assert.ok(ids.includes('PG-ACCESS-EXCLUSIVE-DDL'));
  assert.ok(ids.includes('PG-UNINDEXED-FK'));
  assert.ok(ids.includes('PG-LARGE-SEQ-SCAN'));
  assert.ok(analysis.riskScore >= 85);
  assert.match(analysis.safeSqlPatch, /CREATE INDEX CONCURRENTLY/);
  assert.match(analysis.safeSqlPatch, /HASH/);
  assert.match(analysis.safeSqlPatch, /SET lock_timeout/);
});

test('Full Cold-Start (INC-201) -> memory_promote -> Warm-Recall (INC-202) proves >60% token reduction and 0 dead ends', async () => {
  const orchestrator = new TraceOpsOrchestrator({ mcpUrl: '' });

  const cold = await orchestrator.runIncident('INC-201', { autoPromote: false });
  assert.equal(cold.stepsCount, 6);
  assert.equal(cold.deadEndsCount, 2);
  assert.equal(cold.totalTokens, 9420);
  assert.ok(cold.candidateMemoryId);

  // Each rejected trace requires explicit review alongside the verified fix.
  const promotions = await orchestrator.promoteMemories(cold.candidateMemoryIds, {
    approvedBy: 'sre-lead@traceops'
  });
  assert.equal(promotions.length, 3);
  for (const promotion of promotions) assert.equal(promotion.newScope, 'shared');

  const warm = await orchestrator.runIncident('INC-202');
  assert.equal(warm.sharedRecallHit, true);
  assert.equal(warm.stepsCount, 2);
  assert.equal(warm.deadEndsCount, 0);
  assert.equal(warm.totalTokens, 2680);

  const benchmark = orchestrator.getBenchmark();
  assert.equal(benchmark.ready, true);
  assert.ok(benchmark.tokenSavingsPct > 60, `Expected >60% savings, got ${benchmark.tokenSavingsPct}%`);
  assert.equal(benchmark.stepsBefore, 6);
  assert.equal(benchmark.stepsAfter, 2);
  assert.equal(benchmark.deadEndsBefore, 2);
  assert.equal(benchmark.deadEndsAfter, 0);
});
