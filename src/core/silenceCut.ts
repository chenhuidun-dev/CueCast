import type { DecodedPcmWav } from "./wavMix";

export type TimeRange = {
  startMs: number;
  endMs: number;
};

export type SilenceDetectOptions = {
  thresholdDb?: number; // default -36 dB
  minSilenceMs?: number; // default 650 ms
  paddingMs?: number; // default 140 ms kept on each side
};

/**
 * Analyze a PCM WAV track in 20ms RMS windows and detect dead-air / long silence cuts,
 * preserving natural breath padding on both sides.
 */
export function detectSilenceCuts(
  wav: DecodedPcmWav,
  options: SilenceDetectOptions = {}
): TimeRange[] {
  const thresholdDb = options.thresholdDb ?? -36;
  const minSilenceMs = options.minSilenceMs ?? 650;
  const paddingMs = options.paddingMs ?? 140;

  if (wav.frames === 0 || wav.sampleRate <= 0) return [];

  const thresholdLin = Math.pow(10, thresholdDb / 20);
  const windowMs = 20;
  const windowFrames = Math.max(1, Math.round((wav.sampleRate * windowMs) / 1000));
  const totalWindows = Math.floor(wav.frames / windowFrames);
  const cuts: TimeRange[] = [];

  let silentStartWin: number | null = null;

  for (let w = 0; w < totalWindows; w++) {
    const startFrame = w * windowFrames;
    const endFrame = Math.min(wav.frames, startFrame + windowFrames);
    let sumSq = 0;
    let count = 0;

    for (let f = startFrame; f < endFrame; f++) {
      let s = 0;
      for (let ch = 0; ch < wav.channels; ch++) {
        s += wav.interleaved[f * wav.channels + ch];
      }
      s /= Math.max(1, wav.channels);
      sumSq += s * s;
      count += 1;
    }

    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    const isSilent = rms < thresholdLin;

    if (isSilent) {
      if (silentStartWin === null) silentStartWin = w;
    } else if (silentStartWin !== null) {
      const rawStartMs = silentStartWin * windowMs;
      const rawEndMs = w * windowMs;
      if (rawEndMs - rawStartMs >= minSilenceMs) {
        const cutStart = rawStartMs + paddingMs;
        const cutEnd = rawEndMs - paddingMs;
        if (cutEnd > cutStart + 80) {
          cuts.push({ startMs: cutStart, endMs: cutEnd });
        }
      }
      silentStartWin = null;
    }
  }

  // Handle trailing silence at end of recording
  if (silentStartWin !== null) {
    const rawStartMs = silentStartWin * windowMs;
    const rawEndMs = Math.round((wav.frames / wav.sampleRate) * 1000);
    if (rawEndMs - rawStartMs >= minSilenceMs) {
      const cutStart = rawStartMs + paddingMs;
      const cutEnd = rawEndMs;
      if (cutEnd > cutStart + 120) {
        cuts.push({ startMs: cutStart, endMs: cutEnd });
      }
    }
  }

  return cuts;
}

/** Merge overlapping/adjacent cut intervals (trim head/tail + paused gaps + silence cuts + manual cuts). */
export function mergeTimeRanges(ranges: TimeRange[], maxDurationMs?: number): TimeRange[] {
  const cleaned = ranges
    .map((r) => ({
      startMs: Math.max(0, r.startMs),
      endMs: maxDurationMs !== undefined ? Math.min(maxDurationMs, r.endMs) : r.endMs,
    }))
    .filter((r) => r.endMs > r.startMs + 20)
    .sort((a, b) => a.startMs - b.startMs);

  const merged: TimeRange[] = [];
  for (const r of cleaned) {
    const last = merged[merged.length - 1];
    if (last && r.startMs <= last.endMs + 25) {
      last.endMs = Math.max(last.endMs, r.endMs);
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

/** Invert cut ranges into kept active speech ranges. */
export function buildKeptSegments(totalDurationMs: number, cuts: TimeRange[]): TimeRange[] {
  if (totalDurationMs <= 0) return [];
  const sorted = [...cuts]
    .filter((c) => c.endMs > c.startMs)
    .sort((a, b) => a.startMs - b.startMs);

  const kept: TimeRange[] = [];
  let cursor = 0;
  for (const cut of sorted) {
    const cs = Math.max(cursor, Math.min(totalDurationMs, cut.startMs));
    const ce = Math.max(cs, Math.min(totalDurationMs, cut.endMs));
    if (cs > cursor + 10) {
      kept.push({ startMs: cursor, endMs: cs });
    }
    cursor = Math.max(cursor, ce);
  }
  if (totalDurationMs > cursor + 10) {
    kept.push({ startMs: cursor, endMs: totalDurationMs });
  }
  return kept.length > 0 ? kept : [{ startMs: 0, endMs: totalDurationMs }];
}

export function totalCutDurationMs(cuts: TimeRange[]): number {
  return cuts.reduce((acc, c) => acc + Math.max(0, c.endMs - c.startMs), 0);
}

/** Map a source timestamp into the edited (silence-removed) timeline, or null if inside a cut.
 * Uses binary search to find position in O(log N) for multi-hour timelines with thousands of cuts. */
export function mapSourceToEditedMs(sourceMs: number, cuts: TimeRange[]): number | null {
  const n = cuts.length;
  if (n === 0) return Math.max(0, sourceMs);

  // Binary search for the first cut with endMs > sourceMs
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cuts[mid].endMs <= sourceMs) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  if (lo < n && sourceMs >= cuts[lo].startMs && sourceMs < cuts[lo].endMs) {
    return null;
  }

  let removedBefore = 0;
  for (let i = 0; i < lo; i++) {
    removedBefore += cuts[i].endMs - cuts[i].startMs;
  }
  return Math.max(0, sourceMs - removedBefore);
}

/** Map an edited timestamp back to the original source video timestamp. */
export function mapEditedToSourceMs(editedMs: number, cuts: TimeRange[]): number {
  let sourceMs = editedMs;
  for (const cut of cuts) {
    if (sourceMs >= cut.startMs) {
      sourceMs += cut.endMs - cut.startMs;
    } else {
      break;
    }
  }
  return sourceMs;
}

function formatSrtTimestamp(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3_600_000)
    .toString()
    .padStart(2, "0");
  const mins = Math.floor((safe % 3_600_000) / 60_000)
    .toString()
    .padStart(2, "0");
  const secs = Math.floor((safe % 60_000) / 1000)
    .toString()
    .padStart(2, "0");
  const millis = (safe % 1000).toString().padStart(3, "0");
  return `${hours}:${mins}:${secs},${millis}`;
}

/**
 * Generate an SRT subtitle file by aligning teleprompter script lines proportionally
 * across the active spoken timeline (after optional silence cuts).
 */
export function generateSrtFromScript(
  scriptText: string,
  keptSegments: TimeRange[],
  useEditedTimeline = true
): string {
  const lines = scriptText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("---"));

  if (lines.length === 0 || keptSegments.length === 0) {
    return "";
  }

  // Build flat active timeline intervals
  const intervals: { editedStart: number; editedEnd: number; srcStart: number; srcEnd: number }[] =
    [];
  let acc = 0;
  for (const seg of keptSegments) {
    const dur = Math.max(0, seg.endMs - seg.startMs);
    if (dur <= 0) continue;
    intervals.push({
      editedStart: acc,
      editedEnd: acc + dur,
      srcStart: seg.startMs,
      srcEnd: seg.endMs,
    });
    acc += dur;
  }

  const totalActiveMs = acc;
  if (totalActiveMs <= 0) return "";

  const editedToDisplay = (edMs: number): number => {
    if (useEditedTimeline) return edMs;
    for (const iv of intervals) {
      if (edMs <= iv.editedEnd) {
        return iv.srcStart + (edMs - iv.editedStart);
      }
    }
    return intervals[intervals.length - 1].srcEnd;
  };

  const weights = lines.map((l) => Math.max(2, l.replace(/\s+/g, "").length));
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  const blocks: string[] = [];
  let cursorMs = 0;

  for (let i = 0; i < lines.length; i++) {
    const segDur = (weights[i] / totalWeight) * totalActiveMs;
    const startMs = editedToDisplay(cursorMs);
    const endMs = editedToDisplay(Math.min(totalActiveMs, cursorMs + Math.max(300, segDur - 40)));
    cursorMs += segDur;

    blocks.push(
      `${i + 1}\n${formatSrtTimestamp(startMs)} --> ${formatSrtTimestamp(endMs)}\n${lines[i]}`
    );
  }

  return blocks.join("\n\n") + "\n";
}
