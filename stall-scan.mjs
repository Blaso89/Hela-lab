import { readFileSync } from "node:fs";

const LINE_RE = /^\[(?<ts>[\d:.]+)\]\s+\[tid=(?<tid>\d+)\]\s+(?<rest>.*)$/;

function timestampMilliseconds(timestamp) {
  const [hours, minutes, seconds] = timestamp.split(":").map(Number);
  return ((hours * 60 + minutes) * 60 + seconds) * 1000;
}

function describeEvent(event) {
  if (!event) return null;
  return {
    ts: event.ts,
    tid: event.tid,
    lineNumber: event.lineNumber,
    line: event.rest.trim(),
  };
}

function largestGap(events) {
  const ordered = [...events].sort((a, b) => a.timeMs - b.timeMs || a.lineNumber - b.lineNumber);
  let largest = null;
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    const next = ordered[index];
    const gapMs = next.timeMs - previous.timeMs;
    if (gapMs > (largest?.gapMs ?? 0)) largest = { gapMs, previous, next };
  }
  if (!largest) return null;
  return {
    seconds: Number((largest.gapMs / 1000).toFixed(3)),
    from: describeEvent(largest.previous),
    to: describeEvent(largest.next),
  };
}

function correlateWithTargetDraws(event, targetDraws) {
  let previous = null;
  let next = null;
  for (const draw of targetDraws) {
    if (draw.timeMs <= event.timeMs) previous = draw;
    else {
      next = draw;
      break;
    }
  }
  return {
    secondsSincePreviousTargetDraw: previous
      ? Number(((event.timeMs - previous.timeMs) / 1000).toFixed(3))
      : null,
    previousTargetDraw: describeEvent(previous),
    secondsUntilNextTargetDraw: next
      ? Number(((next.timeMs - event.timeMs) / 1000).toFixed(3))
      : null,
    nextTargetDraw: describeEvent(next),
  };
}

export function scanForStalls(logPath) {
  const lines = readFileSync(logPath, "utf8").split(/\r?\n/);
  const events = [];
  const activityByTid = new Map();

  for (const [index, line] of lines.entries()) {
    const match = LINE_RE.exec(line);
    if (!match) continue;
    const { ts, tid, rest } = match.groups;
    const event = { ts, tid, rest, lineNumber: index + 1, timeMs: timestampMilliseconds(ts) };
    events.push(event);

    const activity = activityByTid.get(tid);
    if (!activity) {
      activityByTid.set(tid, { tid, first: event, last: event, lineCount: 1 });
    } else {
      activity.last = event;
      activity.lineCount += 1;
    }
  }

  const orderedEvents = [...events].sort((a, b) => a.timeMs - b.timeMs || a.lineNumber - b.lineNumber);
  const unimplEvents = orderedEvents.filter(event => /unimpl/i.test(event.rest));
  const targetDraws = orderedEvents.filter(event => /\[TARGET_DRAW_COPY\]/.test(event.rest));
  const executedDataflowDraws = orderedEvents.filter(event =>
    /\[DATAFLOW_DRAW\]/.test(event.rest) && /\boutcome=executed\b/.test(event.rest),
  );
  const logStart = orderedEvents[0] ?? null;
  const logEnd = orderedEvents.at(-1) ?? null;

  return {
    schema: "hela-lab-stall-scan/v1",
    totalLines: lines.length,
    parsedLines: events.length,
    unimplCount: unimplEvents.length,
    unimplEvents: unimplEvents.map(event => ({
      ...describeEvent(event),
      ...correlateWithTargetDraws(event, targetDraws),
    })),
    firstUnimpl: describeEvent(unimplEvents[0]),
    lastLogEvent: describeEvent(logEnd),
    logDurationSeconds: logStart && logEnd
      ? Number(((logEnd.timeMs - logStart.timeMs) / 1000).toFixed(3))
      : 0,
    threadActivity: [...activityByTid.values()]
      .sort((a, b) => b.last.timeMs - a.last.timeMs || a.tid.localeCompare(b.tid))
      .map(activity => ({
        tid: activity.tid,
        lineCount: activity.lineCount,
        firstTs: activity.first.ts,
        lastTs: activity.last.ts,
        lastLine: activity.last.rest.trim(),
      })),
    targetDrawCopyCount: targetDraws.length,
    longestTargetDrawGap: largestGap(targetDraws),
    executedDataflowDrawCount: executedDataflowDraws.length,
    longestExecutedDataflowDrawGap: largestGap(executedDataflowDraws),
    note:
      "Unimpl indica un percorso non implementato/loggato, non prova che abbia causato uno stallo. " +
      "I gap sono misure osservate; senza una soglia configurata non vengono classificati come stall.",
  };
}
