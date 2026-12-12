import { checksum } from './integrity.mjs';
import { parseExplainMetrics } from './explain.mjs';
import { tokenizeStatements, readName, groups, isIdentifier, matches } from './sql-tokens.mjs';

export { parseExplainMetrics };

const locks = ['ACCESS SHARE', 'ROW SHARE', 'ROW EXCLUSIVE', 'SHARE UPDATE EXCLUSIVE', 'SHARE', 'ACCESS EXCLUSIVE'];
const starts = (ts, ...keys) => matches(ts, 0, ...keys);
const describe = token => token.type === 'word' ? token.v.toLowerCase() : token.v;
const slice = (sql, ts) => ts.length ? sql.slice(ts[0].start, ts.at(-1).end) : '';
const fmt = n => n.toLocaleString('en-US');
const skipIf = (ts, i) => matches(ts, i, 'IF','NOT','EXISTS') ? i+3 : matches(ts, i, 'IF','EXISTS') ? i+2 : i;

function tableDefinition(ts, table, add, patches, foreignKeys, indexes) {
  const open = ts.findIndex(t => t.k === '(');
  const close = ts.findIndex(t => t.k === ')' && !t.depth);
  if (open < 0 || close <= open) return;
  const defs = groups(ts.slice(open+1, close), 1);
  const sequences = new Set();
  let primary;
  for (const def of defs) {
    const words = def.map(t => t.k);
    const column = def[0];
    if (words.some(w => ['SERIAL','BIGSERIAL','SMALLSERIAL','IDENTITY'].includes(w))) sequences.add(describe(column));
    const key = words.indexOf('PRIMARY');
    if (key >= 0 && words[key+1] === 'KEY') {
      primary = words[key+2] === '(' ? def.slice(key+3) : [column];
    }
    const ref = words.indexOf('REFERENCES');
    if (ref > 0) {
      const fk = words.indexOf('FOREIGN');
      const cols = fk < 0 ? [column] : def.slice(fk + 3, ref).filter(isIdentifier);
      if (cols.length) foreignKeys.push({ table, cols });
    }
    if (words.includes('UNIQUE') && words[0] !== 'CONSTRAINT' && words[0] !== 'UNIQUE') {
      indexes.push({ table, keys: [describe(column)] });
    }
  }
  const first = primary?.find(isIdentifier);
  if (!first) return;
  indexes.push({ table, keys: [describe(first)] });
  const range = primary.some(t => t.k === 'ASC' || t.k === 'DESC');
  if ((range || sequences.has(describe(first))) && !primary.some(t => t.k === 'HASH')) {
    add('YB-HOT-SHARD-PK', 'distributed-sharding', range ? 32 : 12, 'Check primary key distribution',
      `${table} uses ${first.v} as its leading ${range ? 'range' : 'sequential'} key.`,
      'An increasing range key can concentrate writes on one tablet. YSQL normally hashes the first key by default.',
      'Confirm the actual sharding and tablet skew before changing the key.');
    patches.push(`-- YSQL design review for ${table}. Compare PRIMARY KEY (${first.v} HASH) with current placement.`);
  }
}

function indexBuild(sql, ts, add, patches, indexes, lock, inTransaction) {
  const pos = ts[1].k === 'UNIQUE' ? 2 : 1;
  const concurrent = ts[pos+1]?.k === 'CONCURRENTLY';
  const nonConcurrent = ts[pos+1]?.k === 'NONCONCURRENTLY';
  const on = ts.findIndex(t => !t.depth && t.k === 'ON');
  if (on < 0) return '';
  const only = ts[on+1]?.k === 'ONLY';
  const { name: table, after } = readName(ts, on + (only ? 2 : 1));
  const open = ts.findIndex((t,i) => i >= after && t.k === '(');
  const close = ts.findIndex((t,i) => i > open && t.k === ')' && t.depth === 0);
  if (!table || open < 0 || close < 0) return table;
  if (!ts.some(t => !t.depth && t.k === 'WHERE')) {
    const keys = groups(ts.slice(open+1,close), 1).map(part =>
      isIdentifier(part[0]) && part[1]?.k !== '(' ? describe(part[0]) : null);
    indexes.push({ table, keys });
  }
  lock(concurrent ? 'SHARE UPDATE EXCLUSIVE' : 'SHARE');
  if (concurrent && inTransaction) {
    add('PG-CONCURRENT-IN-TX', 'lock-contention', 40, 'Concurrent build in a transaction', table,
      'The server will reject the build inside an explicit transaction.', 'Run as a separate autocommit statement.');
    patches.push(slice(sql, ts) + ';');
  } else if (!concurrent) {
    add('PG-LOCK-INDEX', 'lock-contention', 32, 'Index build can block writes',
      `CREATE INDEX on ${table} omits CONCURRENTLY.`,
      'PostgreSQL takes SHARE. YSQL may build online by default, depending on table, version and transaction.',
      'Use an online build outside a transaction. For partitioned parents, build per leaf and attach.');
    if (only) patches.push(`-- Build each leaf index concurrently, then attach to the parent index on ${table}.`);
    else {
      const tail = nonConcurrent ? ts[pos+1].end : ts[pos].end;
      patches.push('-- Standalone statement. Check for an invalid index before retrying.',
        sql.slice(ts[0].start, ts[pos].end) + ' CONCURRENTLY' + sql.slice(tail, ts.at(-1).end) + ';');
    }
  }
  return table;
}

function alter(sql, ts, add, patches, lock) {
  let start = skipIf(ts, 2);
  if (ts[start]?.k === 'ONLY') start++;
  const { name, after } = readName(ts, start);
  if (!name) return '';
  for (const action of groups(ts.slice(after), 0)) {
    const top = action.filter(t => !t.depth);
    if (starts(top,'VALIDATE','CONSTRAINT')) { lock('SHARE UPDATE EXCLUSIVE'); continue; }
    const adding = starts(top,'ADD') && !['CONSTRAINT','PRIMARY','FOREIGN','UNIQUE','CHECK'].includes(top[1]?.k);
    if (!adding && !(starts(top,'DROP') || starts(top,'ALTER'))) continue;
    lock('ACCESS EXCLUSIVE');
    const nn = top.some((_,i) => matches(top, i, 'NOT','NULL'));
    const hasDefault = top.some(t => t.k === 'DEFAULT');
    if (adding && !nn && !hasDefault) continue;
    add('PG-ACCESS-EXCLUSIVE-DDL', 'lock-contention', 29, 'Exclusive table lock',
      `ALTER TABLE ${name} ${top[0].k}${adding ? ' COLUMN' : ''}${hasDefault ? ' with DEFAULT' : ''}${nn ? ' NOT NULL' : ''}.`,
      'ACCESS EXCLUSIVE can stall readers and writers. A constant default on modern PostgreSQL can avoid a rewrite.',
      'Bound lock waits, stage changes and validate a batched backfill before enforcing constraints.');
    if (!adding) {
      patches.push(`-- Inspect dependencies and plan a separate migration window for ${name}.`);
      continue;
    }
    const colIndex = skipIf(action, action[1]?.k === 'COLUMN' ? 2 : 1);
    const column = action[colIndex];
    if (!isIdentifier(column)) continue;
    const rest = action.slice(colIndex + 1);
    const constraint = rest.findIndex(t => !t.depth && ['DEFAULT','NOT','NULL','CONSTRAINT','CHECK',
      'GENERATED','REFERENCES','PRIMARY','UNIQUE'].includes(t.k));
    if (constraint <= 0 || rest.some(t => ['GENERATED','REFERENCES','CHECK','CONSTRAINT','PRIMARY','UNIQUE'].includes(t.k))) {
      patches.push(`-- Preserve type and constraints on ${name}.${column.v} in a reviewed staged migration.`);
      continue;
    }
    const type = slice(sql, rest.slice(0, constraint));
    const def = rest.findIndex(t => !t.depth && t.k === 'DEFAULT');
    const afterDefault = def < 0 ? [] : rest.slice(def+1);
    const end = afterDefault.findIndex((t,i) => !t.depth && matches(afterDefault, i, 'NOT','NULL'));
    const value = slice(sql, end < 0 ? afterDefault : afterDefault.slice(0,end));
    if (matches(action,action[1]?.k === 'COLUMN' ? 2 : 1,'IF','NOT','EXISTS')) {
      patches.push(`-- Check existing column ${name}.${column.v} and its type before setting any default or constraint.`);
      continue;
    }
    const target = `ALTER TABLE ${matches(ts,2,'IF','EXISTS') ? 'IF EXISTS ' : ''}${ts[start-1]?.k === 'ONLY' ? 'ONLY ' : ''}${name}`;
    patches.push(`${target} ADD COLUMN ${column.v} ${type};`);
    if (value) patches.push(`${target} ALTER COLUMN ${column.v} SET DEFAULT ${value};`);
    patches.push(`-- Backfill ${column.v} by primary-key range in committed batches. Validate before cutover.`);
    if (nn) patches.push(`SELECT count(*) AS remaining FROM ${name} WHERE ${column.v} IS NULL;`,
      `-- After validation only: ${target} ALTER COLUMN ${column.v} SET NOT NULL;`);
  }
  return name;
}

function writes(ts, add, patches, lock) {
  let target = '';
  // A WHERE in a subquery or a sibling CTE cannot constrain an outer write.
  for (let i = 0; i < ts.length; i++) {
    const { k, depth } = ts[i];
    if (k !== 'UPDATE' && k !== 'DELETE') continue;
    if (k === 'DELETE' && ts[i+1]?.k !== 'FROM') continue;
    if (k === 'UPDATE' && ['FOR','KEY','DO','ON','OF'].includes(ts[i-1]?.k)) continue;
    let at = i + (k === 'UPDATE' ? 1 : 2);
    if (ts[at]?.k === 'ONLY') at++;
    const { name, after } = readName(ts, at);
    if (!name) continue;
    let hasWhere = false, set = false;
    for (let j = after; j < ts.length && ts[j].depth >= depth; j++) {
      if (ts[j].depth !== depth) continue;
      if (ts[j].k === 'SET') set = true;
      if (ts[j].k === 'RETURNING') break;
      if (ts[j].k === 'WHERE') { hasWhere = true; break; }
    }
    if (k === 'UPDATE' && !set) continue;
    target ||= name;
    lock('ROW EXCLUSIVE');
    if (!hasWhere) {
      add(`PG-${k}-NO-WHERE`, 'data-safety', 75, `${k} without WHERE`, `${k} targets all qualifying rows on ${name}.`,
        'A missing predicate can change an entire relation.', 'Select the intended keys first, then batch by primary key.');
      patches.push(`-- ${k} withheld. Replace FALSE with a reviewed predicate and inspect keys first.`,
        `SELECT * FROM ${name} WHERE FALSE LIMIT 100;`);
    }
  }
  return target;
}

function diagnostics(metrics, log, add, patches) {
  const m = metrics;
  if (m.hasSeqScan) {
    const large = m.scannedRows >= 100000;
    const scan = m.seqScans.find(s => s.scanned === m.scannedRows);
    add(large ? 'PG-LARGE-SEQ-SCAN' : 'PG-SEQ-SCAN', 'query-plan', large ? 28 : 6,
      large ? 'High-volume sequential scan' : 'Sequential scan',
      `${scan.table} · ${fmt(scan.scanned)} ${scan.estimated ? 'estimated' : 'observed'} rows including filters and loops.`,
      'A low-selectivity scan may be appropriate. Selective queries can pay for unrelated rows.',
      'Check filter selectivity, refresh statistics and compare an index on the predicate columns.');
    patches.push('-- Compare plans with current statistics. Choose index keys from the actual filter.');
  }
  if (m.storageReadRequests >= 100) {
    add('YB-STORAGE-READ-AMPLIFICATION', 'distributed-read', 20, 'Storage read amplification',
      `${fmt(m.storageReadRequests)} Storage Read Requests (review threshold 100).`,
      'Repeated storage RPCs can dominate distributed execution.', 'Check pushdown and INCLUDE columns. Compare EXPLAIN (ANALYZE, DIST) on staging.');
    patches.push('-- YSQL: compare Storage Read Requests before and after a covering index with EXPLAIN (ANALYZE, DIST).');
  }
  if (m.hasDiskSort) {
    add('PG-DISK-SORT', 'query-plan', 18, 'External sort spilled to disk',
      `Sort Method: external merge · ${fmt(m.diskSortKb)} kB disk.`,
      'Temporary I/O can amplify tail latency.', 'Test an ordered index or a session-local work_mem change with a concurrency budget.');
    patches.push('SHOW work_mem;', '-- Prefer index order. Budget memory per sort and worker before increasing work_mem.');
  }
  if (m.hasNestedLoop) {
    add('YB-NESTED-LOOP-FANOUT', 'distributed-read', m.maxLoops >= 100 || m.storageReadRequests >= 100 ? 19 : 6,
      'Possible cross-tablet fan-out', `Nested Loop · peak loops ${fmt(m.maxLoops)}.`,
      'A remote inner probe per outer row can multiply RPCs. A loop alone does not prove tablet crossings.',
      'Inspect inner index keys and RPC counts. Compare a YSQL batched nested loop or hash join.');
    patches.push('-- YSQL: inspect the inner join key and compare batched probes against a hash join.');
  }
  const conflict = /(?:^[ \t]*|\b(?:ERROR|SQLSTATE|code)\b[\s:=\[\]()'"-]*)40001\b/im;
  if (conflict.test(log) || /\bserialization_failure\b|could not serialize access|read[- ]restart|restart read required|serialization (?:failure|conflict)/i.test(log)) {
    add('YB-40001-RETRY', 'transaction', 34, 'Retryable serialization conflict',
      'SQLSTATE 40001 or read restart reported.', 'Replaying just the last statement can violate transaction assumptions.',
      'Roll back and retry the entire idempotent transaction with bounded exponential backoff and jitter.');
    patches.push('-- On SQLSTATE 40001, roll back. Retry the full transaction with jitter and a strict attempt limit.');
  }
  if (/idle[- ]in[- ]transaction/i.test(log)) {
    add('PG-IDLE-IN-TRANSACTION', 'transaction', 24, 'Stale transaction snapshot',
      'An idle-in-transaction session is reported.', 'An old snapshot can hold back PostgreSQL vacuum cleanup.',
      'Review the owner and xact_start. End stale work through the application and set a role-specific timeout.');
    patches.push("SELECT pid, xact_start, backend_xmin FROM pg_stat_activity WHERE state = 'idle in transaction' ORDER BY xact_start;");
  }
  const ages = [...log.matchAll(/\bage\((?:rel|dat)frozenxid\)\s*[:=]\s*([\d,]+)/gi)]
    .map(match => Number(match[1].replaceAll(',', '')));
  if (/wraparound|freeze horizon/i.test(log) || ages.some(age => age >= 200000000)) {
    add('PG-XID-WRAPAROUND', 'maintenance', 38, 'PostgreSQL XID age pressure',
      ages.length ? `Reported XID age up to ${fmt(Math.max(...ages))}. Check the configured freeze limit.` : 'Diagnostics mention the freeze horizon or wraparound.',
      'Old unfrozen transactions can eventually stop writes.',
      'Check XID age and blockers. Plan a PostgreSQL VACUUM outside a transaction. YSQL storage uses compaction.');
    patches.push('SELECT datname, age(datfrozenxid) FROM pg_database ORDER BY 2 DESC;',
      '-- PostgreSQL only: review blockers and available I/O before scheduling VACUUM (FREEZE, VERBOSE).');
  }
  if (/yb_(?:read_from_followers|follower_reads)\s*(?:=|:|is)\s*(?:false|off)|leader_preference\s*(?:=|:)\s*misplaced/i.test(log)) {
    add('YB-GEO-PLACEMENT', 'distributed-read', 23, 'Check replica locality',
      'Follower reads are disabled or the tablespace leader preference is misplaced.',
      'Leader-bound traffic can cross regions even when a local replica is healthy.',
      'Check placement and the staleness budget. Only allow follower reads for eligible read-only traffic.');
    patches.push('SELECT spcname, spcoptions FROM pg_tablespace;', '-- YSQL only. Confirm the staleness budget before using a read-only follower transaction.',
      'BEGIN READ ONLY;', 'SET LOCAL yb_read_from_followers = true;', 'SHOW yb_follower_read_staleness_ms;', 'ROLLBACK;');
  }
}

/** Static triage. No SQL is executed and no catalog is assumed. */
export function analyzePostgresWorkload({ sql = '', explain = '', serviceName = 'postgres-service' } = {}) {
  sql = String(sql ?? '');
  const plan = typeof explain === 'string' ? explain : JSON.stringify(explain);
  const { statements, issues, visible } = tokenizeStatements(sql);
  const looksLikePlan = /Seq Scan on|Storage (?:(?:Table|Index) )?Read Requests:|Sort Method:|\(actual (?:time|rows)=|Nested Loop/i.test(visible);
  const metrics = parseExplainMetrics(plan || (looksLikePlan ? visible : ''));
  const findings = [], patches = [], foreignKeys = [], indexes = [], predicates = [], seenLocks = new Set();
  let tableName = '', inTransaction = false;
  const lock = level => seenLocks.add(level);
  const add = (id, category, weight, title, evidence, impact, recommendation) => {
    findings.push({ id, category, weight, title, evidence, impact, recommendation,
      severity: weight >= 35 ? 'critical' : weight >= 20 ? 'high' : weight >= 10 ? 'medium' : 'low' });
  };
  for (const ts of statements) {
    let table = '';
    const top = ts.filter(t => t.depth === 0);
    if (starts(ts,'BEGIN') || starts(ts,'START','TRANSACTION')) inTransaction = true;
    if (['COMMIT','ROLLBACK','END'].includes(ts[0].k)) inTransaction = false;
    if (starts(ts,'CREATE','INDEX') || starts(ts,'CREATE','UNIQUE','INDEX')) {
      table = indexBuild(sql, ts, add, patches, indexes, lock, inTransaction);
    } else if (starts(ts, 'ALTER','TABLE')) {
      table = alter(sql, ts, add, patches, lock);
    } else if (starts(ts,'CREATE','TABLE') || starts(ts,'CREATE','TEMP','TABLE') || starts(ts,'CREATE','UNLOGGED','TABLE')) {
      table = readName(ts, skipIf(ts, ts[1].k === 'TABLE' ? 2 : 3)).name;
      tableDefinition(ts, table, add, patches, foreignKeys, indexes);
    } else {
      table = writes(ts, add, patches, lock);
      const analyze = ts.findIndex(t=>t.k==='ANALYZE' || t.k==='ANALYSE');
      const executes = analyze >= 0 && !['OFF','FALSE','0'].includes(ts[analyze+1]?.k);
      if (starts(ts,'EXPLAIN') && executes && (table || top.some(t=>t.k==='INSERT' || t.k==='MERGE'))) {
        add('PG-EXPLAIN-WRITE', 'data-safety', 45, 'EXPLAIN ANALYZE executes writes',
          'This plan request includes a data modification.', 'Executing the statement can change persistent data.',
          'Use plain EXPLAIN first. Collect actual metrics only in a disposable staging database.');
        patches.push('-- Omit ANALYZE to inspect the estimated plan without executing a write.');
      }
      const full = starts(ts,'VACUUM') && ts.some(t => t.k === 'FULL');
      if (starts(ts,'VACUUM') && !full) lock('SHARE UPDATE EXCLUSIVE');
      if (full || starts(ts,'TRUNCATE') || starts(ts,'DROP','TABLE')) {
        lock('ACCESS EXCLUSIVE');
        add('PG-EXCLUSIVE-OPERATION','lock-contention',full ? 38 : 80,
          full ? 'Full vacuum blocks access' : 'Destructive table operation',
          full ? 'VACUUM FULL rewrites the table.' : 'An entire table is affected.',
          'ACCESS EXCLUSIVE conflicts with reads and writes.', 'Plan a separate maintenance window with a recovery plan.');
        patches.push('-- Exclusive operation withheld. Verify the maintenance window and recovery plan.');
      }
      if (starts(ts,'INSERT')) lock('ROW EXCLUSIVE');
      if (top.some(t => t.k === 'SELECT')) {
        lock(top.some((_,i) => matches(top,i,'FOR','UPDATE') || matches(top,i,'FOR','NO','KEY','UPDATE')
          || matches(top,i,'FOR','SHARE') || matches(top,i,'FOR','KEY','SHARE')) ? 'ROW SHARE' : 'ACCESS SHARE');
        const from = top.findIndex(t => t.k === 'FROM');
        if (from >= 0) {
          const source = readName(top, from+1);
          table ||= source.name;
          const where = source.after;
          if (source.name && matches(top,where,'WHERE') && isIdentifier(top[where+1]) && top[where+2]?.k === '=') {
            predicates.push({ table: source.name, col: top[where+1] });
          }
        }
      }
    }
    tableName ||= table;
  }
  for (const { table, cols } of foreignKeys) {
    if (indexes.some(idx => idx.table === table && cols.every((c,i) => describe(c) === idx.keys[i]))) continue;
    const names = cols.map(c => c.v).join(', ');
    add('PG-UNINDEXED-FK', 'indexing', 20, 'Foreign key index missing from input',
      `No leading index on ${table} (${names}) in the supplied DDL.`, 'Parent updates and deletes may scan the child table.',
      'Check existing indexes before creating a referencing-side index.');
    patches.push(`CREATE INDEX CONCURRENTLY ON ${table} (${names});`);
  }
  const logs = visible.split(/\r?\n/).filter(line => /^\s*(?:error|warning|sqlstate|40001|read[- ]restart|restart read)/i.test(line));
  diagnostics(metrics, [plan, ...logs].join('\n'), add, patches);
  for (const {table,col} of predicates) {
    if (metrics.seqScans.some(scan => scan.scanned >= 100000 && (scan.table === table || table.endsWith('.' + scan.table)))
        && !indexes.some(idx=>idx.table === table && idx.keys[0] === describe(col))) {
      patches.push('-- Candidate only. Confirm selectivity and check for equivalent indexes.',
        `CREATE INDEX CONCURRENTLY ON ${table} (${col.v});`);
    }
  }
  const warnings = [...issues, ...metrics.warnings];
  for (const warning of warnings) add('INPUT-INCOMPLETE', 'syntax', 15, 'Review incomplete input', warning,
    'Some hazards may be hidden.', 'Check delimiters and paste complete SQL or EXPLAIN output.');
  const riskScore = Math.min(100, findings.reduce((sum, f) => sum + f.weight, 0));
  const severity = riskScore >= 70 ? 'CRITICAL' : riskScore >= 40 ? 'HIGH' : riskScore >= 15 ? 'MEDIUM' : 'LOW';
  const safeSqlPatch = issues.length ? '-- Repair SQL syntax before generating a migration.' : [
    '-- Review on staging. Run online builds separately, outside BEGIN.',
    "SET lock_timeout = '2s';", ...patches, ...(!findings.length ? ['-- No known rule matched. Verify against the actual catalog.'] : []),
    'RESET lock_timeout;'
  ].join('\n');
  tableName ||= metrics.seqScanTable || 'workload';
  const lockLevels = locks.filter(l => seenLocks.has(l));
  const report = { serviceName, tableName, riskScore, severity, findingsCount: findings.length, findings,
    lockLevel: lockLevels.at(-1) || 'UNDETERMINED', lockLevels, explainMetrics: metrics, safeSqlPatch,
    summary: `${findings.length} static findings on ${tableName} · ${severity} ${riskScore}/100`,
    inputChecksum: checksum({ sql, explain }) };
  return { ...report, checksum: checksum(report) };
}
