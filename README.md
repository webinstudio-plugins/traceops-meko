# TraceOps ??Self-Learning Postgres & YugabyteDB Incident War-Room (Meko Shared Memory)

**ContextCon: Remember Everything (YugabyteDB / Meko)** solo entry built with **Node.js `>=22`**, **zero npm dependencies**, and a `$0` **GitHub Pages** live interactive War-Room UI.

> **Core Thesis:** Most multi-agent incident responders start every outage with amnesia ??repeating failed hypotheses, burning context tokens, and missing cross-service patterns. **TraceOps** gives a 3-agent SRE team (`Triage` ??`Patch & Verify` ??`Postmortem`) persistent **Meko Shared Memory**, explicit **Rejected Decision Traces**, **Human-in-the-Loop `memory_promote`**, and real **PostgreSQL / YugabyteDB SQL + `EXPLAIN (ANALYZE, BUFFERS)` safety analysis**.

---

## Architecture

```text
+-----------------------------------------------------------------------------+
|                        TraceOps Live War-Room UI (docs/)                    |
|  1. Agent Handoff & MCP Log  |  2. Causal Decision Trace Graph (SVG)        |
|  3. Datapack & memory_promote|  4. Cold vs Warm Benchmark + SQL Triage      |
+--------------------------------------+--------------------------------------+
                                       | REST (/api/*) or Browser Mirror
+--------------------------------------v--------------------------------------+
|                 3-Agent Self-Learning Orchestrator (src/orchestrator.mjs)   |
|  [Triage Agent] ---> [Patch & Verify Agent] ---> [Postmortem & Guardrail]   |
|         |                      |                           |                |
|         +---------- PostgreSQL & YugabyteDB Analyzer ------+                |
|                     (src/pg-analyzer.mjs)                                   |
+--------------------------------------+--------------------------------------+
                                       | JSON-RPC 2.0 Streamable HTTP
+--------------------------------------v--------------------------------------+
|                Meko MCP Client & Protocol Mirror (src/meko-client.mjs)      |
|  datapack_* | conversation_* | memory_add/search/promote | artifact_put/get |
|  knowledgebase_search | context_search | track_token_usage                  |
+-----------------------------------------------------------------------------+
```

## Official `yugabyte/meko` MCP Tool Coverage

All 14 official Meko MCP tools are supported via JSON-RPC 2.0 (`method: "tools/call"`) against Meko Cloud (`https://mcp.mekodata.ai/mcp`), local `meko` (`http://127.0.0.1:7777/mcp`), or the deterministic local mirror:

- `datapack_create`, `datapack_list`, `datapack_describe`
- `conversation_create`, `conversation_add_message`, `conversation_get`
- `memory_add`, `memory_search`, `memory_promote`
- `artifact_put`, `artifact_get`
- `knowledgebase_search`, `context_search`
- `track_token_usage`

---

## Self-Learning Benchmark (`INC-201` Cold Start vs `INC-202` Warm Recall)

| Metric | `INC-201` Cold Start | `INC-202` Warm Recall (`memory_promote`) | Delta |
| --- | --- | --- | --- |
| **Token Usage (`track_token_usage`)** | `9,420` tokens | `2,680` tokens | **-71.5%** |
| **Resolution Steps** | `6` steps | `2` steps | **-66.7%** |
| **Repeated Dead Ends** | `2` (Pool Size, Raft Lease) | `0` (Skipped via Rejected Trace) | **-100%** |

---

## Quick Start ($0, Zero External Installs)

### 1. Run Test Suite
```bash
node --test tests/*.test.mjs
```

### 2. Start Local War-Room Server (Offline Mirror Mode)
```bash
npm start
# Open http://127.0.0.1:4173
```

### 3. Connect to Meko Cloud or Local `meko` MCP Server (Optional)
```bash
export MEKO_MCP_URL=https://mcp.mekodata.ai/mcp
export MEKO_TOKEN=your_meko_bearer_token
npm start
```
Or for local `meko` binary (`http://127.0.0.1:7777/mcp`):
```bash
export MEKO_MCP_URL=http://127.0.0.1:7777/mcp
npm start
```

### 4. GitHub Pages Deployment
Serve the `docs/` directory directly via GitHub Pages (e.g. `https://webinstudio-plugins.github.io/traceops-meko/`). When hosted statically without `/api/*`, `docs/app.js` automatically activates `docs/lib/engine.mjs` so judges can run the entire 3-agent loop, `memory_promote`, Decision Trace Graph, and custom SQL/EXPLAIN analyzer directly in the browser.

---

## ContextCon Submission Checklist

- [x] Real `yugabyte/meko` MCP JSON-RPC 2.0 client (`https://mcp.mekodata.ai/mcp` & `http://127.0.0.1:7777/mcp`) + deterministic mirror
- [x] Shared vs Private Memory isolation + Human-in-the-Loop `memory_promote`
- [x] Rejected Decision Trace preservation (`DEAD END #1` & `DEAD END #2`)
- [x] Real PostgreSQL / YugabyteDB SQL & `EXPLAIN (ANALYZE, BUFFERS)` safety analyzer
- [x] Quantitative `track_token_usage` proof (`9,420 -> 2,680`, `-71.5%`)
- [x] Zero-dependency Node `>=22` test suite (`node --test tests/*.test.mjs`) + static `docs/` GitHub Pages UI

## Live Demo & Video
- **Live Interactive War-Room (GitHub Pages):** https://webinstudio-plugins.github.io/traceops-meko/
- **Live Demo Video (YouTube):** https://youtu.be/ZtC0dKMYQ9c

