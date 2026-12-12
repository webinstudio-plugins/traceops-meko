const num = n => Math.max(0, Number.isFinite(Number(n)) ? Number(n) : 0);
const diskKb = (n, unit) => num(n) * ({ gb: 1048576, mb: 1024, kb: 1, b: 1 / 1024 }[unit?.toLowerCase()] || 1);

export function parseExplainMetrics(explain = '') {
  const text = typeof explain === 'string' ? explain.trim() : JSON.stringify(explain ?? '');
  const m = {
    planSource: text ? 'text' : 'none', hasSeqScan: false, seqScanTable: null, seqScans: [],
    actualRows: 0, executionTimeMs: null, sharedBuffersRead: 0, sharedBuffersHit: 0, storageReadRequests: 0,
    hasNestedLoop: false, maxLoops: 0, diskSortKb: 0, hasDiskSort: false, warnings: []
  };
  let headerReads = null, nodeReads = 0, buffers = false, estimate = 0, hasActual = false;
  function node({ type, relation, actual, rows, loops, removed }) {
    const count = num(loops ?? 1);
    if (actual != null) {
      hasActual = true;
      m.actualRows = Math.max(m.actualRows, num(actual));
    }
    estimate = Math.max(estimate, num(rows));
    m.maxLoops = Math.max(m.maxLoops, count);
    if (/nested loop/i.test(type)) m.hasNestedLoop = true;
    if (/^(?:parallel )?(?:yb )?seq scan$/i.test(type)) {
      m.hasSeqScan = true;
      const scan = { table: relation || 'unknown', rows: num(actual ?? rows), loops: count, removed: num(removed),
        estimated: actual == null };
      m.seqScans.push(scan);
      return scan;
    }
  }
  function setBuffers(hit, read) {
    // EXPLAIN's parent buffers include children. Use the first reported node.
    if (buffers || (hit == null && read == null)) return;
    m.sharedBuffersHit = num(hit);
    m.sharedBuffersRead = num(read);
    buffers = true;
  }
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const json = JSON.parse(text);
      const root = Array.isArray(json) ? json[0] : json;
      if (!(root?.Plan || root?.['Node Type'])) throw Error('No plan');
      m.planSource = 'json';
      if (root['Execution Time'] != null) m.executionTimeMs = num(root['Execution Time']);
      if (root['Storage Read Requests'] != null) headerReads = num(root['Storage Read Requests']);
      const pending = [root.Plan || root];
      while (pending.length) {
        const p = pending.pop();
        if (!p || typeof p['Node Type'] !== 'string') throw Error('No node type');
        node({ type: p['Node Type'], relation: p['Relation Name'], actual: p['Actual Rows'],
          rows: p['Plan Rows'], loops: p['Actual Loops'], removed: p['Rows Removed by Filter'] });
        setBuffers(p['Shared Hit Blocks'], p['Shared Read Blocks']);
        nodeReads += num(p['Storage Read Requests'] ??
          (num(p['Storage Table Read Requests']) + num(p['Storage Index Read Requests']))) * num(p['Actual Loops'] ?? 1);
        if (/external/i.test(p['Sort Method']) || p['Sort Space Type'] === 'Disk') {
          m.hasDiskSort = true;
          m.diskSortKb += num(p['Sort Space Used']);
        }
        if (Array.isArray(p.Plans)) for (let i = p.Plans.length - 1; i >= 0; i--) pending.push(p.Plans[i]);
      }
    } catch {
      m.planSource = 'invalid';
      m.warnings.push('Malformed EXPLAIN JSON or missing Plan node');
    }
  } else if (text) {
    let currentScan, loops = 1;
    const unwrapped = text.replace(/\r?\n\s*\((?=actual\s|cost=|never executed)/gi, ' (');
    for (const line of unwrapped.split(/\r?\n/)) {
      const scan = line.match(/\b(?:Parallel\s+)?(?:YB\s+)?Seq Scan on\s+((?:"(?:[^"]|"")*"|[\w$]+)(?:\.(?:"(?:[^"]|"")*"|[\w$]+))*)/i);
      const nested = /\b(?:YB Batched )?Nested Loop\b/i.test(line);
      const actual = line.match(/\(actual\s+(?:time=[\d.e+-]+\.\.[\d.e+-]+\s+)?rows=([\d.]+)(?:\s+loops=(\d+))?/i);
      if (scan || nested || actual || /\(cost=|->\s+|^\s*(?:Index (?:Only )?Scan|Sort|Hash Join|Limit)\b/i.test(line)) {
        loops = /\(never executed\)/i.test(line) ? 0 : num(actual?.[2] ?? 1);
        currentScan = node({ type: scan ? 'Seq Scan' : nested ? 'Nested Loop' : '', relation: scan?.[1],
          actual: actual?.[1], rows: line.match(/\brows=([\d.]+)/i)?.[1], loops });
      }
      const removed = line.match(/Rows Removed by Filter:\s*([\d.]+)/i);
      if (removed && currentScan) currentScan.removed = num(removed[1]);
      const shared = line.match(/Buffers:\s*shared\s+([^,]+)/i)?.[1];
      if (shared) setBuffers(shared.match(/\bhit=(\d+)/i)?.[1], shared.match(/\bread=(\d+)/i)?.[1]);
      const reads = line.match(/\bStorage (?:(Table|Index) )?Read Requests:\s*([\d.]+)/i);
      if (reads) {
        if (reads[1]) nodeReads += num(reads[2]) * loops;
        else headerReads = num(reads[2]);
      }
      const sort = line.match(/Sort Method:\s*external\s+(?:merge|sort)(?:\s+Disk:\s*([\d.]+)\s*([kmg]?B))?/i);
      if (sort) { m.hasDiskSort = true; m.diskSortKb += diskKb(sort[1], sort[2]); }
      const duration = line.match(/Execution Time:\s*([\d.]+)\s*ms/i);
      if (duration) m.executionTimeMs = num(duration[1]);
    }
  }
  for (const scan of m.seqScans) scan.scanned = (scan.rows + scan.removed) * scan.loops;
  const largest = m.seqScans.reduce((a,b) => a?.scanned > b.scanned ? a : b, null);
  m.seqScanTable = largest?.table || null;
  m.scannedRows = largest?.scanned || 0;
  m.estimatedOnly = !hasActual && estimate > 0;
  m.planRows = estimate;
  m.storageReadRequests = headerReads ?? nodeReads;
  return m;
}
