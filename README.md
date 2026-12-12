# TraceOps v2.0 — Self-Learning PostgreSQL & YugabyteDB Incident War-Room (Meko Shared Memory)

**ContextCon: Remember Everything (YugabyteDB / Meko)** entry built with **Node.js `>= 22`**, **zero external runtime npm dependencies**, a **`$0` 24/7 GitHub Pages War-Room**, and a **real `yugabyte/meko` Streamable HTTP JSON-RPC 2.0 MCP client** verified in CI against the official `meko-v1.20261210.0` binary.

- **Live Interactive War-Room (GitHub Pages):** [https://webinstudio-plugins.github.io/traceops-meko/](https://webinstudio-plugins.github.io/traceops-meko/)
- **Live Demo Video (YouTube):** [https://youtu.be/pBgzJre8eAk](https://youtu.be/pBgzJre8eAk)
- **GitHub Repository:** [https://github.com/webinstudio-plugins/traceops-meko](https://github.com/webinstudio-plugins/traceops-meko)

![TraceOps v2.0 Incident War-Room & Causal Decision Trace Graph](./assets/01_war_room_decision_graph.png)

---

## Core Thesis & Architecture

Most multi-agent SRE responders start every outage with amnesia — repeating dead-end hypotheses, wasting context tokens, and missing cross-service database patterns. **TraceOps v2.0** pairs a 3-agent SRE workflow (`Triage Agent` → `Patch & Verify Agent` → `Postmortem & Guardrail Agent`) with **Meko Shared Memory**, explicit **Rejected Decision Traces**, a **Human-in-the-Loop `memory_promote` Gate**, and a static **PostgreSQL / YugabyteDB YSQL + `EXPLAIN (ANALYZE, BUFFERS)` safety analyzer**.

```text
+-----------------------------------------------------------------------------+
|                    TraceOps v2.0 War-Room UI (docs/ + server.mjs)           |
|  1. Incident War-Room & SVG Trace Graph |  2. Meko Shared Memory & MCP Wire |
|  3. Live SQL & EXPLAIN Safety Analyzer  |  4. 3-Pair Benchmark & Checksum   |
+--------------------------------------+--------------------------------------+
                                       | REST (/api/*) or Identical Browser Engine
+--------------------------------------v--------------------------------------+
|                3-Agent Self-Learning Orchestrator (src/orchestrator.mjs)    |
|  [Triage Agent] ---> [Patch & Verify Agent] ---> [Postmortem & Guardrail]   |
|         |                      |                           |                |
|         +---------- PostgreSQL & YugabyteDB YSQL Analyzer -+                |
|                     (src/pg-analyzer.mjs & src/explain.mjs)                 |
+--------------------------------------+--------------------------------------+
                                       | Streamable HTTP JSON-RPC 2.0 + SSE
+--------------------------------------v--------------------------------------+
|              14-Tool Meko MCP Client & Protocol Mirror (src/meko-client.mjs)|
|  datapack_* | conversation_* | memory_add/search/promote | artifact_put/get |
|  knowledgebase_search | context_search | track_token_usage                  |
+-----------------------------------------------------------------------------+
```

### Honest Mode & Verification Scope
- **Deterministic Local Meko Protocol Mirror (GitHub Pages / default local mode):** Runs the exact 11 shared ES modules (`src/` byte-identical with `docs/lib/`) directly in the browser or local Node server with zero external credentials or live database execution.
- **Live Meko MCP Server (`MEKO_MCP_URL`):** Connects over Streamable HTTP JSON-RPC 2.0 (+ SSE parsing, fail-closed error handling, digest-verified `artifact_get`) to Meko Cloud (`https://mcp.mekodata.ai/mcp`) or a local `yugabyte/meko` binary (`http://127.0.0.1:7777/mcp`). Our GitHub Actions workflow (`TraceOps CI`) downloads the pinned official `meko-v1.20261210.0` Linux binary (SHA-256 verified) and exercises real private isolation, `memory_promote`, and warm recall end-to-end.
- **Integrity Checksums:** Exported handoff and SQL analysis packets carry a deterministic **SHA-256 integrity checksum** over canonical JSON to detect payload tampering. It verifies content integrity only and is not a digital signature or proof of issuer.

---

## Deterministic 3-Pair Cold-Start vs Warm-Recall Benchmark

All three pairs are reproducible deterministic protocol benchmark traces (`node scripts/benchmark.mjs --approve-fixtures`) measuring exact `track_token_usage`, resolution steps, and repeated dead ends when human review promotes rejected + verified traces via `memory_promote`:

| Pair | Incident Scenario | Cold Start Tokens | Withheld Promotion | Pruning Off | Warm Recall (`memory_promote`) | Savings | Steps | Dead Ends |
| --- | --- | ---: | ---: | ---: | ---: | ---: | :---: | :---: |
| **A** | `INC-201 → INC-202` Tablet Hot-Shard Lock Contention | `9,420` | `9,420` | `5,940` | **`2,680`** | **-71.5%** | `6 → 2` | `2 → 0` |
| **B** | `INC-301 → INC-302` `40001` Read-Restart & XID Storm | `7,760` | `7,760` | `3,940` | **`2,400`** | **-69.1%** | `5 → 2` | `1 → 0` |
| **C** | `INC-401 → INC-402` Cross-Region Geo-Partition Latency | `7,120` | `7,120` | `3,620` | **`2,200`** | **-69.1%** | `5 → 2` | `1 → 0` |
| **Total** | **Aggregate Across All 3 Pairs (`7` approved traces)** | **`24,300`** | **`24,300`** | **`13,500`** | **`7,280`** | **-70.0%** | **`16 → 6`** | **`4 → 0`** |

![Meko Shared Memory & 14-Tool MCP Wire Inspector](./assets/02_meko_memory_mcp_wire.png)

![PostgreSQL & YugabyteDB YSQL / EXPLAIN Safety Analyzer](./assets/03_ysql_explain_analyzer.png)

![3-Pair Cold vs Warm Benchmark & SHA-256 Integrity Checksum](./assets/04_cold_warm_benchmark_audit.png)

---

## Official `yugabyte/meko` 14-Tool MCP Coverage

All 14 official Meko MCP tools are supported via JSON-RPC 2.0 (`method: "tools/call"`):

- `datapack_create`, `datapack_list`, `datapack_describe`
- `conversation_create`, `conversation_add_message`, `conversation_get`
- `memory_add`, `memory_search`, `memory_promote`
- `artifact_put`, `artifact_get`
- `knowledgebase_search`, `context_search`
- `track_token_usage`

---

## Quick Start (`$0`, Node.js `>= 22`, Zero Runtime Dependencies)

```bash
# 1. Verify byte-identical parity across all 11 shared modules (src/ <-> docs/lib/)
node scripts/sync.mjs

# 2. Run all 336 core, SQL/EXPLAIN, API, integrity & MCP protocol tests
node --test tests/*.test.mjs

# 3. Run all 50 CPU-only Chromium browser & responsive layout tests (1440x900, 1280x800, 390x844)
node --test tests/browser.mjs

# 4. Run reproducible 3-pair Cold vs Warm benchmark
node scripts/benchmark.mjs --approve-fixtures

# 5. Start local War-Room server (Deterministic Local Meko Protocol Mirror)
node server.mjs
# Open http://127.0.0.1:4173
```

### Connecting to Meko Cloud or Local `yugabyte/meko`

```bash
# Local yugabyte/meko binary
export MEKO_MCP_URL=http://127.0.0.1:7777/mcp
node server.mjs

# Meko Cloud (HTTPS bearer auth)
export MEKO_MCP_URL=https://mcp.mekodata.ai/mcp
export MEKO_TOKEN=your_meko_bearer_token
node server.mjs
```

---

## License

MIT License — see [LICENSE](./LICENSE).
