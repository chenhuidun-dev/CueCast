import type { KeystrokeEvent } from "../types";

export type SubtitleCue = {
  id: number;
  startMs: number;
  endMs: number;
  text: string;
};

export type SubtitleStylePreset = "classic" | "highlight" | "cinema" | "neon";
export type SubtitleSizePreset = "small" | "medium" | "large";

export type SubtitleBurnConfig = {
  enabled: boolean;
  preset: SubtitleStylePreset;
  size: SubtitleSizePreset;
  bottomMarginPct: number; // 0.04..0.24
  /** If true, cue timestamps are in edited (post-cut) timeline; otherwise source timeline. */
  isEditedTimeline: boolean;
};

export const DEFAULT_SUBTITLE_BURN_CONFIG: SubtitleBurnConfig = {
  enabled: false,
  preset: "highlight",
  size: "medium",
  bottomMarginPct: 0.08,
  isEditedTimeline: true,
};

function parseSrtTimeToMs(ts: string): number {
  const m = ts.trim().match(/^(\d{1,4}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!m) return 0;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const s = Number(m[3]);
  const ms = Number(m[4].padEnd(3, "0"));
  return ((h * 60 + min) * 60 + s) * 1000 + ms;
}

/** Parse standard SubRip (.srt) text into sorted SubtitleCue objects. */
export function parseSrt(raw: string): SubtitleCue[] {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  const blocks = normalized.split(/\n{2,}/);
  const cues: SubtitleCue[] = [];
  let nextId = 1;

  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) continue;
    const timeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeIdx < 0) continue;
    const [rawStart, rawEnd] = lines[timeIdx].split("-->");
    if (!rawStart || !rawEnd) continue;
    const startMs = parseSrtTimeToMs(rawStart);
    const endMs = parseSrtTimeToMs(rawEnd);
    const text = lines.slice(timeIdx + 1).join("\n").trim();
    if (!text || endMs <= startMs) continue;
    cues.push({ id: nextId++, startMs, endMs, text });
  }

  cues.sort((a, b) => a.startMs - b.startMs);
  return cues;
}

export function findActiveSubtitleCue(
  cues: SubtitleCue[],
  timeMs: number
): SubtitleCue | null {
  if (cues.length === 0) return null;
  // Binary search for fast O(log N) lookup on multi-hour videos
  let lo = 0;
  let hi = cues.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cue = cues[mid];
    if (timeMs < cue.startMs) {
      hi = mid - 1;
    } else if (timeMs > cue.endMs) {
      lo = mid + 1;
    } else {
      return cue;
    }
  }
  return null;
}

/** Find active keyboard shortcut overlay within its 1.35s display window. */
export function findActiveKeystroke(
  keystrokes: KeystrokeEvent[],
  sourceTimeMs: number
): { event: KeystrokeEvent; alpha: number } | null {
  if (!keystrokes || keystrokes.length === 0) return null;
  const DISPLAY_MS = 1350;
  const FADE_OUT_MS = 260;

  // Binary search for latest keystroke <= sourceTimeMs (O(log N) for 24h+ recordings)
  let lo = 0;
  let hi = keystrokes.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (keystrokes[mid].t_ms <= sourceTimeMs) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  let active: KeystrokeEvent | null = null;
  if (idx >= 0) {
    const ks = keystrokes[idx];
    if (sourceTimeMs - ks.t_ms <= DISPLAY_MS) {
      active = ks;
    }
  }
  if (!active) return null;
  const age = sourceTimeMs - active.t_ms;
  let alpha = 1.0;
  if (age < 110) {
    alpha = age / 110;
  } else if (age > DISPLAY_MS - FADE_OUT_MS) {
    alpha = Math.max(0, (DISPLAY_MS - age) / FADE_OUT_MS);
  }
  return { event: active, alpha };
}

/** Wrap bilingual Chinese/English subtitle text cleanly within maxWidth pixels. */
function wrapSubtitleLines(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const result: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const ch of para) {
      const test = line + ch;
      if (ctx.measureText(test).width > maxWidth && line.length > 0) {
        result.push(line.trim());
        line = ch;
      } else {
        line = test;
      }
    }
    if (line.trim()) result.push(line.trim());
  }
  return result.slice(0, 3);
}

/**
 * Render pro burn-in subtitles onto 2D Canvas (shared 100% WYSIWYG by Preview, 2D Export, and WebGL2 HUD texture!).
 */
export function renderSubtitleOverlay(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  outWidth: number,
  outHeight: number,
  cue: SubtitleCue,
  config: SubtitleBurnConfig
) {
  const baseScale = Math.min(outWidth, outHeight) / 1080;
  const sizePx =
    (config.size === "small" ? 36 : config.size === "large" ? 56 : 46) * baseScale;
  const fontWeight = config.preset === "highlight" || config.preset === "neon" ? 800 : 700;

  ctx.save();
  ctx.font = `${fontWeight} ${Math.round(sizePx)}px "Microsoft YaHei UI", "PingFang SC", "Segoe UI", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  const maxTextW = outWidth * 0.84;
  const lines = wrapSubtitleLines(ctx, cue.text, maxTextW);
  if (lines.length === 0) {
    ctx.restore();
    return;
  }

  const lineHeight = sizePx * 1.32;
  const totalTextH = lines.length * lineHeight;
  const padX = sizePx * 0.56;
  const padY = sizePx * 0.28;
  const maxLineW = Math.max(...lines.map((l) => ctx.measureText(l).width));
  const boxW = Math.min(outWidth * 0.92, maxLineW + padX * 2);
  const boxH = totalTextH + padY * 2;
  const centerX = outWidth / 2;
  const bottomY = outHeight * (1 - config.bottomMarginPct);
  const boxTop = bottomY - boxH;

  if (config.preset === "classic") {
    ctx.fillStyle = "rgba(9, 9, 11, 0.76)";
    ctx.beginPath();
    ctx.roundRect(centerX - boxW / 2, boxTop, boxW, boxH, 14 * baseScale);
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
    ctx.lineWidth = Math.max(1, 1.5 * baseScale);
    ctx.stroke();
  } else if (config.preset === "neon") {
    const grad = ctx.createLinearGradient(
      centerX - boxW / 2,
      boxTop,
      centerX + boxW / 2,
      boxTop + boxH
    );
    grad.addColorStop(0, "rgba(79, 70, 229, 0.90)");
    grad.addColorStop(1, "rgba(124, 58, 237, 0.90)");
    ctx.shadowColor = "rgba(99, 102, 241, 0.55)";
    ctx.shadowBlur = 24 * baseScale;
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.roundRect(centerX - boxW / 2, boxTop, boxW, boxH, 18 * baseScale);
    ctx.fill();
    ctx.shadowBlur = 0;
  }

  lines.forEach((line, idx) => {
    const y = boxTop + padY + lineHeight * (idx + 0.5);
    if (config.preset === "highlight") {
      // Viral yellow bold caption with crisp dark outline + drop shadow
      ctx.lineJoin = "round";
      ctx.lineWidth = Math.max(4, sizePx * 0.16);
      ctx.strokeStyle = "rgba(9, 9, 11, 0.92)";
      ctx.shadowColor = "rgba(0, 0, 0, 0.65)";
      ctx.shadowBlur = 12 * baseScale;
      ctx.shadowOffsetY = 3 * baseScale;
      ctx.strokeText(line, centerX, y);
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = "#fde047";
      ctx.fillText(line, centerX, y);
    } else if (config.preset === "cinema") {
      ctx.shadowColor = "rgba(0, 0, 0, 0.92)";
      ctx.shadowBlur = 14 * baseScale;
      ctx.shadowOffsetY = 3 * baseScale;
      ctx.fillStyle = "#ffffff";
      ctx.fillText(line, centerX, y);
    } else {
      ctx.fillStyle = "#ffffff";
      ctx.fillText(line, centerX, y);
    }
  });

  ctx.restore();
}

/**
 * Render sleek glassmorphic mechanical keycap badge (e.g. `Ctrl` + `S`, `Win` + `V`)
 * in upper-bottom or top-center so it never collides with burn-in subtitles!
 */
export function renderKeystrokeOverlay(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  outWidth: number,
  outHeight: number,
  keystroke: KeystrokeEvent,
  alpha: number,
  hasSubtitlesVisible: boolean
) {
  if (alpha <= 0.01 || keystroke.keys.length === 0) return;
  const scale = Math.min(outWidth, outHeight) / 1080;
  const fontSize = Math.round(28 * scale);

  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
  ctx.font = `700 ${fontSize}px "Segoe UI", "Microsoft YaHei UI", monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  const keyPadX = 18 * scale;
  const keyH = 48 * scale;
  const plusW = 24 * scale;
  const keyWidths = keystroke.keys.map((k) =>
    Math.max(48 * scale, ctx.measureText(k).width + keyPadX * 2)
  );
  const contentW =
    keyWidths.reduce((a, b) => a + b, 0) + Math.max(0, keyWidths.length - 1) * plusW;
  const outerPadX = 20 * scale;
  const outerPadY = 12 * scale;
  const pillW = contentW + outerPadX * 2;
  const pillH = keyH + outerPadY * 2;

  const cx = outWidth / 2;
  // Place cleanly above subtitles when burn-in subtitles are active
  const bottomRatio = hasSubtitlesVisible ? 0.22 : 0.08;
  const yTop = outHeight * (1 - bottomRatio) - pillH;
  const xLeft = cx - pillW / 2;

  // Glass pill backdrop
  ctx.shadowColor = "rgba(0, 0, 0, 0.45)";
  ctx.shadowBlur = 22 * scale;
  ctx.shadowOffsetY = 8 * scale;
  ctx.fillStyle = "rgba(15, 23, 42, 0.84)";
  ctx.beginPath();
  ctx.roundRect(xLeft, yTop, pillW, pillH, 16 * scale);
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  ctx.strokeStyle = "rgba(129, 140, 248, 0.45)";
  ctx.lineWidth = Math.max(1.5, 2 * scale);
  ctx.stroke();

  let curX = xLeft + outerPadX;
  const keyTop = yTop + outerPadY;
  const keyCenterY = keyTop + keyH / 2;

  keystroke.keys.forEach((k, idx) => {
    const kw = keyWidths[idx];
    // Mechanical keycap
    ctx.fillStyle = "rgba(39, 39, 42, 0.95)";
    ctx.beginPath();
    ctx.roundRect(curX, keyTop, kw, keyH, 10 * scale);
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.24)";
    ctx.lineWidth = Math.max(1, 1.5 * scale);
    ctx.stroke();

    ctx.fillStyle = "#f8fafc";
    ctx.fillText(k, curX + kw / 2, keyCenterY);
    curX += kw;

    if (idx < keystroke.keys.length - 1) {
      ctx.fillStyle = "#818cf8";
      ctx.fillText("+", curX + plusW / 2, keyCenterY);
      curX += plusW;
    }
  });

  ctx.restore();
}
