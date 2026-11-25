# HelLab

HelLab is a local orchestrator for archived Hela run evidence. It keeps analysis
separate from the existing Shader Lab MCP tools and ProxyManager:

- `ingest`, `worklist`, `trace`, `verify`, and `plan` run locally.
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
```

By default, generated reports go to `<run>\hela-lab`. Use `--out <directory>`
to select a separate report folder and `--log <file>` to override the log path.
`verify` reports sampled monitor readback evidence; it does not claim that a
BMP or the in-game menu has been visually validated.

`trace` returns `NO_DATAFLOW` for older logs. New runs must be captured with
`D3D12ON11_DATAFLOW_TRACE=1` after the proxy instrumentation is implemented.
Pointer-based resource correlation is diagnostic only and is not causal proof.

## Local dashboard

```powershell
npm start
```

Open <http://127.0.0.1:8787>. The server binds to loopback, accepts only the
five read/plan commands, and starts the CLI without a shell. The dashboard
does not expose ProxyManager Prepare/Run actions.
