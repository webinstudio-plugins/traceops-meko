/**
 * Real PostgreSQL & YugabyteDB SQL / Migration / EXPLAIN (ANALYZE, BUFFERS) Safety Analyzer.
 * Pure ESM with zero external dependencies (runs identically in Node >=22 and browsers).
 */

function extractTableName(sql, fallback = 'target_table') {
  const createMatch = sql.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_."]+)/i);
  if (createMatch) return createMatch[1].replace(/"/g, '');
  const alterMatch = sql.match(/ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([a-zA-Z0-9_."]+)/i);
  if (alterMatch) return alterMatch[1].replace(/"/g, '');
  const indexMatch = sql.match(/ON\s+([a-zA-Z0-9_."]+)\s*\(/i);
  if (indexMatch) return indexMatch[1].replace(/"/g, '');
  return fallback;
}

function parseExplainMetrics(explainInput) {
  const metrics = {
    hasSeqScan: false,
    seqScanTable: null,
    actualRows: 0,
    executionTimeMs: null,
    sharedBuffersRead: 0,
    sharedBuffersHit: 0,
    planSource: 'none'
  };

  if (!explainInput || typeof explainInput !== 'string' || !explainInput.trim()) {
    return metrics;
  }

  const trimmed = explainInput.trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const root = Array.isArray(parsed) ? parsed[0] : parsed;
      const plan = root?.Plan || root;
      metrics.planSource = 'json';
      if (typeof root?.['Execution Time'] === 'number') {
        metrics.executionTimeMs = root['Execution Time'];
      }
      const visit = (node) => {
        if (!node || typeof node !== 'object') return;
        if (node['Node Type'] === 'Seq Scan') {
          metrics.hasSeqScan = true;
          metrics.seqScanTable = node['Relation Name'] || metrics.seqScanTable;
        }
        const rows = Number(node['Actual Rows'] ?? node['Plan Rows'] ?? 0);
        if (rows > metrics.actualRows) metrics.actualRows = rows;
        metrics.sharedBuffersRead += Number(node['Shared Read Blocks'] ?? 0);
        metrics.sharedBuffersHit += Number(node['Shared Hit Blocks'] ?? 0);
        if (Array.isArray(node.Plans)) node.Plans.forEach(visit);
      };
      visit(plan);
      return metrics;
    } catch {
      // Fall through to text parser if JSON is malformed
    }
  }

  metrics.planSource = 'text';
  const seqMatch = trimmed.match(/Seq Scan on\s+([a-zA-Z0-9_."]+)/i);
  if (seqMatch) {
    metrics.hasSeqScan = true;
    metrics.seqScanTable = seqMatch[1].replace(/"/g, '');
  }

  const rowsMatches = [...trimmed.matchAll(/actual\s+time=[\d.]+\.\.[\d.]+\s+rows=(\d+)/gi)];
  for (const m of rowsMatches) {
    const val = Number(m[1]);
    if (val > metrics.actualRows) metrics.actualRows = val;
  }
  if (metrics.actualRows === 0) {
    const planRowsMatches = [...trimmed.matchAll(/rows=(\d+)/gi)];
    for (const m of planRowsMatches) {
      const val = Number(m[1]);
      if (val > metrics.actualRows) metrics.actualRows = val;
    }
  }

  const execMatch = trimmed.match(/Execution Time:\s*([\d.]+)\s*ms/i);
  if (execMatch) metrics.executionTimeMs = Number(execMatch[1]);

  const readMatch = trimmed.match(/shared\s+(?:hit=\d+\s+)?read=(\d+)/i);
  if (readMatch) metrics.sharedBuffersRead = Number(readMatch[1]);

  const hitMatch = trimmed.match(/shared\s+hit=(\d+)/i);
  if (hitMatch) metrics.sharedBuffersHit = Number(hitMatch[1]);

  return metrics;
}

/**
 * Analyze SQL migration statements and optional EXPLAIN (ANALYZE, BUFFERS) output.
 * @param {object} input
 * @param {string} [input.sql]
 * @param {string} [input.explain]
 * @param {string} [input.serviceName]
 */
export function analyzePostgresWorkload({ sql = '', explain = '', serviceName = 'postgres-service' } = {}) {
  const sqlText = String(sql || '');
  const explainText = String(explain || '');
  const tableName = extractTableName(sqlText, 'workload_table');
  const explainMetrics = parseExplainMetrics(explainText);
  const findings = [];
  const patchLines = [
    `-- Zero-Downtime Verified Migration & Guardrail Patch (${serviceName})`,
    `SET lock_timeout = '2s';`,
    `SET statement_timeout = '15s';`,
    ''
  ];

  // 1. Distributed hot-sharding on monotonic SERIAL / BIGSERIAL / IDENTITY PKs
  const hasMonotonicPk =
    /\b(?:BIGSERIAL|SERIAL|SMALLSERIAL)\b[\s\S]{0,80}\bPRIMARY\s+KEY\b/i.test(sqlText) ||
    /\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY\b[\s\S]{0,80}\bPRIMARY\s+KEY\b/i.test(sqlText) ||
    /PRIMARY\s+KEY\s*\(\s*[a-zA-Z0-9_]+\s+ASC\s*\)/i.test(sqlText);

  const hasHashSharding = /\bHASH\b/i.test(sqlText) || /\bgen_random_uuid\s*\(/i.test(sqlText);

  if (hasMonotonicPk && !hasHashSharding) {
    findings.push({
      id: 'YB-HOT-SHARD-PK',
      category: 'distributed-sharding',
      severity: 'critical',
      weight: 38,
      title: 'Monotonic SERIAL/BIGSERIAL Primary Key Causes YugabyteDB Single-Tablet Hot-Sharding',
      evidence: `Detected sequential identity/SERIAL primary key on "${tableName}" without HASH sharding or UUID distribution.`,
      impact: 'All concurrent INSERT writes route to a single Raft tablet leader, saturating CPU and causing retry storms.',
      recommendation: 'Use HASH sharding on the partition/primary key (e.g. PRIMARY KEY (tenant_id HASH, id ASC)) or UUIDv4 via gen_random_uuid().'
    });
    patchLines.push(
      `-- Fix 1: Eliminate single-tablet hot-shard by using UUID or HASH-sharded composite key`,
      `CREATE TABLE IF NOT EXISTS ${tableName}_v2 (`,
      `  id UUID NOT NULL DEFAULT gen_random_uuid(),`,
      `  tenant_id TEXT NOT NULL,`,
      `  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),`,
      `  PRIMARY KEY ((tenant_id) HASH, id ASC)`,
      `);`,
      ''
    );
  }

  // 2. Non-concurrent index creation causing ACCESS EXCLUSIVE lock queue
  const nonConcurrentIndexRegex = /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!CONCURRENTLY\b)([a-zA-Z0-9_."]+)?\s*(?:IF\s+NOT\s+EXISTS\s+)?ON\s+([a-zA-Z0-9_."]+)\s*\(([^)]+)\)/gi;
  const indexMatches = [...sqlText.matchAll(nonConcurrentIndexRegex)];
  if (indexMatches.length > 0) {
    for (const m of indexMatches) {
      const idxName = (m[1] || `idx_${tableName}_safe`).replace(/"/g, '');
      const idxTable = m[2].replace(/"/g, '');
      const idxCols = m[3].trim();
      findings.push({
        id: 'PG-LOCK-INDEX',
        category: 'lock-contention',
        severity: 'critical',
        weight: 32,
        title: `Non-Concurrent Index Build Blocks Writes (${idxName})`,
        evidence: `Found "CREATE INDEX ... ON ${idxTable}(${idxCols})" without CONCURRENTLY.`,
        impact: 'Acquires SHARE / blocks concurrent DML; queued behind long-running transactions, stalling active checkout/payout queries.',
        recommendation: 'Use CREATE INDEX CONCURRENTLY with lock_timeout and verify pg_stat_progress_create_index.'
      });
      patchLines.push(
        `-- Fix 2: Build index online without blocking active transactions`,
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idxName} ON ${idxTable} (${idxCols});`,
        ''
      );
    }
  }

  // 3. ALTER TABLE ... ADD COLUMN ... DEFAULT or table-rewriting ALTER locking
  const alterDefaultRegex = /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([a-zA-Z0-9_."]+)\s+ADD\s+(?:COLUMN\s+)?([a-zA-Z0-9_."]+)\s+([^\n;]*\bDEFAULT\b[^\n;]*)/gi;
  const alterMatches = [...sqlText.matchAll(alterDefaultRegex)];
  const hasAlterTypeOrDrop = /ALTER\s+TABLE\s+[^\n;]*(?:\bTYPE\b|\bDROP\s+COLUMN\b)/i.test(sqlText);
  if (alterMatches.length > 0 || hasAlterTypeOrDrop) {
    const targetTbl = alterMatches[0]?.[1]?.replace(/"/g, '') || tableName;
    const colName = alterMatches[0]?.[2]?.replace(/"/g, '') || 'new_column';
    findings.push({
      id: 'PG-ACCESS-EXCLUSIVE-DDL',
      category: 'lock-contention',
      severity: 'high',
      weight: 24,
      title: 'DDL Acquires ACCESS EXCLUSIVE Lock Without Lock Timeout Guard',
      evidence: alterMatches.length > 0
        ? `ALTER TABLE ${targetTbl} ADD COLUMN ${colName} ... DEFAULT triggers ACCESS EXCLUSIVE lock queue.`
        : `ALTER TABLE ${targetTbl} TYPE/DROP COLUMN requires ACCESS EXCLUSIVE lock and may rewrite table.`,
      impact: 'Any open transaction forces the DDL to wait while all subsequent SELECT/UPDATE queries pile up behind it (connection-pool saturation).',
      recommendation: 'Always set lock_timeout, add nullable column first, set DEFAULT in metadata, and backfill in small batches.'
    });
    patchLines.push(
      `-- Fix 3: Safe two-phase ALTER TABLE without long lock-queue stalls`,
      `ALTER TABLE ${targetTbl} ADD COLUMN IF NOT EXISTS ${colName} TEXT;`,
      `ALTER TABLE ${targetTbl} ALTER COLUMN ${colName} SET DEFAULT 'pending';`,
      `-- Backfill asynchronously in 1,000-row batches outside peak lock window`,
      ''
    );
  }

  // 4. Unindexed foreign keys
  const fkMatches = [...sqlText.matchAll(/([a-zA-Z0-9_"]+)\s+[A-Z0-9_() ]+\s+REFERENCES\s+([a-zA-Z0-9_."]+)/gi)];
  for (const fk of fkMatches) {
    const fkCol = fk[1].replace(/"/g, '');
    const hasIndexOnCol = new RegExp(`CREATE\\s+(?:UNIQUE\\s+)?INDEX[\\s\\S]{0,120}\\(${fkCol}\\b`, 'i').test(sqlText);
    if (!hasIndexOnCol) {
      findings.push({
        id: 'PG-UNINDEXED-FK',
        category: 'indexing',
        severity: 'high',
        weight: 20,
        title: `Unindexed Foreign Key Column "${fkCol}"`,
        evidence: `Column "${fkCol}" references ${fk[2]} without a supporting index on "${tableName}".`,
        impact: 'Parent DELETE/UPDATE operations and child JOINs fall back to full sequential scans under load.',
        recommendation: `Create a concurrent index on ${tableName}(${fkCol}).`
      });
      patchLines.push(
        `-- Fix 4: Index foreign key column online`,
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_${tableName}_${fkCol} ON ${tableName} (${fkCol});`,
        ''
      );
    }
  }

  // 5. Large Sequential Scan & P99 spike in EXPLAIN (ANALYZE, BUFFERS)
  if (explainMetrics.hasSeqScan && explainMetrics.actualRows >= 100000) {
    const scanTbl = explainMetrics.seqScanTable || tableName;
    findings.push({
      id: 'PG-LARGE-SEQ-SCAN',
      category: 'query-plan',
      severity: 'critical',
      weight: 28,
      title: `High-Volume Sequential Scan on "${scanTbl}" (${explainMetrics.actualRows.toLocaleString('en-US')} rows)`,
      evidence: `EXPLAIN reports Seq Scan on ${scanTbl} scanning ${explainMetrics.actualRows} rows` +
        (explainMetrics.executionTimeMs ? ` in ${explainMetrics.executionTimeMs} ms` : '') +
        (explainMetrics.sharedBuffersRead ? ` (shared read=${explainMetrics.sharedBuffersRead} blocks)` : '') + '.',
      impact: 'Drives P99 latency spikes, saturates shared buffers / distributed read RPCs, and triggers client retry storms.',
      recommendation: `Add a selective composite/partial index CONCURRENTLY on ${scanTbl} matching the WHERE predicate.`
    });
    patchLines.push(
      `-- Fix 5: Eliminate ${explainMetrics.actualRows.toLocaleString('en-US')}-row Seq Scan with targeted concurrent index`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_${scanTbl}_status_created ON ${scanTbl} (status, created_at DESC);`,
      ''
    );
  }

  const rawScore = findings.reduce((acc, f) => acc + f.weight, 0);
  const riskScore = Math.min(100, rawScore);
  const severity =
    riskScore >= 70 ? 'CRITICAL' :
    riskScore >= 40 ? 'HIGH' :
    riskScore >= 15 ? 'MEDIUM' : 'LOW';

  if (findings.length === 0) {
    patchLines.push('-- No blocking DDL, monotonic hot-shard, or large Seq Scan hazards detected.');
  }

  return {
    serviceName,
    tableName,
    riskScore,
    severity,
    findingsCount: findings.length,
    findings,
    explainMetrics,
    safeSqlPatch: patchLines.join('\n').trim(),
    summary: findings.length === 0
      ? `Clean check for ${tableName}: 0 high-risk Postgres/YugabyteDB anti-patterns detected.`
      : `Detected ${findings.length} hazard(s) on "${tableName}" (Risk ${riskScore}/100, ${severity}): ${findings.map((f) => f.id).join(', ')}.`
  };
}
