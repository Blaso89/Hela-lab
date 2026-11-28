import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import {
  buildPlan,
  buildWorklist,
  executeCommand,
  ingestRun,
  parseArgs,
  traceRun,
  verifyRun,
} from "../hela-lab.mjs";
import { auditOverrides, loadOverrideInventory } from "../overrides-audit.mjs";
import { scanForStalls } from "../stall-scan.mjs";
import { scanComputeGaps } from "../compute-gap.mjs";
import { buildShaderInventory } from "../shader-inventory.mjs";
import { computeHangWindow } from "../hang-window.mjs";

const temporaryDirectories = new Set();
const temporary = () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "hela-lab-test-"));
  temporaryDirectories.add(directory);
  return directory;
};

after(() => {
  for (const directory of temporaryDirectories) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("parseArgs validates paths, targetPresent, and unknown options", () => {
  assert.deepEqual(parseArgs(["trace", "--run", "C:\\run", "--target-present", "1500"]), {
    command: "trace",
    runDir: "C:\\run",
    logPath: undefined,
    outDir: undefined,
    overridesDir: undefined,
    targetPresent: 1500,
  });
  assert.deepEqual(parseArgs(["audit", "--run", "C:\\run", "--overrides", "C:\\staged"]), {
    command: "audit",
    runDir: "C:\\run",
    logPath: undefined,
    outDir: undefined,
    overridesDir: "C:\\staged",
    targetPresent: undefined,
  });
  assert.throws(() => parseArgs(["trace", "--run"]), /Valore mancante/);
  assert.throws(() => parseArgs(["trace", "--target-present", "0"]), /intero positivo/);
  assert.throws(() => parseArgs(["trace", "--shell", "whoami"]), /Opzione sconosciuta/);
  assert.throws(() => parseArgs(["audit", "--overrides"]), /Valore mancante/);
});

test("ingest extracts proxy events and reports absent optional evidence", () => {
  const runDir = temporary();
  fs.writeFileSync(path.join(runDir, "manager-run.json"), JSON.stringify({ run_id: "fixture-run" }));
  fs.writeFileSync(
    path.join(runDir, "live-monitor-report.json"),
    JSON.stringify({
      run_identity: { attestation_status: "verified" },
      capture_target: { present: 1400, source_readback: { non_black_count: 0, total_sampled: 100 } },
    }),
  );
  fs.writeFileSync(
    path.join(runDir, "process-status.json"),
    JSON.stringify({ game: { exit_code_after_cleanup: -1, force_terminated_by_launcher: true } }),
  );
  fs.writeFileSync(
    path.join(runDir, "d3d12on11.log"),
    [
      "SHADER READY stage=VS hash=aaaaaaaaaaaaaaaa source=SM5-override",
      "SHADER PLACEHOLDER stage=PS hash=bbbbbbbbbbbbbbbb reason=no-usable-SM5-bytecode",
      "[DRAW_SHADER_USE] outcome=skipped vs=aaaaaaaaaaaaaaaa ps=bbbbbbbbbbbbbbbb missing_mask=0x02 first_observed_present_count_process_wide=1400",
      "PSO GRAPHICS #7 READY status=placeholder-missing-sm5-override missing_mask=0x02 VS=aaaaaaaaaaaaaaaa/120 PS=bbbbbbbbbbbbbbbb/80",
      "[TARGET_DRAW_COPY] draw_index=1 api=DrawIndexedInstanced rtv_slot=0 tracked_rtv_resource=0000abcd vs=aaaaaaaaaaaaaaaa ps=bbbbbbbbbbbbbbbb",
      "[READBACK_SRC] Present #1400 CopyResource source=0000abcd dimension=3",
      "[DATAFLOW_DRAW] api=DrawIndexedInstanced outcome=skipped rtv=0000abcd vs=aaaaaaaaaaaaaaaa ps=bbbbbbbbbbbbbbbb present=1400",
      "[DATAFLOW_COPY] api=CopyResource src=0000beef dst=0000abcd present=1400",
    ].join("\n"),
  );

  const evidence = ingestRun({ runDir });
  assert.equal(evidence.run, "fixture-run");
  assert.equal(evidence.ready.aaaaaaaaaaaaaaaa.stage, "VS");
  assert.equal(evidence.placeholder.bbbbbbbbbbbbbbbb.stage, "PS");
  assert.equal(evidence.skipped.length, 1);
  assert.equal(evidence.pso[0].idx, 7);
  assert.equal(evidence.drawCopy[0].rtv, "ABCD");
  assert.deepEqual(evidence.readback, [{ present: 1400, source: "ABCD" }]);
  assert.equal(evidence.dataflowCopy[0].src, "BEEF");
  assert.equal(evidence.dataflowDraw[0].outcome, "skipped");
  assert.equal(evidence.dataflowDraw[0].rtv, "ABCD");
  assert.equal(evidence.sources.manifest.available, false);
  assert.match(evidence.warnings.join("\n"), /run-manifest\.json/);
});

test("malformed evidence JSON is surfaced instead of silently ignored", () => {
  const runDir = temporary();
  fs.writeFileSync(path.join(runDir, "manager-run.json"), "{invalid");
  assert.throws(() => ingestRun({ runDir }), /JSON non valido/);
});

test("worklist ranks unready passes writing the backbuffer source and detects overlay-only writers", () => {
  const worklist = buildWorklist({
    readback: [{ present: 10, source: "ABCD" }],
    drawCopy: [
      { rtv: "ABCD", vs: "aaaaaaaaaaaaaaaa", ps: "44b0a992c2304254" },
      { rtv: "ABCD", vs: "bbbbbbbbbbbbbbbb", ps: "d77600bde0076c33" },
    ],
    ready: { aaaaaaaaaaaaaaaa: { stage: "VS" } },
    skipped: [
      { kind: "draw", vs: "aaaaaaaaaaaaaaaa", ps: "44b0a992c2304254", present: 9 },
      { kind: "compute", cs: "cccccccccccccccc", present: 10 },
    ],
  });
  assert.equal(worklist.backbufferSource, "ABCD");
  assert.equal(worklist.compositeGap, true);
  assert.equal(worklist.candidates.length, 2);
  assert.equal(worklist.candidates[0].writesBackbufferSource, true);
  assert.equal(worklist.candidates[0].missingShaders.includes("44b0a992c2304254"), true);
});

test("trace returns stable no-data verdicts and identifies a skipped upstream pass", () => {
  assert.equal(traceRun({ readback: [] }).verdict, "NO_READBACK");
  assert.equal(traceRun({ readback: [{ present: 3, source: "A" }] }).verdict, "NO_DATAFLOW");

  const result = traceRun({
    readback: [{ present: 10, source: "BACK" }],
    dataflowCopy: [{ api: "CopyResource", src: "INPUT", dst: "BACK", present: 10 }],
    dataflowDraw: [{ api: "Draw", outcome: "skipped", rtv: "INPUT", vs: "v", ps: "p", present: 10 }],
  });
  assert.equal(result.verdict, "STARVED_BY_SKIPPED_PASS");
  assert.equal(result.chain.length, 1);
  assert.equal(result.starved[0].skipped, 1);
});

test("verify reports monitor samples without claiming menu validation", () => {
  const report = verifyRun(
    {
      monitor: {
        attestation: "verified",
        capture: { present: 1500, source_readback: { non_black_count: 0, total_sampled: 100 } },
      },
      process: { game: { exit_code_after_cleanup: -1, force_terminated_by_launcher: true } },
    },
  );
  assert.equal(report.verdict, "present-reached-black-readback");
  assert.equal(report.menuVerified, false);
  assert.match(report.evidenceKind, /not an independently validated BMP/);
});

test("plan delegates staging and run without executing them", () => {
  const plan = buildPlan(
    { candidates: [{ missingShaders: ["aaaaaaaaaaaaaaaa"] }] },
    "C:\\archived-run",
  );
  assert.match(plan, /build_hela_override_stage/);
  assert.match(plan, /aaaaaaaaaaaaaaaa/);
  assert.match(plan, /ProxyManager\.ps1 -Action Run/);
  assert.match(plan, /non invoca Prepare\/Run/);
  assert.match(executeCommand({ command: "run" }).output, /non eseguita/);
});

test("CLI persists generated evidence under an explicitly chosen output directory", () => {
  const root = temporary();
  const runDir = path.join(root, "run");
  const outDir = path.join(root, "reports");
  fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(runDir, "d3d12on11.log"), "[READBACK_SRC] Present #1 CopyResource source=ab\n");
  const result = executeCommand({ command: "ingest", runDir, outDir });
  assert.equal(result.outputPath, path.join(outDir, "run-evidence.json"));
  assert.equal(JSON.parse(fs.readFileSync(result.outputPath, "utf8")).readback[0].source, "AB");
});

test("audit reads real staged-package schemas and distinguishes loaded, drawn, and skipped overrides", () => {
  const root = temporary();
  const runDir = path.join(root, "run");
  const stageDir = path.join(root, "staged");
  const outDir = path.join(root, "reports");
  fs.mkdirSync(runDir);
  fs.mkdirSync(stageDir);
  fs.writeFileSync(
    path.join(stageDir, "override-inventory.json"),
    JSON.stringify({
      schemaVersion: 1,
      packageId: "test-package",
      overrides: [
        { id: "override-0-aaaaaaaaaaaaaaaa", path: "overrides/aaaaaaaaaaaaaaaa.cso" },
        { id: "override-1-bbbbbbbbbbbbbbbb", path: "overrides/bbbbbbbbbbbbbbbb.cso" },
        { id: "override-2-cccccccccccccccc", path: "overrides/cccccccccccccccc.cso" },
        { id: "override-3-dddddddddddddddd", path: "overrides/dddddddddddddddd.cso" },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(stageDir, "hela-pipeline-report.json"),
    JSON.stringify({
      entries: [
        { hash: "aaaaaaaaaaaaaaaa", stage: "vs", status: "compiled-candidate", includedInManifest: true },
        { hash: "bbbbbbbbbbbbbbbb", stage: "ps", status: "pair-validated", pairedVsHashes: ["aaaaaaaaaaaaaaaa"] },
        { hash: "cccccccccccccccc", stage: "vs", status: "compiled-candidate", includedInManifest: true },
        { hash: "dddddddddddddddd", stage: "ps", status: "compiled-candidate", includedInManifest: true },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(runDir, "d3d12on11.log"),
    [
      "SHADER READY stage=VS hash=aaaaaaaaaaaaaaaa source=SM5-override",
      "SHADER READY stage=PS hash=dddddddddddddddd source=SM5-override",
      "PSO GRAPHICS #1 READY status=ready missing_mask=0x00 VS=aaaaaaaaaaaaaaaa/120 PS=bbbbbbbbbbbbbbbb/80",
      "[DATAFLOW_DRAW] api=DrawIndexedInstanced outcome=skipped rtv=abcd vs=bbbbbbbbbbbbbbbb ps=cccccccccccccccc present=10",
      "[DATAFLOW_DRAW] api=DrawIndexedInstanced outcome=executed rtv=abcd vs=aaaaaaaaaaaaaaaa ps=bbbbbbbbbbbbbbbb present=11",
    ].join("\n"),
  );

  const overrideData = loadOverrideInventory(stageDir);
  assert.equal(overrideData.source, "override-inventory.json");
  assert.deepEqual(
    overrideData.overrides.map(({ hash, stage, origin }) => ({ hash, stage, origin })),
    [
      { hash: "aaaaaaaaaaaaaaaa", stage: "VS", origin: "candidate" },
      { hash: "bbbbbbbbbbbbbbbb", stage: "PS", origin: "candidate" },
      { hash: "cccccccccccccccc", stage: "VS", origin: "candidate" },
      { hash: "dddddddddddddddd", stage: "PS", origin: "candidate" },
    ],
  );

  const result = executeCommand({
    command: "audit",
    runDir,
    overridesDir: stageDir,
    outDir,
  });
  assert.match(result.output, /Verdict: OVERRIDE_NEVER_LOADED_CHECK_SHADER_CREATION_HOOK, OVERRIDE_LOADED_BUT_NEVER_DRAWN_CHECK_PIPELINE_BINDING/);
  assert.match(result.output, /cccccccccccccccc \(VS, candidate\)/);
  const audit = JSON.parse(fs.readFileSync(result.outputPath, "utf8"));
  assert.deepEqual(audit.totals, { overrides: 4, drawn: 2, loadedNotDrawn: 1, neverLoaded: 1 });
  assert.deepEqual(audit.verdict, [
    "OVERRIDE_NEVER_LOADED_CHECK_SHADER_CREATION_HOOK",
    "OVERRIDE_LOADED_BUT_NEVER_DRAWN_CHECK_PIPELINE_BINDING",
  ]);
  assert.deepEqual(audit.findings.map(({ affected }) => affected), [
    ["cccccccccccccccc"],
    ["dddddddddddddddd"],
  ]);
  assert.equal(audit.neverLoaded[0].hash, "cccccccccccccccc");
  assert.equal(audit.neverLoaded[0].skipped, true);
  assert.equal(audit.loadedNotDrawn[0].hash, "dddddddddddddddd");
});

test("stall-scan finds case-insensitive Unimpl markers and reports draw gaps without causal verdicts", () => {
  const runDir = temporary();
  const logPath = path.join(runDir, "d3d12on11.log");
  fs.writeFileSync(
    logPath,
    [
      "[19:00:00.000] [tid=1] start",
      "[19:00:01.000] [tid=2] UNIMPL ID3D12GraphicsCommandList::ResourceBarrier transition",
      "[19:00:02.000] [tid=3] [TARGET_DRAW_COPY] draw_index=1",
      "[19:00:03.000] [tid=3] [DATAFLOW_DRAW] outcome=executed",
      "[19:00:05.000] [tid=2] CheckFeatureSupport reason=unimplemented",
      "[19:00:10.000] [tid=3] [TARGET_DRAW_COPY] draw_index=2",
    ].join("\n"),
  );

  const result = scanForStalls(logPath);
  assert.equal(result.unimplCount, 2);
  assert.equal(result.unimplEvents[0].lineNumber, 2);
  assert.equal(result.unimplEvents[0].secondsUntilNextTargetDraw, 1);
  assert.equal(result.targetDrawCopyCount, 2);
  assert.equal(result.longestTargetDrawGap.seconds, 8);
  assert.match(result.note, /non prova che abbia causato uno stallo/);

  const cliResult = executeCommand({ command: "stall-scan", runDir });
  assert.equal(JSON.parse(cliResult.output).unimplCount, 2);
  assert.equal(cliResult.outputPath, null);
});

test("hang-window measures the log tail and counts only target draws after the final shader marker", () => {
  const runDir = temporary();
  fs.writeFileSync(
    path.join(runDir, "d3d12on11.log"),
    [
      "[23:59:58.000] [tid=1] SHADER BEGIN stage=PS hash=aaaaaaaaaaaaaaaa",
      "[23:59:58.500] [tid=1] [TARGET_DRAW_COPY] ps=ffffffffffffffff",
      "[23:59:59.000] [tid=1] SHADER READY stage=PS hash=aaaaaaaaaaaaaaaa",
      "[23:59:59.500] [tid=2] [TARGET_DRAW_COPY] ps=bbbbbbbbbbbbbbbb",
      "[00:00:00.250] [tid=2] [TARGET_DRAW_COPY] ps=aaaaaaaaaaaaaaaa",
      "[00:00:01.000] [tid=3] completed",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(runDir, "process-status.json"),
    `\uFEFF${JSON.stringify({
      game: {
        force_terminated_by_launcher: true,
        shutdown_requested_by_launcher: true,
        exit_code_after_cleanup: -1,
      },
    })}`,
  );

  const result = computeHangWindow(runDir);
  assert.equal(result.lastShaderInitActivity.ts, "23:59:59.000");
  assert.equal(result.lastLogTs, "00:00:01.000");
  assert.equal(result.approximatePostInitIdleSeconds, 2);
  assert.deepEqual(result.distinctBackbufferWritersAfterInit, [
    { ps: "aaaaaaaaaaaaaaaa", count: 1 },
    { ps: "bbbbbbbbbbbbbbbb", count: 1 },
  ]);
  assert.equal(result.drawCopiesAfterLastShaderActivity, 2);
  assert.deepEqual(result.launcherTermination, {
    forceTerminated: true,
    shutdownRequested: true,
    exitCode: -1,
  });
  assert.match(result.interpretation, /non prova la contribuzione visiva/);

  const cliResult = executeCommand({ command: "hang-window", runDir });
  assert.equal(JSON.parse(cliResult.output).approximatePostInitIdleSeconds, 2);
  assert.equal(cliResult.outputPath, null);
});

test("compute-gap distinguishes placeholder sightings from per-hash dispatch evidence", () => {
  const root = temporary();
  const runDir = path.join(root, "run");
  const stageDir = path.join(root, "staged");
  fs.mkdirSync(runDir);
  fs.mkdirSync(stageDir);
  fs.writeFileSync(
    path.join(stageDir, "override-inventory.json"),
    JSON.stringify({
      overrides: [{ id: "override-0-aaaaaaaaaaaaaaaa", path: "overrides/aaaaaaaaaaaaaaaa.cso" }],
    }),
  );
  fs.writeFileSync(
    path.join(runDir, "d3d12on11.log"),
    [
      "[19:00:00.000] [tid=1] SHADER PLACEHOLDER stage=CS hash=aaaaaaaaaaaaaaaa reason=no-usable-SM5-bytecode DXBC=1 DXIL=1",
      "[19:00:01.000] [tid=1] SHADER PLACEHOLDER stage=CS hash=bbbbbbbbbbbbbbbb reason=no-usable-SM5-bytecode DXBC=1 DXIL=1",
      "[19:00:02.000] [tid=1] SHADER PLACEHOLDER stage=CS hash=bbbbbbbbbbbbbbbb reason=no-usable-SM5-bytecode DXBC=1 DXIL=1",
      "[19:00:03.000] [tid=1] [SHADER_USE_SUMMARY] window=since_previous_heartbeat dispatch_commands=1253 omitted_dispatch_commands=0 overflow_dispatch_commands=0",
      "[19:00:03.000] [tid=1] [COMPUTE_SHADER_USE] outcome=executed cs=aaaaaaaaaaaaaaaa missing_mask=0x00 dispatch_commands=3",
      "[19:00:03.000] [tid=1] [COMPUTE_SHADER_USE] outcome=skipped cs=bbbbbbbbbbbbbbbb missing_mask=0x04 dispatch_commands=1250",
    ].join("\n"),
  );

  const overrideData = loadOverrideInventory(stageDir);
  const scan = scanComputeGaps(
    path.join(runDir, "d3d12on11.log"),
    new Set(overrideData.overrides.map(override => override.hash)),
    overrideData.source,
  );
  assert.equal(scan.totalPlaceholderObservations, 3);
  assert.equal(scan.totalPlaceholderHashes, 2);
  assert.equal(scan.missingFromPackageCount, 1);
  assert.equal(scan.dispatchEvidence.summaryDispatchCommands, 1253);
  assert.equal(scan.topSuspect.hash, "bbbbbbbbbbbbbbbb");
  assert.equal(scan.topSuspect.placeholderObservations, 2);
  assert.equal(scan.topSuspect.dispatchCount, 1250);
  assert.equal(scan.topSuspect.skippedDispatchCount, 1250);

  const cliResult = executeCommand({ command: "compute-gap", runDir, overridesDir: stageDir });
  assert.equal(JSON.parse(cliResult.output).topSuspect.hash, "bbbbbbbbbbbbbbbb");
  assert.equal(cliResult.outputPath, null);
});

test("shader-inventory classifies unique stage/hash records and reports unhashable blocked events", () => {
  const root = temporary();
  const runDir = path.join(root, "run");
  fs.mkdirSync(runDir);
  fs.writeFileSync(
    path.join(runDir, "d3d12on11.log"),
    [
      "SHADER BEGIN stage=VS hash=aaaaaaaaaaaaaaaa bytes=120 DXBC=1 DXIL=1 legacy=1 model=5_0 RTS0=0",
      "SHADER READY stage=VS hash=aaaaaaaaaaaaaaaa source=native-DXBC-SM5_0 bytes=120",
      "SHADER READY stage=VS hash=aaaaaaaaaaaaaaaa source=native-DXBC-SM5_0 bytes=120",
      "SHADER BEGIN stage=PS hash=bbbbbbbbbbbbbbbb bytes=140 DXBC=1 DXIL=1 legacy=0 model=0_0 RTS0=0",
      "SHADER READY stage=PS hash=bbbbbbbbbbbbbbbb source=SM5-override path=bbbbbbbbbbbbbbbb.cso",
      "SHADER PLACEHOLDER stage=PS hash=cccccccccccccccc reason=no-usable-SM5-bytecode",
      "SHADER BLOCKED stage=PS hash=dddddddddddddddd reason=override-sha256-failed",
      "SHADER BLOCKED stage=CS reason=empty-bytecode",
      "SHADER BEGIN stage=CS hash=eeeeeeeeeeeeeeee bytes=80 DXBC=1 DXIL=0 legacy=0 model=0_0 RTS0=0",
    ].join("\n"),
  );

  const inventory = buildShaderInventory(path.join(runDir, "d3d12on11.log"));
  assert.equal(inventory.totalUniqueShaders, 5);
  assert.equal(inventory.totalStageShaderRecords, 5);
  assert.equal(inventory.unattributedBlockedObservations, 1);
  assert.deepEqual(inventory.byStage.VS, {
    total: 1,
    nativeSM5: 1,
    override: 0,
    placeholder: 0,
    blocked: 0,
    unknown: 0,
  });
  assert.deepEqual(inventory.byStage.PS, {
    total: 3,
    nativeSM5: 0,
    override: 1,
    placeholder: 1,
    blocked: 1,
    unknown: 0,
  });
  assert.deepEqual(inventory.byStage.CS, {
    total: 1,
    nativeSM5: 0,
    override: 0,
    placeholder: 0,
    blocked: 0,
    unknown: 1,
  });
  assert.deepEqual(inventory.conversionCoverage.PS, {
    needsConversion: 1,
    covered: 1,
    coveragePercent: 33.3,
  });

  const cliResult = executeCommand({ command: "shader-inventory", runDir });
  assert.equal(JSON.parse(cliResult.output).totalUniqueShaders, 5);
  assert.equal(cliResult.outputPath, null);
});
