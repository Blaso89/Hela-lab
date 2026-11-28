import fs from "node:fs";
import path from "node:path";

const TIMESTAMP_RE = /^\[(?<ts>\d{1,2}:\d{2}:\d{2}(?:\.\d+)?)\]/;
const SHADER_ACTIVITY_RE = /\bSHADER (BEGIN|READY|PLACEHOLDER|BLOCKED)\b/;
const BACKBUFFER_SOURCE_DRAW_RE = /\[TARGET_DRAW_COPY\].*\bps=(?<ps>[0-9a-f]+)/i;
const DAY_MS = 24 * 60 * 60 * 1000;

function parseClockMilliseconds(timestamp) {
  const [hours, minutes, seconds] = timestamp.split(":").map(Number);
  if (
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes) ||
    !Number.isFinite(seconds) ||
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59 ||
    seconds < 0 ||
    seconds >= 60
  ) {
    throw new Error(`Timestamp log non valido: ${timestamp}`);
  }
  return Math.round(((hours * 60 + minutes) * 60 + seconds) * 1000);
}

function parseStatus(statusPath) {
  if (!fs.existsSync(statusPath)) return null;
  const raw = fs.readFileSync(statusPath, "utf8").replace(/^\uFEFF/, "");
  let status;
  try {
    status = JSON.parse(raw);
  } catch (error) {
    throw new Error(`JSON non valido in ${statusPath}: ${error.message}`);
  }
  const game = status?.game ?? {};
  return {
    forceTerminated: game.force_terminated_by_launcher ?? null,
    shutdownRequested: game.shutdown_requested_by_launcher ?? null,
    exitCode: game.exit_code_after_cleanup ?? null,
  };
}

function describeTail(drawCopies, writers) {
  if (drawCopies === 0) {
    return "Nessun TARGET_DRAW_COPY osservato dopo l'ultimo marker shader; il tempo calcolato è solo la coda timestampata del log e non prova un hang.";
  }
  if (writers.length <= 1) {
    return `Osservati ${drawCopies} TARGET_DRAW_COPY dopo l'ultimo marker shader con ${writers.length} hash PS distinti; il conteggio non prova che i draw abbiano prodotto contenuto visibile.`;
  }
  return `Osservati ${drawCopies} TARGET_DRAW_COPY dopo l'ultimo marker shader con ${writers.length} hash PS distinti; verificare se rappresentano overlay o contenuto di gioco. Il conteggio non prova la contribuzione visiva.`;
}

export function computeHangWindow(runDir, logFileName = "d3d12on11.log") {
  const logPath = path.isAbsolute(logFileName)
    ? logFileName
    : path.join(runDir, logFileName);
  const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/);

  let dayOffset = 0;
  let previousClockMs = null;
  let lastShaderActivity = null;
  let lastLogTimestamp = null;

  for (const [index, line] of lines.entries()) {
    const timestampMatch = TIMESTAMP_RE.exec(line);
    if (!timestampMatch) continue;

    const clockMs = parseClockMilliseconds(timestampMatch.groups.ts);
    if (previousClockMs !== null && previousClockMs - clockMs > DAY_MS / 2) {
      dayOffset += DAY_MS;
    }
    previousClockMs = clockMs;
    const timestamp = {
      ts: timestampMatch.groups.ts,
      timeMs: dayOffset + clockMs,
    };
    lastLogTimestamp = timestamp;

    if (SHADER_ACTIVITY_RE.test(line)) {
      lastShaderActivity = {
        index,
        ...timestamp,
        line: line.trim(),
      };
    }
  }

  const writerCounts = new Map();
  let drawCopiesAfterInit = 0;
  if (lastShaderActivity) {
    for (let index = lastShaderActivity.index + 1; index < lines.length; index += 1) {
      const line = lines[index];
      const drawMatch = BACKBUFFER_SOURCE_DRAW_RE.exec(line);
      if (!drawMatch) continue;

      const hash = drawMatch.groups.ps.toLowerCase();
      writerCounts.set(hash, (writerCounts.get(hash) ?? 0) + 1);
      drawCopiesAfterInit += 1;
    }
  }

  const writers = [...writerCounts.entries()]
    .map(([ps, count]) => ({ ps, count }))
    .sort((left, right) => right.count - left.count || left.ps.localeCompare(right.ps));
  const rawDurationMs = lastShaderActivity && lastLogTimestamp
    ? lastLogTimestamp.timeMs - lastShaderActivity.timeMs
    : null;
  const durationMs = rawDurationMs !== null && rawDurationMs >= 0
    ? rawDurationMs
    : null;
  const statusPath = path.join(runDir, "process-status.json");

  return {
    schema: "hela-lab-hang-window/v1",
    lastShaderInitActivity: lastShaderActivity
      ? { ts: lastShaderActivity.ts, line: lastShaderActivity.line }
      : { ts: null, line: null },
    lastLogTs: lastLogTimestamp?.ts ?? null,
    approximatePostInitIdleSeconds: durationMs === null
      ? null
      : Number((durationMs / 1000).toFixed(3)),
    distinctBackbufferWritersAfterInit: writers,
    drawCopiesAfterLastShaderActivity: drawCopiesAfterInit,
    launcherTermination: parseStatus(statusPath),
    interpretation: !lastShaderActivity
      ? "Nessun marker shader timestampato trovato; non è possibile definire la finestra post-init."
      : rawDurationMs !== null && rawDurationMs < 0
        ? "La sequenza timestampata non è monotona dopo l'ultimo marker shader; la durata non è calcolabile in modo affidabile."
        : describeTail(drawCopiesAfterInit, writers),
  };
}
