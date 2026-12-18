import type { MouseEventItem } from "../types";

export type ZoomSegment = {
  id: string;
  startMs: number;
  endMs: number;
  targetX: number; // normalized [0, 1]
  targetY: number; // normalized [0, 1]
  scale: number; // e.g. 1.65
};

export type AutoZoomOptions = {
  defaultScale?: number;
  leadInMs?: number;
  tailOutMs?: number;
  mergeGapMs?: number;
  mergeDistance?: number;
};

export type CameraEvalState = {
  zoom: number;
  focusX: number; // normalized [0, 1]
  focusY: number; // normalized [0, 1]
  cursorX: number;
  cursorY: number;
  cursorVisible: boolean;
  clickRipple: number; // 0 = no ripple, (0..1] = expanding ripple progress
};

export type ClampedViewport = {
  sx: number; // normalized source left [0, 1]
  sy: number; // normalized source top [0, 1]
  sw: number; // normalized source width (0, 1]
  sh: number; // normalized source height (0, 1]
};

/** Smooth quintic ease-in-out (feels springy and cinematic without overshoot jitter). */
export function easeInOutQuint(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c < 0.5 ? 16 * c * c * c * c * c : 1 - Math.pow(-2 * c + 2, 5) / 2;
}

/**
 * Clamp the zoomed viewport strictly inside [0, 1] x [0, 1] so zooming near edges
 * never reveals black borders.
 */
export function computeClampedViewport(
  focusX: number,
  focusY: number,
  zoom: number
): ClampedViewport {
  const safeZoom = Math.max(1, zoom);
  const sw = 1 / safeZoom;
  const sh = 1 / safeZoom;
  const halfW = sw / 2;
  const halfH = sh / 2;
  const cx = Math.max(halfW, Math.min(1 - halfW, focusX));
  const cy = Math.max(halfH, Math.min(1 - halfH, focusY));
  return {
    sx: cx - halfW,
    sy: cy - halfH,
    sw,
    sh,
  };
}

/**
 * Cluster real mouse-down click events into smooth, non-overlapping auto-zoom segments.
 */
export function generateAutoZoomSegments(
  events: MouseEventItem[],
  durationMs: number,
  options: AutoZoomOptions = {}
): ZoomSegment[] {
  const defaultScale = options.defaultScale ?? 1.65;
  const leadInMs = options.leadInMs ?? 380;
  const tailOutMs = options.tailOutMs ?? 1350;
  const mergeGapMs = options.mergeGapMs ?? 2100;
  const mergeDistance = options.mergeDistance ?? 0.28;

  const clicks = events
    .filter((e) => e.kind === "down" && e.inside)
    .sort((a, b) => a.t_ms - b.t_ms);

  if (clicks.length === 0 || durationMs <= 0) {
    return [];
  }

  type Cluster = {
    firstMs: number;
    lastMs: number;
    sumX: number;
    sumY: number;
    count: number;
    lastX: number;
    lastY: number;
  };

  const clusters: Cluster[] = [];
  for (const click of clicks) {
    const prev = clusters[clusters.length - 1];
    if (prev) {
      const dt = click.t_ms - prev.lastMs;
      const dist = Math.hypot(click.x - prev.lastX, click.y - prev.lastY);
      if (dt <= mergeGapMs && dist <= mergeDistance) {
        prev.lastMs = click.t_ms;
        prev.sumX += click.x;
        prev.sumY += click.y;
        prev.count += 1;
        prev.lastX = click.x;
        prev.lastY = click.y;
        continue;
      }
    }
    clusters.push({
      firstMs: click.t_ms,
      lastMs: click.t_ms,
      sumX: click.x,
      sumY: click.y,
      count: 1,
      lastX: click.x,
      lastY: click.y,
    });
  }

  const segments: ZoomSegment[] = [];
  for (let i = 0; i < clusters.length; i++) {
    const c = clusters[i];
    let startMs = Math.max(0, c.firstMs - leadInMs);
    let endMs = Math.min(durationMs, c.lastMs + tailOutMs);

    // Ensure minimum viewable duration
    if (endMs - startMs < 900) {
      endMs = Math.min(durationMs, startMs + 900);
    }

    // Prevent overlap with previous segment
    const prev = segments[segments.length - 1];
    if (prev && startMs < prev.endMs) {
      const mid = Math.round((prev.endMs + startMs) / 2);
      prev.endMs = Math.max(prev.startMs + 300, mid);
      startMs = prev.endMs;
    }

    if (endMs > startMs + 250) {
      segments.push({
        id: `zoom_${i + 1}_${startMs}`,
        startMs,
        endMs,
        targetX: c.sumX / c.count,
        targetY: c.sumY / c.count,
        scale: defaultScale,
      });
    }
  }

  return segments;
}

/**
 * Evaluate smoothed cursor position, click ripple progress, and zoom focus at timestamp tMs.
 */
export function evaluateCameraAtTime(
  tMs: number,
  segments: ZoomSegment[],
  events: MouseEventItem[]
): CameraEvalState {
  // 1. Evaluate zoom & focus from active segment using O(log N) binary search (zero per-frame sort/alloc!)
  let zoom = 1.0;
  let focusX = 0.5;
  let focusY = 0.5;

  if (segments.length > 0) {
    let activeSeg: ZoomSegment | null = null;
    // Fast binary search when segments are sorted (guaranteed by generateAutoZoomSegments & drag sort)
    let lo = 0;
    let hi = segments.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = segments[mid];
      if (tMs < s.startMs) {
        hi = mid - 1;
      } else if (tMs > s.endMs) {
        lo = mid + 1;
      } else {
        activeSeg = s;
        break;
      }
    }

    if (activeSeg) {
      const segDur = Math.max(1, activeSeg.endMs - activeSeg.startMs);
      const transMs = Math.min(440, segDur * 0.35);

      let weight = 1.0;
      if (tMs < activeSeg.startMs + transMs) {
        weight = easeInOutQuint((tMs - activeSeg.startMs) / transMs);
      } else if (tMs > activeSeg.endMs - transMs) {
        weight = easeInOutQuint((activeSeg.endMs - tMs) / transMs);
      }

      zoom = 1.0 + (activeSeg.scale - 1.0) * weight;
      focusX = 0.5 + (activeSeg.targetX - 0.5) * weight;
      focusY = 0.5 + (activeSeg.targetY - 0.5) * weight;
    }
  }

  // 2. Evaluate smoothed cursor position using a short trailing moving average (~70ms)
  let cursorX = 0.5;
  let cursorY = 0.5;
  let cursorVisible = false;
  let clickRipple = 0;

  if (events.length > 0) {
    // Binary search for latest event <= tMs
    let lo = 0;
    let hi = events.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (events[mid].t_ms <= tMs) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (idx >= 0) {
      const windowMs = 75;
      let sumX = 0;
      let sumY = 0;
      let weightSum = 0;

      for (let i = idx; i >= 0 && tMs - events[i].t_ms <= windowMs; i--) {
        const age = tMs - events[i].t_ms;
        const w = 1 - age / (windowMs + 1);
        sumX += events[i].x * w;
        sumY += events[i].y * w;
        weightSum += w;
      }

      if (weightSum > 0) {
        cursorX = sumX / weightSum;
        cursorY = sumY / weightSum;
        cursorVisible = events[idx].inside;
      } else {
        cursorX = events[idx].x;
        cursorY = events[idx].y;
        cursorVisible = events[idx].inside;
      }

      // Check for recent click within 380ms for ripple animation
      const rippleDurMs = 380;
      for (let i = idx; i >= 0 && tMs - events[i].t_ms <= rippleDurMs; i--) {
        if (events[i].kind === "down" && events[i].inside) {
          clickRipple = Math.max(0.01, (tMs - events[i].t_ms) / rippleDurMs);
          break;
        }
      }
    }
  }

  return {
    zoom,
    focusX,
    focusY,
    cursorX,
    cursorY,
    cursorVisible,
    clickRipple,
  };
}
