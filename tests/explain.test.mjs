import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzePostgresWorkload, parseExplainMetrics } from '../src/pg-analyzer.mjs';

const analyze = (explain,sql='')=>analyzePostgresWorkload({sql,explain});
const ids = (...args)=>analyze(...args).findings.map(f=>f.id);
const plan = [{
  'Execution Time':840.5, 'Storage Read Requests':590,
  Plan: { 'Node Type':'Sort','Actual Rows':800,'Actual Loops':1,'Sort Method':'external merge',
    'Sort Space Type':'Disk','Sort Space Used':5340,'Shared Read Blocks':4829,'Shared Hit Blocks':323,
    Plans:[{ 'Node Type':'Nested Loop','Actual Rows':800,'Actual Loops':1,
      Plans:[{ 'Node Type':'Seq Scan','Relation Name':'orders','Actual Rows':800,'Actual Loops':1,
        'Rows Removed by Filter':160240,'Shared Read Blocks':4021,'Shared Hit Blocks':280,'Storage Table Read Requests':157 },
        { 'Node Type':'Index Scan','Relation Name':'customer','Actual Rows':1,'Actual Loops':800,'Storage Index Read Requests':1 }]
    }]
  }
}];
const text = `Sort  (cost=0.00..842.06 rows=800 width=80) (actual time=810.45..839.2 rows=800 loops=1)
  Sort Method: external merge  Disk: 5340kB
  Buffers: shared hit=323 read=4829
  -> Nested Loop (actual time=0.01..805.4 rows=800 loops=1)
    -> Seq Scan on orders (actual time=0.01..790.7 rows=800 loops=1)
      Rows Removed by Filter: 160240
      Buffers: shared hit=280 read=4021
      Storage Table Read Requests: 157
    -> Index Scan using customer_pkey on customer (actual time=0.007..0.01 rows=1 loops=800)
      Storage Index Read Requests: 1
Storage Read Requests: 590
Execution Time: 840.5 ms`;
for (const [format,example] of [['text',text],['JSON string',JSON.stringify(plan)],['parsed JSON array',plan],['JSON object',plan[0]]]) {
  test(`${format} preserves root metrics without summing inclusive parent and child buffers`,()=>{
    const m=parseExplainMetrics(example);
    assert.equal(m.executionTimeMs,840.5);
    assert.equal(m.sharedBuffersRead,4829);
    assert.equal(m.sharedBuffersHit,323);
    assert.equal(m.storageReadRequests,590);
    assert.equal(m.diskSortKb,5340);
    assert.equal(m.maxLoops,800);
    assert.equal(m.scannedRows,161040);
    assert.equal(m.actualRows,800);
    assert.equal(m.seqScanTable,'orders');
  });
  test(`${format} catches the scan, distributed amplification, spill and fan-out together`,()=>{
    assert.deepEqual(ids(example),['PG-LARGE-SEQ-SCAN','YB-STORAGE-READ-AMPLIFICATION','PG-DISK-SORT','YB-NESTED-LOOP-FANOUT']);
  });
}
test('A selective equality produces a candidate with the actual relation and key',()=>{
  const patch=analyze(text,'SELECT id FROM public.orders WHERE customer_id=7').safeSqlPatch;
  assert.match(patch,/ON public.orders \(customer_id\)/);
  assert.doesNotMatch(patch,/status|created_at/);
});
test('No speculative index when there is no predicate',()=>{
  assert.doesNotMatch(analyze(text,'SELECT * FROM orders').safeSqlPatch,/CREATE INDEX/);
});
test('A tiny seq scan beside a massive join result stays low-volume',()=>{
  const plan='Hash Join (actual time=0.11..5.0 rows=210000 loops=1)\n  -> Seq Scan on codes (actual time=0.1..0.2 rows=12 loops=1)';
  assert.deepEqual(ids(plan),['PG-SEQ-SCAN']);
  assert.equal(parseExplainMetrics(plan).scannedRows,12);
});
test('Multiple seq scans choose the largest relation, including rows removed',()=>{
  const plan='Seq Scan on a (actual time=0..1 rows=80 loops=2)\nSeq Scan on b (actual time=0..1 rows=5 loops=1)\nRows Removed by Filter: 100000';
  const m=parseExplainMetrics(plan);
  assert.equal(m.seqScans.length,2);
  assert.equal(m.seqScanTable,'b');
  assert.equal(m.scannedRows,100005);
});
test('Plan-only row counts are labeled estimates',()=>{
  const input='Seq Scan on users (cost=0.00..600.0 rows=132000 width=12)';
  const m=parseExplainMetrics(input);
  assert.equal(m.actualRows,0);
  assert.equal(m.planRows,132000);
  assert.equal(m.estimatedOnly,true);
  assert.match(analyze(input).findings[0].evidence,/estimated/);
});
test('Zero actual rows do not fall back to the optimizer estimate',()=>{
  const m=parseExplainMetrics('Seq Scan on costs (cost=0..210.2 rows=250000 width=8) (actual time=0.1..9.8 rows=0 loops=1)');
  assert.equal(m.scannedRows,0);
  assert.equal(m.estimatedOnly,false);
});
test('Never-executed nodes contribute no scan volume',()=>{
  const m=parseExplainMetrics('Seq Scan on users (cost=0.00..6142 rows=999999 width=4) (never executed)');
  assert.equal(m.scannedRows,0);
});
test('TIMING OFF retains the actual rows multiplied by loops',()=>{
  const m=parseExplainMetrics('Parallel Seq Scan on "app"."Queue Jobs" (actual rows=30000 loops=4)');
  assert.equal(m.scannedRows,120000);
  assert.equal(m.seqScanTable,'"app"."Queue Jobs"');
});
test('Wrapped plan lines retain the scan relation',()=>{
  assert.equal(parseExplainMetrics('Seq Scan on events\r\n   (actual time=0.0..1.4 rows=50 loops=4)').scannedRows,200);
});
test('JSON per-node RPC counts fall back to table and index requests times loops',()=>{
  const unsummarized=structuredClone(plan[0]);
  delete unsummarized['Storage Read Requests'];
  assert.equal(parseExplainMetrics(unsummarized).storageReadRequests,957);
});
test('Text per-node counts fall back to table and index requests times loops',()=>{
  assert.equal(parseExplainMetrics(text.split('\nStorage Read Requests')[0]).storageReadRequests,957);
});
test('Large storage request count in isolation',()=>assert.deepEqual(ids('Storage Read Requests: 100'),['YB-STORAGE-READ-AMPLIFICATION']));
test('Below-threshold storage reads do not flag amplification',()=>assert.deepEqual(ids('Storage Read Requests: 99'),[]));
test('In-memory quicksort and small indexed lookup do not imply hazards',()=>{
  assert.deepEqual(ids('Index Scan using x_pk on x (actual time=0.01..0.32 rows=90 loops=1)\nSort Method: quicksort Memory: 89kB'),[]);
});
test('A word resembling SQLSTATE in a plan row count is not a retry',()=>{
  assert.deepEqual(ids('Index Scan using x_pk on x (actual time=0..1 rows=40001 loops=1)'),[]);
});
test('Sort spill units and worker sizes are normalized to KiB',()=>{
  const m=parseExplainMetrics('Sort Method: external merge Disk: 1.5 MB\nWorker 0: Sort Method: external merge Disk: 64kB');
  assert.equal(m.diskSortKb,1600);
});
test('Malformed JSON is surfaced explicitly',()=>{
  assert.equal(parseExplainMetrics('{"Plan":').planSource,'invalid');
  assert.deepEqual(ids('{"Plan":'),['INPUT-INCOMPLETE']);
});
test('A plan pasted into the SQL box is still recognized',()=>{
  assert.ok(ids('',text).includes('PG-LARGE-SEQ-SCAN'));
});
for(const conflict of ['40001','ERROR: 40001','SQLSTATE[40001]','SQLSTATE: 40001','serialization_failure',
 'ERROR: could not serialize access due to concurrent update','restart read required','Read-Restart conflict','serialization conflict']) {
  test(`Retry advice for ${conflict}`,()=>{
    const a=analyze(conflict);
    assert.ok(a.findings.some(f=>f.id==='YB-40001-RETRY'));
    assert.match(a.safeSqlPatch,/full transaction.*jitter/);
  });
}
test('The retry pattern is recognized in SQL client error output',()=>{
  assert.deepEqual(ids('','ERROR: SQLSTATE 40001'),['YB-40001-RETRY']);
});
test('Idle sessions and XID pressure are separate diagnostics',()=>{
  const a=analyze('idle-in-transaction · age(relfrozenxid) = 900000000');
  assert.deepEqual(a.findings.map(f=>f.id),['PG-IDLE-IN-TRANSACTION','PG-XID-WRAPAROUND']);
  assert.match(a.safeSqlPatch,/pg_stat_activity/);
  assert.doesNotMatch(a.safeSqlPatch,/pg_terminate_backend/);
});
test('Follower read guidance uses the supported GUC in a read-only transaction',()=>{
  const a=analyze('leader_preference: misplaced');
  assert.match(a.safeSqlPatch,/BEGIN READ ONLY;[\s\S]*SET LOCAL yb_read_from_followers = true/);
  assert.match(a.safeSqlPatch,/yb_follower_read_staleness_ms/);
  assert.doesNotMatch(a.safeSqlPatch,/SET LOCAL yb_follower_reads /);
});
