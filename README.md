# HelLab

HelLab is a local orchestrator for archived Hela run evidence. It keeps analysis
separate from the existing Shader Lab MCP tools and ProxyManager:

- `ingest`, `worklist`, `trace`, `verify`, `plan`, `audit`, `stall-scan`,
`compute-gap`, `shader-inventory`, and `hang-window` run locally.
- `convert`, `stage`, `validate`, `prepare`, and `run` only print the next
  delegated/manual action; they never execute it.
- It does not install proxy DLLs or shader overrides and does not launch Hela.

## CLI

```powershell
cd "D:\Plugin_ChatGpt\GHIDRA MCP\Plugin Nuovi\hela-lab"
npm test
node .\hela-lab.mjs ingest --run "D:\path\to\archived-run"
node .\hela-lab.mjs worklist --run "D:\path\to\archived-run"
node .\hela-lab.mjs trace --run "D:\path\to\archived-run"
node .\hela-lab.mjs verify --run "D:\path\to\archived-run"
node .\hela-lab.mjs plan --run "D:\path\to\archived-run"
node .\hela-lab.mjs audit --run "D:\path\to\archived-run" --overrides "D:\path\to\staged-package"
node .\hela-lab.mjs stall-scan --run "D:\path\to\archived-run"
node .\hela-lab.mjs compute-gap --run "D:\path\to\archived-run" --overrides "D:\path\to\staged-package"
node .\hela-lab.mjs shader-inventory --run "D:\path\to\archived-run"
node .\hela-lab.mjs hang-window --run "D:\path\to\archived-run"
```

By default, generated reports go to `<run>\hela-lab`. Use `--out <directory>`
to select a separate report folder and `--log <file>` to override the log path.
`verify` reports sampled monitor readback evidence; it does not claim that a
BMP or the in-game menu has been visually validated.

`trace` returns `NO_DATAFLOW` for older logs. New runs must be captured with
`D3D12ON11_DATAFLOW_TRACE=1` after the proxy instrumentation is implemented.
Pointer-based resource correlation is diagnostic only and is not causal proof.

`audit` compares a staged package's `override-inventory.json` (or its pipeline
report/package manifest) with shader-ready, placeholder, and draw events in the
run log. It writes `audit.json` under `<run>\hela-lab` by default. A ready PSO
alone is not counted as a draw, and skipped draw events are reported as skipped
evidence rather than successful rendering. `verdict` is an array and
`findings` retains every applicable diagnosis when multiple conditions coexist.

`stall-scan` lists case-insensitive `Unimpl` matches and measures the largest
gaps between copy-linked target draws and executed dataflow draws. It reports
timing evidence without treating an unimplemented call or a gap as proof of
causation; it does not apply an arbitrary stall threshold.

`compute-gap` compares compute-shader placeholder records with the staged
override inventory. Placeholder observations are kept separate from actual
per-hash dispatch evidence; aggregate dispatch windows are not assigned to
individual shaders.

`shader-inventory` classifies unique stage/hash records as native SM5, resolved
by an SM5 override, placeholder, blocked, or unknown. Its per-stage coverage
counts are based on shader log records, not creation or draw/dispatch
frequencies. The proxy deduplicates shader logging globally by hash, so
bytecode reused across stages may only be attributed to the first logged stage.

`hang-window` measures the time from the final timestamped shader marker to the
last timestamped log entry and counts `TARGET_DRAW_COPY` PS hashes only after
that marker. This log-tail duration is approximate and is not, by itself, proof
of an idle period or a hang; draw records do not prove visible contribution.
The optional `process-status.json` termination fields are read with BOM support.

## Local dashboard

```powershell
npm start
```

Open <http://127.0.0.1:8787>. The server binds to loopback, accepts only the
five read/plan commands, and starts the CLI without a shell. The dashboard
does not expose ProxyManager Prepare/Run actions.
