// Fixed input/output token observations for a protocol replay, never measured
// model spend. Every executed branch has its own immutable cost.
export const PAIRS = {
  A: {
    id: 'A', name: 'Tablet Hot-Shard', cold: 'INC-201', warm: 'INC-202',
    title: 'Tablet split & hot-shard contention', platform: 'YugabyteDB · YSQL',
    services: ['payments-settlement', 'ledger-payouts'], tables: ['settlement_jobs','payout_jobs'],
    signal: 'P99 · 4,820 ms', query: 'tablet split hot shard queue contention',
    alert: 'After a tablet split, settlement workers queue behind row locks. One leader is at 98% CPU.',
    cause: 'Missing covering index', remedy: 'HASH index + SKIP LOCKED',
    evidence: 'The range scan visits 596,200 rows for 50 jobs. Workers contend for the same queue head.',
    runbook: 'Index worker lanes by HASH with a covering INCLUDE. Claim bounded batches with FOR UPDATE SKIP LOCKED and update them in the same transaction. Reserve this pattern for queue consumers.',
    checks: ['PG-LARGE-SEQ-SCAN', 'YB-STORAGE-READ-AMPLIFICATION'],
    dead: [
      { key: 'pool', title: 'Connection pool tuning', detail: 'The pool has idle slots. Adding workers lengthens the row-lock queue.', cost: [1230,390] },
      { key: 'raft', title: 'Raft lease flip', detail: 'No leader change was recorded. Heartbeat RTT stayed below 3 ms during the split.', cost: [1250,390] }
    ],
    costs: { triage: [780,240], diagnose: [1270,410], design: [1200,600], verify: [1110,550] },
    workload: table => ({
      sql: `SELECT id, amount_cents FROM ${table}
WHERE lane_id = 42 AND status = 'queued'
ORDER BY created_at LIMIT 50 FOR UPDATE;`,
      explain: `Limit  (actual time=1806.24..1892.12 rows=50 loops=1)
  -> LockRows  (actual time=1806.21..1892.06 rows=50 loops=1)
     -> Sort  (actual time=1806.20..1806.24 rows=50 loops=1)
        -> Seq Scan on ${table}  (actual time=0.041..1772.45 rows=184200 loops=1)
           Filter: ((lane_id = 42) AND (status = 'queued'))
           Rows Removed by Filter: 412000
           Buffers: shared hit=312 read=4600
Storage Read Requests: 1840
Execution Time: 1894.33 ms`,
      patch: `-- YSQL. Check distribution across worker lanes. Build in autocommit.
CREATE INDEX CONCURRENTLY ${table}_lane_queue
  ON ${table} (lane_id HASH, status ASC, created_at ASC)
  INCLUDE (id, amount_cents);
-- Queue worker template. Bind $1 to its lane. Finish the claim within the transaction.
BEGIN;
SELECT id, amount_cents FROM ${table}
WHERE lane_id = $1 AND status = 'queued'
ORDER BY created_at LIMIT 50 FOR UPDATE SKIP LOCKED;
-- Perform the application claim here. Roll back this preview.
ROLLBACK;`
    })
  },
  B: {
    id: 'B', name: '40001 Read-Restart Storm', cold: 'INC-301', warm: 'INC-302',
    title: 'Read restarts & XID pressure', platform: 'PostgreSQL + YSQL',
    services: ['order-reconciler','refund-reconciler'], tables: ['order_events','refund_events'],
    signal: 'SQLSTATE · 40001', query: '40001 read restart idle transaction vacuum wraparound',
    alert: 'YSQL retries surge while a PostgreSQL reconciliation session holds an old snapshot for 47 minutes.',
    cause: 'Stale transaction snapshot', remedy: 'Bound retries + review XID age',
    evidence: 'The incident includes two signals. A PostgreSQL idle session pins xmin. The YSQL client replays just the failing statement on 40001.',
    runbook: 'Resolve the idle-in-transaction session with its owner. Check PostgreSQL XID wraparound risk and VACUUM progress separately. For YSQL read restarts, retry the complete idempotent transaction with capped jitter.',
    checks: ['PG-IDLE-IN-TRANSACTION', 'PG-XID-WRAPAROUND', 'YB-40001-RETRY'],
    dead: [
      { key: 'timeout', title: 'Statement timeout bump', detail: 'Raising the timeout does not release an idle snapshot or repair a serialization conflict.', cost: [1140,400] }
    ],
    costs: { triage: [700,240], diagnose: [1300,500], design: [1440,580], verify: [1020,440] },
    workload: table => ({
      sql: `SELECT pid, state, xact_start, backend_xmin
FROM pg_stat_activity WHERE state = 'idle in transaction';
SELECT age(relfrozenxid) FROM pg_class WHERE relname = '${table}';`,
      explain: `Index Scan using ${table}_pkey on ${table} (actual time=0.017..0.67 rows=8 loops=1)
  Buffers: shared hit=19 read=2
Execution Time: 0.79 ms
PostgreSQL snapshot · idle in transaction for 47 min, backend_xmin held
WARNING: age(relfrozenxid) = 1900000000, wraparound risk
YSQL ERROR: SQLSTATE 40001 · restart read required`,
      patch: `-- PostgreSQL source. Check the owner and unblock the old snapshot first.
SELECT pid, xact_start, backend_xmin FROM pg_stat_activity
WHERE state = 'idle in transaction' ORDER BY xact_start;
SELECT datname, age(datfrozenxid) FROM pg_database ORDER BY 2 DESC;
SELECT * FROM pg_stat_progress_vacuum;
-- After reviewing I/O capacity, outside a transaction on PostgreSQL only:
-- VACUUM (FREEZE, VERBOSE) ${table};
-- YSQL client: on 40001, ROLLBACK then retry the full idempotent transaction.
-- Limit attempts, apply exponential backoff with jitter, and surface exhaustion.`
    })
  },
  C: {
    id: 'C', name: 'Geo-Partition Latency', cold: 'INC-401', warm: 'INC-402',
    title: 'Cross-region tablespace latency', platform: 'YugabyteDB · YSQL',
    services: ['eu-catalog','eu-inventory'], tables: ['catalog_eu','inventory_eu'],
    signal: 'P99 · 612 ms', query: 'geo partition tablespace placement follower reads region',
    alert: 'Frankfurt catalog traffic reaches a US leader despite healthy local replicas and a 30-second staleness budget.',
    cause: 'Remote leader preference', remedy: 'Locality + follower reads',
    evidence: 'The EU partition prefers a remote leader and eligible read-only sessions have follower reads disabled.',
    runbook: 'Audit tablespace replica_placement and leader_preference for the EU partition and its index. For the yb_follower_reads scenario, enable yb_read_from_followers only for read-only transactions that tolerate the configured staleness.',
    checks: ['YB-GEO-PLACEMENT', 'YB-STORAGE-READ-AMPLIFICATION'],
    dead: [
      { key: 'replicas', title: 'Replica scaling', detail: 'Local replicas have spare read capacity. More replicas leave leader-bound traffic on the transatlantic path.', cost: [1040,380] }
    ],
    costs: { triage: [640,240], diagnose: [1230,420], design: [1310,540], verify: [940,380] },
    workload: table => ({
      sql: `SELECT sku, available FROM ${table}
WHERE region = 'eu' AND sku IN (101, 102, 103);
SELECT spcname, spcoptions FROM pg_tablespace;
SHOW yb_read_from_followers;`,
      explain: `Nested Loop (actual time=83.0..610.0 rows=3 loops=1)
  -> Values Scan on "*VALUES*" (actual time=0.01..0.02 rows=3 loops=1)
  -> Index Scan using ${table}_sku on ${table} (actual time=83.0..202.1 rows=1 loops=3)
Storage Read Requests: 124
Execution Time: 611.97 ms
Placement check: leader_preference = misplaced (us-east-1 before eu-central-1)
yb_read_from_followers = off`,
      patch: `-- Inspect the placement of both the partition and its indexes before any move.
SELECT spcname, spcoptions FROM pg_tablespace;
-- Compare replica_placement.leader_preference against the approved EU placement.
-- Read-only catalog only. The application accepts a 30-second-old snapshot.
BEGIN READ ONLY;
SET LOCAL yb_read_from_followers = true;
SET LOCAL yb_follower_read_staleness_ms = 30000;
SELECT sku, available FROM ${table}
WHERE region = 'eu' AND sku IN (101, 102, 103);
ROLLBACK;`
    })
  }
};

export const INCIDENT_SCENARIOS = Object.fromEntries(Object.values(PAIRS).flatMap(pair =>
  [pair.cold, pair.warm].map((id, i) => [id, {
    id, pair: pair.id, title: pair.title, serviceName: pair.services[i], severity: 'SEV-1',
    phase: i ? 'Warm Recall' : 'Cold Start', alert: pair.alert, ...pair.workload(pair.tables[i])
  }])
));

export const AGENTS = ['Triage Agent', 'Patch & Verify Agent', 'Postmortem & Guardrail Agent'];
export const BENCHMARK_LABEL = 'Deterministic reproducible protocol benchmark traces';
