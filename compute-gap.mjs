import { readFileSync } from "node:fs";

const PLACEHOLDER_RE =
  /\bSHADER PLACEHOLDER stage=(?<stage>\w+) hash=(?<hash>[0-9a-f]{16}) reason=(?<reason>\S+) DXBC=(?<dxbc>\d) DXIL=(?<dxil>\d)/i;
const TIMESTAMP_RE = /^\[(?<ts>[\d:.]+)\]\s+\[tid=(?<tid>\d+)\]/;
const COMPUTE_USE_RE =
  /\[COMPUTE_SHADER_USE\]\s+outcome=(?<outcome>\w+)\s+cs=(?<hash>[0-9a-f]{16})\s+missing_mask=\S+\s+dispatch_commands=(?<count>\d+)/i;
const SHADER_USE_EVENT_RE =
  /\[SHADER_USE_EVENT\].*kind=dispatch outcome=(?<outcome>\w+) execution_count=(?<count>\d+) cs=(?<hash>[0-9a-f]{16})/i;
const SHADER_USE_SUMMARY_RE =
  /\[SHADER_USE_SUMMARY\].*dispatch_commands=(?<count>\d+).*omitted_dispatch_commands=(?<omitted>\d+).*overflow_dispatch_commands=(?<overflow>\d+)/i;

function getOrCreateDispatchEntry(dispatches, hash) {
  let entry = dispatches.get(hash);
  if (!entry) {
    entry = { dispatchCount: 0, executedDispatchCount: 0, skippedDispatchCount: 0 };
    dispatches.set(hash, entry);
  }
  return entry;
}

function compareByDispatchCount(a, b) {
  return b.dispatchCount - a.dispatchCount ||
    b.placeholderObservations - a.placeholderObservations ||
    a.hash.localeCompare(b.hash);
}

export function scanComputeGaps(logPath, knownOverrideHashes = new Set(), inventorySource = null) {
  const lines = readFileSync(logPath, "utf8").split(/\r?\n/);
  const placeholders = new Map();
  const heartbeatDispatches = new Map();
  const eventDispatches = new Map();
  const summaries = { windows: 0, dispatchCommands: 0, omittedDispatchCommands: 0, overflowDispatchCommands: 0 };

  for (const line of lines) {
    const placeholderMatch = PLACEHOLDER_RE.exec(line);
    if (placeholderMatch?.groups.stage.toUpperCase() === "CS") {
      const { hash: rawHash, reason, dxbc, dxil } = placeholderMatch.groups;
      const hash = rawHash.toLowerCase();
      const timestampMatch = TIMESTAMP_RE.exec(line);
      let entry = placeholders.get(hash);
      if (!entry) {
        entry = {
          hash,
          stage: "CS",
          reason,
          dxbcPresent: dxbc === "1",
          dxilPresent: dxil === "1",
          placeholderObservations: 0,
          firstTs: timestampMatch?.groups.ts ?? null,
          lastTs: timestampMatch?.groups.ts ?? null,
        };
        placeholders.set(hash, entry);
      }
      entry.placeholderObservations += 1;
      if (timestampMatch) entry.lastTs = timestampMatch.groups.ts;
    }

    const heartbeatMatch = COMPUTE_USE_RE.exec(line);
    if (heartbeatMatch) {
      const { hash: rawHash, outcome, count } = heartbeatMatch.groups;
      const entry = getOrCreateDispatchEntry(heartbeatDispatches, rawHash.toLowerCase());
      const dispatchCount = Number(count);
      entry.dispatchCount += dispatchCount;
      if (outcome.toLowerCase() === "skipped") entry.skippedDispatchCount += dispatchCount;
      else entry.executedDispatchCount += dispatchCount;
    }

    const eventMatch = SHADER_USE_EVENT_RE.exec(line);
    if (eventMatch) {
      const { hash: rawHash, outcome, count } = eventMatch.groups;
      const entry = getOrCreateDispatchEntry(eventDispatches, rawHash.toLowerCase());
      const dispatchCount = Number(count);
      entry.dispatchCount += dispatchCount;
      if (outcome.toLowerCase() === "skipped") entry.skippedDispatchCount += dispatchCount;
      else entry.executedDispatchCount += dispatchCount;
    }

    const summaryMatch = SHADER_USE_SUMMARY_RE.exec(line);
    if (summaryMatch) {
      summaries.windows += 1;
      summaries.dispatchCommands += Number(summaryMatch.groups.count);
      summaries.omittedDispatchCommands += Number(summaryMatch.groups.omitted);
      summaries.overflowDispatchCommands += Number(summaryMatch.groups.overflow);
    }
  }

  const dispatchSource = heartbeatDispatches.size > 0
    ? "compute-shader-use-heartbeat"
    : eventDispatches.size > 0
      ? "recent-shader-use-events"
      : "none";
  const dispatchesByHash = dispatchSource === "compute-shader-use-heartbeat"
    ? heartbeatDispatches
    : eventDispatches;
  const packageCompared = inventorySource !== null;
  const shaders = [...placeholders.values()].map(placeholder => {
    const dispatch = dispatchesByHash.get(placeholder.hash) ??
      { dispatchCount: 0, executedDispatchCount: 0, skippedDispatchCount: 0 };
    return {
      ...placeholder,
      ...dispatch,
      inOverridePackage: packageCompared ? knownOverrideHashes.has(placeholder.hash) : null,
    };
  });

  const missingFromPackage = packageCompared
    ? shaders.filter(shader => !shader.inOverridePackage)
    : [];
  const dispatchedMissing = missingFromPackage
    .filter(shader => shader.dispatchCount > 0)
    .sort(compareByDispatchCount);
  const rankedMissing = [...missingFromPackage].sort(compareByDispatchCount);
  const aggregateDispatchCount = summaries.dispatchCommands;
  const attributedDispatchCount = [...dispatchesByHash.values()]
    .reduce((total, dispatch) => total + dispatch.dispatchCount, 0);

  return {
    schema: "hela-lab-compute-gap/v1",
    inventorySource,
    packageComparisonAvailable: packageCompared,
    knownOverrideCount: packageCompared ? knownOverrideHashes.size : null,
    totalPlaceholderObservations: shaders.reduce(
      (total, shader) => total + shader.placeholderObservations,
      0,
    ),
    totalPlaceholderHashes: shaders.length,
    missingFromPackageCount: packageCompared ? missingFromPackage.length : null,
    missingWithDispatchEvidenceCount: dispatchedMissing.length,
    dispatchEvidence: {
      perHashSource: dispatchSource,
      perHashRecordCount: dispatchesByHash.size,
      perHashDispatchCommands: attributedDispatchCount,
      summaryWindows: summaries.windows,
      summaryDispatchCommands: summaries.windows > 0 ? aggregateDispatchCount : null,
      summaryOmittedDispatchCommands: summaries.windows > 0 ? summaries.omittedDispatchCommands : null,
      summaryOverflowDispatchCommands: summaries.windows > 0 ? summaries.overflowDispatchCommands : null,
    },
    topSuspect: dispatchedMissing[0] ?? null,
    shaders: dispatchedMissing,
    missingWithoutDispatchEvidenceSample: rankedMissing
      .filter(shader => shader.dispatchCount === 0)
      .slice(0, 10),
    missingWithoutDispatchEvidenceOmitted: Math.max(
      0,
      missingFromPackage.filter(shader => shader.dispatchCount === 0).length - 10,
    ),
    note: dispatchSource === "none"
      ? "I marker SHADER PLACEHOLDER registrano la creazione di shader senza bytecode SM5 utilizzabile, non i dispatch. Il log non contiene evidenza per-hash dei dispatch; i conteggi aggregati SHADER_USE_SUMMARY restano separati e non sono attribuiti a uno shader specifico."
      : "dispatchCount deriva dai marker shader-use per-hash; indica comandi dispatch registrati dal proxy, non prova il completamento GPU o un nesso causale con il blocco.",
  };
}
