import { readFileSync } from "node:fs";

const BEGIN_RE =
  /SHADER BEGIN stage=(\w+) hash=([0-9a-f]+) bytes=(\d+) DXBC=(\d) DXIL=(\d) legacy=(\d) model=(\d+)_(\d+) RTS0=(\d)/i;
const READY_RE =
  /SHADER READY stage=(\w+) hash=([0-9a-f]+) source=(\S+)/i;
const PLACEHOLDER_RE =
  /SHADER PLACEHOLDER stage=(\w+) hash=([0-9a-f]+) reason=(\S+)/i;
const BLOCKED_RE =
  /SHADER BLOCKED stage=(\w+)(?: hash=([0-9a-f]+))? reason=(\S+)/i;

export function buildShaderInventory(logPath) {
  const lines = readFileSync(logPath, "utf8").split(/\r?\n/);
  const shaders = new Map();
  let unattributedBlockedObservations = 0;

  const ensure = (stage, hash) => {
    const normalizedStage = stage.toUpperCase();
    const normalizedHash = hash.toLowerCase();
    const key = `${normalizedStage}:${normalizedHash}`;
    if (!shaders.has(key)) {
      shaders.set(key, {
        stage: normalizedStage,
        hash: normalizedHash,
        status: "unknown",
        source: null,
        reason: null,
        dxbc: null,
        dxil: null,
        legacy: null,
        model: null,
      });
    }
    return shaders.get(key);
  };

  for (const line of lines) {
    let match;
    if ((match = BEGIN_RE.exec(line))) {
      const [, stage, hash, , dxbc, dxil, legacy, major, minor] = match;
      const shader = ensure(stage, hash);
      shader.dxbc = dxbc === "1";
      shader.dxil = dxil === "1";
      shader.legacy = legacy === "1";
      shader.model = `${major}.${minor}`;
      continue;
    }
    if ((match = READY_RE.exec(line))) {
      const [, stage, hash, source] = match;
      const shader = ensure(stage, hash);
      shader.status = "ready";
      shader.source = source;
      continue;
    }
    if ((match = PLACEHOLDER_RE.exec(line))) {
      const [, stage, hash, reason] = match;
      const shader = ensure(stage, hash);
      shader.status = "placeholder";
      shader.reason = reason;
      continue;
    }
    if ((match = BLOCKED_RE.exec(line))) {
      const [, stage, hash, reason] = match;
      if (!hash) {
        unattributedBlockedObservations += 1;
        continue;
      }
      const shader = ensure(stage, hash);
      shader.status = "blocked";
      shader.reason = reason;
    }
  }

  const byStage = {};
  for (const shader of shaders.values()) {
    const counts = byStage[shader.stage] ??= {
      total: 0,
      nativeSM5: 0,
      override: 0,
      placeholder: 0,
      blocked: 0,
      unknown: 0,
    };
    counts.total += 1;
    if (shader.status === "ready" && shader.source?.startsWith("native-DXBC-SM")) {
      counts.nativeSM5 += 1;
    } else if (shader.status === "ready" && shader.source === "SM5-override") {
      counts.override += 1;
    } else if (shader.status === "placeholder") {
      counts.placeholder += 1;
    } else if (shader.status === "blocked") {
      counts.blocked += 1;
    } else {
      counts.unknown += 1;
    }
  }

  const conversionCoverage = Object.fromEntries(
    Object.entries(byStage).map(([stage, counts]) => {
      const covered = counts.nativeSM5 + counts.override;
      return [
        stage,
        {
          needsConversion: counts.placeholder,
          covered,
          coveragePercent: Math.round((covered / counts.total) * 1000) / 10,
        },
      ];
    }),
  );

  return {
    schema: "hela-lab-shader-inventory/v1",
    totalUniqueShaders: new Set([...shaders.values()].map(shader => shader.hash)).size,
    totalStageShaderRecords: shaders.size,
    unattributedBlockedObservations,
    byStage,
    conversionCoverage,
    limitations: [
      "Counts are unique stage/hash records, not shader creation or draw/dispatch frequencies.",
      "The proxy logs only the first occurrence of each hash globally; identical bytecode used in multiple stages may be attributed only to the first logged stage.",
      "Blocked events without a hash are reported separately and are not included in per-stage unique-shader totals.",
    ],
  };
}
