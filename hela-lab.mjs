#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadOverrideInventory, auditOverrides } from "./overrides-audit.mjs";
import { scanForStalls } from "./stall-scan.mjs";
import { scanComputeGaps } from "./compute-gap.mjs";
import { buildShaderInventory } from "./shader-inventory.mjs";
import { computeHangWindow } from "./hang-window.mjs";

const HASH = "[0-9a-f]{16}";
const POINTER = "[0-9a-fA-F]+";
const OVERLAY_PIXEL_SHADERS = new Set(["44b0a992c2304254", "d77600bde0076c33"]);
const NATIVE_COMMANDS = new Set([
  "ingest",
  "worklist",
  "trace",
  "verify",
  "plan",
  "audit",
  "stall-scan",
  "compute-gap",
  "shader-inventory",
  "hang-window",
]);
const DELEGATED_COMMANDS = new Set(["convert", "stage", "validate", "prepare", "run"]);

export function parseArgs(argv) {
  const command = argv[0] === "--help" || argv[0] === "-h" ? "help" : argv[0] ?? "help";
  const options = {
    command,
    runDir: undefined,
    logPath: undefined,
    outDir: undefined,
    overridesDir: undefined,
    targetPresent: undefined,
  };
  for (let index = 1; index < argv.length; index += 1) {
    const name = argv[index];
    if (!["--run", "--log", "--out", "--overrides", "--target-present"].includes(name)) {
      if (name === "--help" || name === "-h") {
        options.command = "help";
        continue;
      }
      throw new Error(`Opzione sconosciuta: ${name}`);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Valore mancante per ${name}`);
    index += 1;
    if (name === "--run") options.runDir = value;
    else if (name === "--log") options.logPath = value;
    else if (name === "--out") options.outDir = value;
    else if (name === "--overrides") options.overridesDir = value;
    else {
      const targetPresent = Number(value);
      if (!Number.isSafeInteger(targetPresent) || targetPresent < 1) {
        throw new Error("--target-present deve essere un intero positivo");
      }
      options.targetPresent = targetPresent;
    }
  }
  return options;
}

function readOptionalJson(filePath) {
  if (!fs.existsSync(filePath)) return { available: false, value: null };
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  try {
    return { available: true, value: JSON.parse(raw) };
  } catch (error) {
    throw new Error(`JSON non valido in ${filePath}: ${error.message}`);
  }
}

function normalizeResource(value) {
  const normalized = String(value ?? "").replace(/^0x/i, "").toUpperCase().replace(/^0+(?=[0-9A-F])/, "");
  return normalized || "0";
}

function scanLog(logPath) {
  const parsed = {
    totalLines: 0,
    ready: {},
    placeholder: {},
    skipped: [],
    pso: [],
    drawCopy: [],
    readback: [],
    dataflowCopy: [],
    dataflowDraw: [],
  };
  if (!fs.existsSync(logPath)) return parsed;

  const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/);
  parsed.totalLines = lines.length;
  for (const line of lines) {
    let match;
    if ((match = line.match(new RegExp(`SHADER READY stage=(\\w+) hash=(${HASH}) source=SM5-override`, "i")))) {
      parsed.ready[match[2].toLowerCase()] = { stage: match[1].toUpperCase() };
    }
    if ((match = line.match(new RegExp(`SHADER PLACEHOLDER stage=(\\w+) hash=(${HASH})`, "i")))) {
      parsed.placeholder[match[2].toLowerCase()] = { stage: match[1].toUpperCase() };
    }
    if (
      (match = line.match(
        new RegExp(
          `\\[DRAW_SHADER_USE\\] outcome=skipped vs=(${HASH}) ps=(${HASH}).*?missing_mask=(0x[0-9a-f]+).*?first_observed_present_count_process_wide=(\\d+)`,
          "i",
        ),
      ))
    ) {
      parsed.skipped.push({
        kind: "draw",
        vs: match[1].toLowerCase(),
        ps: match[2].toLowerCase(),
        mask: match[3].toLowerCase(),
        present: Number(match[4]),
      });
    }
    if (
      (match = line.match(
        new RegExp(
          `\\[COMPUTE_SHADER_USE\\] outcome=skipped cs=(${HASH}).*?first_observed_present_count_process_wide=(\\d+)`,
          "i",
        ),
      ))
    ) {
      parsed.skipped.push({ kind: "compute", cs: match[1].toLowerCase(), present: Number(match[2]) });
    }
    if (
      (match = line.match(
        new RegExp(
          `PSO GRAPHICS #(\\d+) READY status=(\\S+).*?missing_mask=(0x[0-9a-f]+).*?VS=(${HASH})/\\d+ PS=(${HASH})`,
          "i",
        ),
      ))
    ) {
      parsed.pso.push({
        idx: Number(match[1]),
        status: match[2],
        mask: match[3].toLowerCase(),
        vs: match[4].toLowerCase(),
        ps: match[5].toLowerCase(),
      });
    }
    if (
      (match = line.match(
        new RegExp(
          `\\[TARGET_DRAW_COPY\\].*?tracked_rtv_resource=(${POINTER}) vs=(${HASH}) ps=(${HASH})`,
          "i",
        ),
      ))
    ) {
      parsed.drawCopy.push({
        rtv: normalizeResource(match[1]),
        vs: match[2].toLowerCase(),
        ps: match[3].toLowerCase(),
      });
    }
    if (
      (match = line.match(
        new RegExp(`\\[READBACK_SRC\\] Present #(\\d+) CopyResource source=(${POINTER})`, "i"),
      ))
    ) {
      parsed.readback.push({ present: Number(match[1]), source: normalizeResource(match[2]) });
    }
    if (
      (match = line.match(
        new RegExp(`\\[DATAFLOW_COPY\\] api=(\\S+) src=(${POINTER}) dst=(${POINTER}) present=(\\d+)`, "i"),
      ))
    ) {
      parsed.dataflowCopy.push({
        api: match[1],
        src: normalizeResource(match[2]),
        dst: normalizeResource(match[3]),
        present: Number(match[4]),
      });
    }
    if (
      (match = line.match(
        new RegExp(
          `\\[DATAFLOW_DRAW\\] api=(\\S+) outcome=(\\S+) rtv=(${POINTER}) vs=(${HASH}) ps=(${HASH}) present=(\\d+)`,
          "i",
        ),
      ))
    ) {
      parsed.dataflowDraw.push({
        api: match[1],
        outcome: match[2].toLowerCase(),
        rtv: normalizeResource(match[3]),
        vs: match[4].toLowerCase(),
        ps: match[5].toLowerCase(),
        present: Number(match[6]),
      });
    }
  }
  return parsed;
}

export function ingestRun({ runDir, logPath }) {
  if (!runDir) throw new Error("Specificare --run <cartella-run>.");
  const absoluteRunDir = path.resolve(runDir);
  if (!fs.existsSync(absoluteRunDir) || !fs.statSync(absoluteRunDir).isDirectory()) {
    throw new Error(`Cartella run non trovata: ${absoluteRunDir}`);
  }
  const files = {
    manager: path.join(absoluteRunDir, "manager-run.json"),
    manifest: path.join(absoluteRunDir, "run-manifest.json"),
    monitor: path.join(absoluteRunDir, "live-monitor-report.json"),
    process: path.join(absoluteRunDir, "process-status.json"),
  };
  const loaded = Object.fromEntries(
    Object.entries(files).map(([name, filePath]) => [name, readOptionalJson(filePath)]),
  );
  const absoluteLogPath = path.resolve(logPath ?? path.join(absoluteRunDir, "d3d12on11.log"));
  const log = scanLog(absoluteLogPath);
  const monitor = loaded.monitor.value;
  const warnings = [];
  for (const [name, item] of Object.entries(loaded)) {
    if (!item.available) warnings.push(`File di evidenza assente: ${files[name]}`);
  }
  if (!fs.existsSync(absoluteLogPath)) warnings.push(`Log proxy assente: ${absoluteLogPath}`);

  return {
    schema: "hela-lab-evidence/v1",
    run: loaded.manager.value?.run_id ?? null,
    runDir: absoluteRunDir,
    manager: loaded.manager.value,
    sources: {
      ...Object.fromEntries(
        Object.entries(files).map(([name, filePath]) => [name, { path: filePath, available: loaded[name].available }]),
      ),
      log: { path: absoluteLogPath, available: fs.existsSync(absoluteLogPath) },
    },
    manifest: loaded.manifest.value,
    monitor: {
      attestation: monitor?.run_identity?.attestation_status ?? null,
      capture: monitor?.capture_target ?? null,
    },
    process: loaded.process.value,
    warnings,
    ...log,
  };
}

function shaderHashes(event) {
  return [event.vs, event.ps, event.cs].filter((hash) => hash && !/^0+$/.test(hash));
}

export function buildWorklist(evidence) {
  const readbacks = evidence.readback ?? [];
  const latest = readbacks.length
    ? readbacks.reduce((current, item) => (item.present > current.present ? item : current))
    : null;
  const source = latest?.source;
  const sourceWriters = source
    ? (evidence.drawCopy ?? []).filter((draw) => draw.rtv === source)
    : [];
  const writerHashes = [...new Set(sourceWriters.map((draw) => draw.ps).filter(Boolean))];
  const writerPairs = new Map();
  for (const draw of sourceWriters) {
    const key = `${draw.vs ?? ""}:${draw.ps ?? ""}`;
    const pair = writerPairs.get(key) ?? { vs: draw.vs ?? null, ps: draw.ps ?? null, observedDraws: 0 };
    pair.observedDraws += 1;
    writerPairs.set(key, pair);
  }
  const overlayOnly =
    writerHashes.length > 0 && writerHashes.every((hash) => OVERLAY_PIXEL_SHADERS.has(hash.toLowerCase()));
  const readySet = new Set(Object.keys(evidence.ready ?? {}).map((hash) => hash.toLowerCase()));
  const candidates = (evidence.skipped ?? [])
    .map((event) => {
      const missingShaders = shaderHashes(event).filter((hash) => !readySet.has(hash.toLowerCase()));
      const writesBackbufferSource = missingShaders.some((hash) => writerHashes.includes(hash));
      return { ...event, missingShaders, writesBackbufferSource };
    })
    .filter((event) => event.missingShaders.length > 0)
    .sort((left, right) => Number(right.writesBackbufferSource) - Number(left.writesBackbufferSource));
  const compositeGap = sourceWriters.length === 0 ? null : overlayOnly;
  const findings = [];
  if (compositeGap === true) {
    findings.push("Gli unici writer diagnostici osservati sul backbuffer-source sono pass overlay; possibile gap di composite/blit, da verificare.");
  }
  if (candidates.length === 0) {
    findings.push("Nessun evento shader-use skipped con hash non pronto: nessun candidato da ordinare in questa run.");
  }

  return {
    schema: "hela-lab-worklist/v1",
    latePresent: latest?.present ?? null,
    backbufferSource: source ?? null,
    backbufferWriters: writerHashes,
    sourceWriterDraws: [...writerPairs.values()],
    compositeGap,
    finding: findings.length ? findings.join(" ") : compositeGap === null ? "Writer del backbuffer-source non determinabili dai marker disponibili." : null,
    candidates,
  };
}

export function traceRun(evidence) {
  const readbacks = evidence.readback ?? [];
  if (!readbacks.length) return { verdict: "NO_READBACK", limitations: ["Nessun marker READBACK_SRC disponibile."] };
  const latest = readbacks.reduce((current, item) => (item.present > current.present ? item : current));
  const copies = evidence.dataflowCopy ?? [];
  const draws = evidence.dataflowDraw ?? [];
  if (!copies.length && !draws.length) {
    return {
      verdict: "NO_DATAFLOW",
      present: latest.present,
      backbufferSource: latest.source,
      hint: "La run non contiene marker DATAFLOW; abilita D3D12ON11_DATAFLOW_TRACE=1 e acquisisci una nuova run.",
      limitations: ["La correlazione basata su puntatori non prova causalità o identità stabile delle risorse."],
    };
  }

  const inWindow = (event) => event.present >= latest.present - 2;
  const recentCopies = copies.filter(inWindow);
  const recentDraws = draws.filter(inWindow);
  const writers = new Map();
  for (const draw of recentDraws) {
    if (!writers.has(draw.rtv)) writers.set(draw.rtv, []);
    writers.get(draw.rtv).push(draw);
  }

  const chain = [];
  const walk = (destination, seen) => {
    for (const copy of recentCopies.filter((event) => event.dst === destination)) {
      chain.push({ from: copy.src, to: copy.dst, api: copy.api, present: copy.present });
      if (!seen.has(copy.src)) walk(copy.src, new Set([...seen, copy.src]));
    }
  };
  walk(latest.source, new Set([latest.source]));

  const resources = [...new Set(chain.map((copy) => copy.from))];
  const starved = resources.map((resource) => {
    const resourceWriters = writers.get(resource) ?? [];
    return {
      rtv: resource,
      executed: resourceWriters.filter((writer) => writer.outcome === "executed").length,
      skipped: resourceWriters.filter((writer) => writer.outcome === "skipped").length,
      hashes: [...new Set(resourceWriters.map((writer) => writer.ps))],
    };
  });
  return {
    present: latest.present,
    backbufferSource: latest.source,
    chain,
    starved,
    verdict: starved.some((item) => item.executed === 0 && item.skipped > 0)
      ? "STARVED_BY_SKIPPED_PASS"
      : chain.length === 0
        ? "NO_COMPOSITE_EDGE_TO_BACKBUFFER"
        : "COMPOSITE_PRESENT_CHECK_WRITERS",
    limitations: ["Il trace usa puntatori e una finestra Present; non stabilisce una prova causale."],
  };
}

export function verifyRun(evidence, targetPresent) {
  const capture = evidence.monitor?.capture;
  const sourceReadback = capture?.source_readback;
  const attestation = evidence.monitor?.attestation;
  const present = targetPresent ?? capture?.present ?? null;
  const nonBlackCount = sourceReadback?.non_black_count;
  let verdict = "unknown";
  if (attestation && attestation !== "verified") verdict = "attestation-failed";
  else if (Number.isInteger(nonBlackCount)) {
    verdict = nonBlackCount === 0
      ? "present-reached-black-readback"
      : "present-reached-nonzero-pixels-observed";
  }
  return {
    verdict,
    evidenceKind: "live-monitor source_readback sample; not an independently validated BMP",
    attestation,
    present,
    nonBlackCount: Number.isInteger(nonBlackCount) ? nonBlackCount : null,
    totalSampled: sourceReadback?.total_sampled ?? null,
    exitCode: evidence.process?.game?.exit_code_after_cleanup ?? null,
    forceTerminatedByLauncher: evidence.process?.game?.force_terminated_by_launcher ?? null,
    menuVerified: false,
  };
}

export function buildPlan(worklist, runDir) {
  const hashes = [...new Set(worklist.candidates.flatMap((candidate) => candidate.missingShaders))];
  const run = runDir ? path.resolve(runDir) : "<run>";
  const output = [
    "# Shader Lab MCP — staging manuale (non eseguito)",
    "build_hela_override_stage({",
    `  dumpDir: ${JSON.stringify(path.join(run, "launch-profile", "dump"))},`,
    `  stagingDir: "<nuovo-staging-isolato>",`,
    `  logPath: ${JSON.stringify(path.join(run, "d3d12on11.log"))},`,
    `  baselineManifestPath: ${JSON.stringify(path.join(run, "run-manifest.json"))},`,
    `  baselineOverridesDir: ${JSON.stringify(path.join(run, "launch-profile", "overrides"))},`,
    '  runtimeDir: "<runtime-del-package-autorizzato>",',
    `  onlyHashes: ${JSON.stringify(hashes)},`,
    "  requirePairValidationForPs: true",
    "})",
    "",
    "# Solo dopo aver esaminato lo staging, eseguire manualmente e con autorizzazione:",
    "ProxyManager.ps1 -Action Prepare -VersionPath <staging> -ManifestPath <manifest-candidato> -RunRoot <RunRoot>",
    "ProxyManager.ps1 -Action Run <parametri-confermati>",
    "# HelLab non invoca Prepare/Run e non installa DLL o override.",
  ];
  return output.join("\n");
}

function delegatedMessage(command) {
  const instructions = {
    convert: [
      "Azione delegata, non eseguita.",
      "Usa Shader Lab MCP: analyze_dxil -> dxil_to_sm5_hlsl -> compile_sm5; per PSO abbinati usa validate_pair.",
      "Rivedi manualmente gli HLSL prima di includerli nello staging.",
    ],
    stage: [
      "Azione delegata, non eseguita.",
      "Usa Shader Lab MCP: build_hela_override_stage in una nuova stagingDir isolata.",
      "Mantieni requirePairValidationForPs=true e non copiare nel runtime.",
    ],
    validate: [
      "Azione delegata, non eseguita.",
      "Usa Shader Lab MCP: verify_hela_run sulla run archiviata; menuValidated resta false senza checklist visiva.",
    ],
    prepare: [
      "Azione manuale, non eseguita.",
      "Dopo il gate sullo staging: ProxyManager.ps1 -Action Prepare -VersionPath <staging> -ManifestPath <manifest-candidato> -RunRoot <RunRoot>",
    ],
    run: [
      "Azione manuale e autorizzata, non eseguita.",
      "HelLab non avvia il gioco né ProxyManager. Esegui ProxyManager.ps1 -Action Run solo dopo aver verificato staging, manifest e GPU target.",
    ],
  };
  return instructions[command].join("\n");
}

function writeOutput(outDir, name, contents) {
  fs.mkdirSync(outDir, { recursive: true });
  const outputPath = path.join(outDir, name);
  fs.writeFileSync(outputPath, contents, "utf8");
  return outputPath;
}

function usage() {
  return [
    "HelLab — orchestratore locale, staged-only",
    "Uso: node hela-lab.mjs <comando> --run <cartella-run> [--log <file>] [--out <cartella>] [--target-present <n>] [--overrides <staged-package>]",
    "Comandi nativi: ingest | worklist | trace | verify | plan | audit | stall-scan | compute-gap | shader-inventory | hang-window",
    "Comandi delegati (solo istruzioni stampate): convert | stage | validate | prepare | run",
    "GUI: npm start  (http://127.0.0.1:8787)",
    "Nessun comando installa proxy/override o avvia Hela.",
  ].join("\n");
}

export function executeCommand(options) {
  const { command } = options;
  if (command === "help") return { output: usage(), outputPath: null };
  if (DELEGATED_COMMANDS.has(command)) return { output: delegatedMessage(command), outputPath: null };
  if (!NATIVE_COMMANDS.has(command)) throw new Error(`Comando sconosciuto: ${command}\n${usage()}`);

  if (command === "stall-scan") {
    if (!options.runDir) throw new Error("Specificare --run <cartella-run>.");
    const runDir = path.resolve(options.runDir);
    const logPath = options.logPath
      ? path.resolve(runDir, options.logPath)
      : path.join(runDir, "d3d12on11.log");
    const result = scanForStalls(logPath);
    return { output: JSON.stringify(result, null, 2), outputPath: null };
  }
  if (command === "hang-window") {
    if (!options.runDir) throw new Error("Specificare --run <cartella-run>.");
    const runDir = path.resolve(options.runDir);
    const logPath = options.logPath
      ? path.resolve(runDir, options.logPath)
      : path.join(runDir, "d3d12on11.log");
    const result = computeHangWindow(runDir, logPath);
    return { output: JSON.stringify(result, null, 2), outputPath: null };
  }
  if (command === "compute-gap") {
    if (!options.runDir) throw new Error("Specificare --run <cartella-run>.");
    const runDir = path.resolve(options.runDir);
    const logPath = options.logPath
      ? path.resolve(runDir, options.logPath)
      : path.join(runDir, "d3d12on11.log");
    const overrideData = options.overridesDir
      ? loadOverrideInventory(path.resolve(options.overridesDir))
      : null;
    const knownHashes = new Set((overrideData?.overrides ?? []).map(override => override.hash));
    const result = scanComputeGaps(logPath, knownHashes, overrideData?.source ?? null);
    return { output: JSON.stringify(result, null, 2), outputPath: null };
  }
  if (command === "shader-inventory") {
    if (!options.runDir) throw new Error("Specificare --run <cartella-run>.");
    const runDir = path.resolve(options.runDir);
    const logPath = options.logPath
      ? path.resolve(runDir, options.logPath)
      : path.join(runDir, "d3d12on11.log");
    const result = buildShaderInventory(logPath);
    return { output: JSON.stringify(result, null, 2), outputPath: null };
  }

  const evidence = ingestRun(options);
  const outDir = path.resolve(options.outDir ?? path.join(evidence.runDir, "hela-lab"));
  if (command === "ingest") {
    const contents = JSON.stringify(evidence, null, 2);
    return { output: contents, outputPath: writeOutput(outDir, "run-evidence.json", contents) };
  }
  if (command === "worklist") {
    const result = buildWorklist(evidence);
    const contents = JSON.stringify(result, null, 2);
    return { output: contents, outputPath: writeOutput(outDir, "worklist.json", contents) };
  }
  if (command === "trace") {
    const result = traceRun(evidence);
    const contents = JSON.stringify(result, null, 2);
    return { output: contents, outputPath: writeOutput(outDir, "trace.json", contents) };
  }
  if (command === "verify") {
    const targetPresent =
      options.targetPresent ?? evidence.manager?.target_present ?? evidence.monitor?.capture?.present;
    const result = verifyRun(evidence, targetPresent);
    const contents = JSON.stringify(result, null, 2);
    return { output: contents, outputPath: writeOutput(outDir, "verify.json", contents) };
  }
  if (command === "audit") {
    if (!options.overridesDir) throw new Error("Specificare --overrides <cartella-staged-package>.");
    const overrideData = loadOverrideInventory(path.resolve(options.overridesDir));
    const audit = auditOverrides(evidence, overrideData);
    const lines = [];
    if (overrideData.overrides.length === 0) {
      lines.push(
        `[audit] Nessun override riconosciuto in ${path.resolve(options.overridesDir)}. ` +
        "Attesi: override-inventory.json, hela-pipeline-report.json o candidate-package.json.",
      );
    }
    lines.push(`[audit] Verdict: ${audit.verdict.join(", ")}`);
    lines.push(
      `[audit] Totali -> drawn: ${audit.totals.drawn}, ` +
      `loadedNotDrawn: ${audit.totals.loadedNotDrawn}, neverLoaded: ${audit.totals.neverLoaded}`,
    );
    for (const finding of audit.findings) {
      lines.push(`[audit] Dove correggere (${finding.verdict}): ${finding.fixLocation}`);
    }
    if (audit.neverLoaded.length > 0) {
      lines.push("[audit] Override MAI caricati:");
      for (const override of audit.neverLoaded) {
        lines.push(`  - ${override.hash} (${override.stage}, ${override.origin})`);
      }
    }
    if (audit.loadedNotDrawn.length > 0) {
      lines.push("[audit] Override caricati ma MAI disegnati:");
      for (const override of audit.loadedNotDrawn) {
        lines.push(`  - ${override.hash} (${override.stage}, ${override.origin})`);
      }
    }
    const outputPath = writeOutput(outDir, "audit.json", JSON.stringify(audit, null, 2));
    return { output: lines.join("\n"), outputPath };
  }
  const worklist = buildWorklist(evidence);
  const contents = buildPlan(worklist, evidence.runDir);
  return { output: contents, outputPath: writeOutput(outDir, "plan.txt", contents) };
}

function main() {
  try {
    const result = executeCommand(parseArgs(process.argv.slice(2)));
    console.log(result.output);
    if (result.outputPath) console.error(`\nSalvato: ${result.outputPath}`);
  } catch (error) {
    console.error(`HelLab: ${error.message}`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
