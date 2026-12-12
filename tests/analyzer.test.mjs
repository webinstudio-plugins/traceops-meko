import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzePostgresWorkload, parseExplainMetrics } from '../src/pg-analyzer.mjs';
import { checksum } from '../src/integrity.mjs';

const sql = (sql,explain='')=>analyzePostgresWorkload({sql,explain});
const ids = a => a.findings.map(f=>f.id);
const has=(result,id)=>assert.ok(ids(result).includes(id),ids(result).join(' ')+' must include '+id);
const rewrites = [
  ['basic','CREATE INDEX idx ON orders (status);','CREATE INDEX CONCURRENTLY idx ON orders (status);'],
  ['unique','CREATE UNIQUE INDEX idx ON t (x);','CREATE UNIQUE INDEX CONCURRENTLY idx ON t (x);'],
  ['unnamed','CREATE INDEX ON t(x)','CREATE INDEX CONCURRENTLY ON t(x);'],
  ['partial expression',`CREATE INDEX idx ON t (lower(email)) INCLUDE ("ID") WHERE active AND region = 'eu';`,
    `CREATE INDEX CONCURRENTLY idx ON t (lower(email)) INCLUDE ("ID") WHERE active AND region = 'eu';`],
  ['pg access method','CREATE INDEX ix ON t USING gin(doc);','CREATE INDEX CONCURRENTLY ix ON t USING gin(doc);'],
  ['schema quoted identifiers','CREATE INDEX "IX ""K""" ON "my app"."order" ("K" DESC);',
    'CREATE INDEX CONCURRENTLY "IX ""K""" ON "my app"."order" ("K" DESC);'],
  ['if not exists','CREATE INDEX IF NOT EXISTS i ON t (v);','CREATE INDEX CONCURRENTLY IF NOT EXISTS i ON t (v);'],
  ['multi-line','create\nunique\nindex idx\non t (k);','create\nunique\nindex CONCURRENTLY idx\non t (k);'],
  ['YSQL explicit offline','CREATE INDEX NONCONCURRENTLY ix ON t (key HASH);','CREATE INDEX CONCURRENTLY ix ON t (key HASH);']
];
for(const [name,input,expected] of rewrites) test(`Index rewrite preserves ${name}`,()=>{
  const report=sql(input);
  has(report,'PG-LOCK-INDEX');
  assert.equal(report.lockLevel,'SHARE');
  assert.ok(report.safeSqlPatch.includes(expected),report.safeSqlPatch);
  assert.equal(sql(report.safeSqlPatch).lockLevel,'SHARE UPDATE EXCLUSIVE');
  assert.ok(!ids(sql(report.safeSqlPatch)).includes('PG-LOCK-INDEX'));
});
const benign = [
  ['line comment', '-- DELETE FROM users; CREATE INDEX x ON t(y);'],
  ['nested block comments','/* BEGIN /* DROP TABLE t; */ UPDATE t SET x=1; */ SELECT 1;'],
  ['literal with keyword',`SELECT 'DELETE FROM customers; UPDATE t SET x = ''a'';';`],
  ['identifier names','SELECT "UPDATE", "DELETE", "WHERE", "CREATE INDEX" FROM "events";'],
  ['dollar body',`DO $$ BEGIN DELETE FROM test; END $$;`],
  ['tagged procedure',`CREATE FUNCTION f() RETURNS void AS $proc$BEGIN UPDATE t SET i=0; END$proc$ LANGUAGE plpgsql;`],
  ['escaped quote',String.raw`SELECT E'a\'b DELETE FROM x;';`],
  ['concurrent build','CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS x ON t(c);'],
  ['update predicate','UPDATE t SET v=4 WHERE k=2;'],
  ['delete predicate','DELETE FROM users WHERE id=$1;'],
  ['qualified update',`UPDATE "schema"."User" SET "where"='x' WHERE "Key" = 2;`],
  ['read lock','SELECT id FROM jobs FOR UPDATE SKIP LOCKED;'],
  ['read no key update','SELECT id FROM jobs FOR NO KEY UPDATE;'],
  ['upsert','INSERT INTO t VALUES (1) ON CONFLICT (id) DO UPDATE SET name=excluded.name;'],
  ['no matched patterns','SELECT 1;'],
  ['UUID primary key','CREATE TABLE t(id UUID PRIMARY KEY DEFAULT gen_random_uuid());'],
  ['hash partitioning','CREATE TABLE t(id BIGSERIAL, PRIMARY KEY (id HASH));'],
  ['unrelated serial','CREATE TABLE t(counter SERIAL, k TEXT PRIMARY KEY);'],
  ['regular vacuum','VACUUM (VERBOSE, ANALYZE) events;'],
  ['nullable addition','ALTER TABLE t ADD COLUMN region TEXT;'],
  ['validating a constraint','ALTER TABLE t VALIDATE CONSTRAINT t_check;'],
  ['empty input','']
];
for(const [name,input] of benign) test(`Does not flag ${name}`,()=>{
  const report=sql(input);
  assert.deepEqual(ids(report),[]);
  assert.equal(report.riskScore,0);
  assert.equal(report.severity,'LOW');
  assert.doesNotMatch(report.summary,/safe to deploy/i);
});
for(const [input,id,lock] of [
  ['ALTER TABLE t ADD COLUMN total INT NOT NULL','PG-ACCESS-EXCLUSIVE-DDL','ACCESS EXCLUSIVE'],
  ["ALTER TABLE IF EXISTS public.t ADD name varchar(80) DEFAULT 'N/A'",'PG-ACCESS-EXCLUSIVE-DDL','ACCESS EXCLUSIVE'],
  ['ALTER TABLE t ALTER COLUMN id TYPE bigint','PG-ACCESS-EXCLUSIVE-DDL','ACCESS EXCLUSIVE'],
  ['ALTER TABLE t DROP COLUMN unused','PG-ACCESS-EXCLUSIVE-DDL','ACCESS EXCLUSIVE'],
  ['ALTER TABLE ONLY t ALTER COLUMN key SET NOT NULL','PG-ACCESS-EXCLUSIVE-DDL','ACCESS EXCLUSIVE'],
  ['VACUUM FULL orders','PG-EXCLUSIVE-OPERATION','ACCESS EXCLUSIVE'],
  ['TRUNCATE TABLE t','PG-EXCLUSIVE-OPERATION','ACCESS EXCLUSIVE'],
  ['DROP TABLE t','PG-EXCLUSIVE-OPERATION','ACCESS EXCLUSIVE'],
  ['BEGIN; CREATE INDEX CONCURRENTLY idx ON t(x); COMMIT;','PG-CONCURRENT-IN-TX','SHARE UPDATE EXCLUSIVE'],
  ['EXPLAIN (ANALYZE, BUFFERS) DELETE FROM orders WHERE id=2;','PG-EXPLAIN-WRITE','ROW EXCLUSIVE'],
  ['CREATE TABLE t(id SERIAL PRIMARY KEY);','YB-HOT-SHARD-PK'],
  ['CREATE TABLE t(id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY);','YB-HOT-SHARD-PK'],
  ['CREATE TABLE t(id BIGINT, PRIMARY KEY (id ASC));','YB-HOT-SHARD-PK'],
  ['CREATE TABLE t(ref UUID REFERENCES account(id))','PG-UNINDEXED-FK'],
  ['CREATE TABLE t(a int,b int, FOREIGN KEY (a,b) REFERENCES parent(a,b))','PG-UNINDEXED-FK'],
  ['UPDATE ledger SET x=1','PG-UPDATE-NO-WHERE','ROW EXCLUSIVE'],
  ['DELETE FROM t RETURNING *','PG-DELETE-NO-WHERE','ROW EXCLUSIVE'],
  ['DELETE FROM ONLY "ledger"."entry" USING t','PG-DELETE-NO-WHERE'],
  [`UPDATE t SET msg='where';`,'PG-UPDATE-NO-WHERE'],
  ['DELETE FROM t /* WHERE false */','PG-DELETE-NO-WHERE'],
  ['UPDATE t SET x=(SELECT b FROM s WHERE s.id=t.id)','PG-UPDATE-NO-WHERE'],
  ['WITH tab AS (SELECT * FROM z WHERE z.id=1) DELETE FROM t USING tab','PG-DELETE-NO-WHERE'],
  ['WITH d AS (DELETE FROM old RETURNING *) SELECT * FROM d WHERE k=3','PG-DELETE-NO-WHERE'],
  ['UPDATE t SET i=0; DELETE FROM t WHERE FALSE','PG-UPDATE-NO-WHERE']
]) test(`Detect ${input}`,()=>{
  const r=sql(input);
  has(r,id);
  if(lock) assert.equal(r.lockLevel,lock);
  if(id.endsWith('NO-WHERE')) {
    assert.match(r.safeSqlPatch,/WHERE FALSE LIMIT 100/);
    assert.doesNotMatch(r.safeSqlPatch,/^(UPDATE|DELETE) /im);
  }
});
test('ALTER decomposition keeps precision, default values and quoted names',()=>{
  const patch=sql(`ALTER TABLE "billing"."Order"
    ADD COLUMN "Unit Price" NUMERIC(10, 2) NOT NULL DEFAULT 12.95,
    ADD COLUMN label VARCHAR(80) DEFAULT 'ok;paid' NOT NULL;`).safeSqlPatch;
  assert.match(patch,/ALTER TABLE "billing"."Order" ADD COLUMN "Unit Price" NUMERIC\(10, 2\);/);
  assert.match(patch,/ALTER COLUMN "Unit Price" SET DEFAULT 12.95/);
  assert.match(patch,/ALTER COLUMN label SET DEFAULT 'ok;paid'/);
  assert.match(patch,/-- After validation only/);
  assert.doesNotMatch(patch,/'pending'/);
});
test('A partial or wrong-table index cannot hide an unindexed FK',()=>{
  for(const index of ['CREATE INDEX CONCURRENTLY ix ON other(ref)','CREATE INDEX CONCURRENTLY ix ON t(ref) WHERE active',
    'CREATE INDEX CONCURRENTLY ix ON t(k,ref)']) {
    has(sql(`CREATE TABLE t(ref int REFERENCES p(id)); ${index}`),'PG-UNINDEXED-FK');
  }
});
test('Leading composite index keys can satisfy an FK',()=>{
  const r = sql('CREATE TABLE t(a int,b int, FOREIGN KEY (a,b) REFERENCES p(a,b)); CREATE INDEX CONCURRENTLY ON t (a,b,z)');
  assert.ok(!ids(r).includes('PG-UNINDEXED-FK'));
});
for(const input of ['/* open','SELECT $x$bad',"SELECT 'bad",'CREATE INDEX i ON t(x','SELECT 1)']) {
  test(`Incomplete SQL withholds a patch for ${input}`,()=>{
    const r=sql(input);
    has(r,'INPUT-INCOMPLETE');
    assert.match(r.safeSqlPatch,/Repair SQL/);
  });
}
test('New table with an explicit HASH key avoids a misleading comment match',()=>{
  const report=sql('CREATE TABLE t(id SERIAL PRIMARY KEY); -- HASH');
  has(report,'YB-HOT-SHARD-PK');
  assert.match(report.findings[0].impact,/by default/);
});
test('Safety score is bounded, findings have evidence, and checksum covers inputs',()=>{
  const r=sql('UPDATE t SET x=0;DELETE FROM t; DROP TABLE t;');
  assert.equal(r.riskScore,100);
  assert.equal(r.severity,'CRITICAL');
  assert.ok(r.findings.every(f=>f.weight && f.evidence && f.impact && f.recommendation));
  const { checksum:digest, ...report }=r;
  assert.equal(digest,checksum(report));
  assert.notEqual(sql('SELECT 1').checksum,sql('SELECT 2').checksum);
});
test('Lock classification keeps simultaneous operations separate',()=>{
  const r=sql('CREATE INDEX i ON t(k); CREATE INDEX CONCURRENTLY ix ON t(v); ALTER TABLE t ADD col int NOT NULL;');
  assert.deepEqual(r.lockLevels,['SHARE UPDATE EXCLUSIVE','SHARE','ACCESS EXCLUSIVE']);
  assert.equal(r.lockLevel,'ACCESS EXCLUSIVE');
});
for(const [query,expected] of [
  ['SELECT * FROM s','ACCESS SHARE'],['SELECT * FROM s FOR UPDATE','ROW SHARE'],['UPDATE t SET i=7 WHERE k=3','ROW EXCLUSIVE'],
  ['VACUUM events','SHARE UPDATE EXCLUSIVE'],['CREATE INDEX CONCURRENTLY x ON t(c)','SHARE UPDATE EXCLUSIVE'],
  ['ALTER TABLE t VALIDATE CONSTRAINT chk','SHARE UPDATE EXCLUSIVE'],['ALTER TABLE t ADD COLUMN x bool','ACCESS EXCLUSIVE']
]) test(`Reference lock level · ${query}`,()=>assert.equal(sql(query).lockLevel,expected));
