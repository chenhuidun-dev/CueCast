import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import type { CaptureBounds } from "../types";

const THUMB_W = 480;
const THUMB_H = 270;

type PendingJob = {
  projectDir: string;
  screenPath: string;
  cropRect?: CaptureBounds | null;
  fallbackPath?: string | null;
  resolvers: Array<(url: string | null) => void>;
};

const resolvedCache = new Map<string, string>();
const failedSet = new Set<string>();
const queue: PendingJob[] = [];
let activeProjectDir: string | null = null;
let sharedVideo: HTMLVideoElement | null = null;

export function getCachedThumbnailUrl(projectDir: string): string | null {
  return resolvedCache.get(projectDir) ?? null;
}

export function rememberThumbnailUrl(projectDir: string, url: string) {
  resolvedCache.set(projectDir, url);
  failedSet.delete(projectDir);
}

export function forgetThumbnailUrl(projectDir: string) {
  resolvedCache.delete(projectDir);
  failedSet.delete(projectDir);
}

function drawCoverSource(
  ctx: CanvasRenderingContext2D,
  source: CanvasImageSource,
  vw: number,
  vh: number,
  cropRect?: CaptureBounds | null
) {
  const safeW = vw > 0 ? vw : 1920;
  const safeH = vh > 0 ? vh : 1080;
  const sx = cropRect ? Math.max(0, Math.min(safeW - 1, cropRect.x)) : 0;
  const sy = cropRect ? Math.max(0, Math.min(safeH - 1, cropRect.y)) : 0;
  const sw = cropRect ? Math.max(1, Math.min(safeW - sx, cropRect.width)) : safeW;
  const sh = cropRect ? Math.max(1, Math.min(safeH - sy, cropRect.height)) : safeH;

  const targetAspect = THUMB_W / THUMB_H;
  const srcAspect = sw / sh;

  let drawSx = sx;
  let drawSy = sy;
  let drawSw = sw;
  let drawSh = sh;

  if (srcAspect > targetAspect) {
    drawSw = sh * targetAspect;
    drawSx = sx + (sw - drawSw) * 0.5;
  } else if (srcAspect < targetAspect) {
    drawSh = sw / targetAspect;
    drawSy = sy + (sh - drawSh) * 0.5;
  }

  ctx.fillStyle = "#09090b";
  ctx.fillRect(0, 0, THUMB_W, THUMB_H);
  ctx.drawImage(source, drawSx, drawSy, drawSw, drawSh, 0, 0, THUMB_W, THUMB_H);
}

async function canvasToJpegBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob(
        (blob) => resolve(blob),
        "image/jpeg",
        0.82
      );
    } catch {
      resolve(null);
    }
  });
}

async function persistAndCacheBlob(projectDir: string, blob: Blob): Promise<string> {
  // Show immediately via in-memory object URL (0ms), while persisting thumb.jpg for future sessions.
  const objectUrl = URL.createObjectURL(blob);
  rememberThumbnailUrl(projectDir, objectUrl);

  try {
    const buf = await blob.arrayBuffer();
    await invoke<string>("save_project_thumbnail", new Uint8Array(buf), {
      headers: { "x-project-dir": encodeURIComponent(projectDir) },
    });
  } catch (err) {
    console.warn("[CueCast] save_project_thumbnail failed:", err);
  }
  return objectUrl;
}

function releaseSharedVideo() {
  if (!sharedVideo) return;
  try {
    sharedVideo.pause();
    sharedVideo.removeAttribute("src");
    sharedVideo.load();
  } catch {
    // ignore cleanup errors
  }
}

/**
 * Tier 1: Fast HTMLVideoElement first-frame extractor with CORS enabled (`crossOrigin = "anonymous"`)
 * so drawing `http://asset.localhost/...` onto `<canvas>` never taints the canvas.
 */
async function extractViaVideoElement(
  videoPath: string,
  cropRect?: CaptureBounds | null
): Promise<Blob | null> {
  if (!sharedVideo) {
    sharedVideo = document.createElement("video");
    sharedVideo.muted = true;
    sharedVideo.playsInline = true;
    sharedVideo.preload = "auto";
  }
  const video = sharedVideo;
  // CRITICAL: must be set BEFORE assigning src so Chromium requests CORS headers from asset.localhost!
  video.crossOrigin = "anonymous";

  const waitEvent = (events: string[], timeoutMs: number) =>
    new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        for (const ev of events) {
          video.removeEventListener(ev, onHit);
        }
        video.removeEventListener("error", onErr);
        resolve(ok);
      };
      const onHit = () => done(true);
      const onErr = () => done(false);
      for (const ev of events) {
        video.addEventListener(ev, onHit, { once: true });
      }
      video.addEventListener("error", onErr, { once: true });
      const timer = window.setTimeout(() => done(false), timeoutMs);
    });

  try {
    const loadPromise = waitEvent(["loadeddata", "canplay"], 5000);
    video.src = convertFileSrc(videoPath);
    video.load();
    const loaded = await loadPromise;
    if (!loaded || video.videoWidth <= 0 || video.videoHeight <= 0) {
      releaseSharedVideo();
      return null;
    }

    // Gently nudge past t=0 if duration allows, to avoid occasional all-black initial GOP frame.
    const dur = Number.isFinite(video.duration) ? video.duration : 0;
    if (dur > 0.35) {
      const targetSec = Math.min(0.25, dur * 0.1);
      const seekPromise = waitEvent(["seeked"], 2000);
      video.currentTime = targetSec;
      await seekPromise;
    }

    const canvas = document.createElement("canvas");
    canvas.width = THUMB_W;
    canvas.height = THUMB_H;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) {
      releaseSharedVideo();
      return null;
    }

    drawCoverSource(ctx, video, video.videoWidth, video.videoHeight, cropRect);
    releaseSharedVideo();

    return await canvasToJpegBlob(canvas);
  } catch {
    releaseSharedVideo();
    return null;
  }
}

/**
 * Tier 2: 100% CORS-immune WebCodecs fallback via `mediabunny` (`UrlSource` + `VideoSampleSink`).
 * Decodes only a single keyframe and disposes immediately.
 */
async function extractViaMediabunny(
  videoPath: string,
  cropRect?: CaptureBounds | null
): Promise<Blob | null> {
  let input: { dispose?: () => void; getPrimaryVideoTrack: () => Promise<unknown> } | null = null;
  try {
    const mb = await import("mediabunny");
    const url = convertFileSrc(videoPath);
    const inst = new mb.Input({
      source: new mb.UrlSource(url),
      formats: mb.ALL_FORMATS,
    });
    input = inst;

    const videoTrack = await inst.getPrimaryVideoTrack();
    if (!videoTrack) return null;

    const sink = new mb.VideoSampleSink(videoTrack);
    let sample = await sink.getSample(0.15).catch(() => null);
    if (!sample) {
      sample = await sink.getSample(0).catch(() => null);
    }
    if (!sample) return null;

    try {
      const canvas = document.createElement("canvas");
      canvas.width = THUMB_W;
      canvas.height = THUMB_H;
      const ctx = canvas.getContext("2d", { alpha: false });
      if (!ctx) return null;
      drawCoverSource(
        ctx,
        sample.toCanvasImageSource(),
        sample.displayWidth,
        sample.displayHeight,
        cropRect
      );
      return await canvasToJpegBlob(canvas);
    } finally {
      sample.close();
    }
  } catch (err) {
    console.warn("[CueCast] mediabunny thumbnail fallback failed:", err);
    return null;
  } finally {
    try {
      input?.dispose?.();
    } catch {
      // ignore
    }
  }
}

async function extractThumbnailSerial(job: PendingJob): Promise<string | null> {
  const candidates: Array<{ path: string; crop?: CaptureBounds | null }> = [
    { path: job.screenPath, crop: job.cropRect },
  ];
  if (job.fallbackPath && job.fallbackPath !== job.screenPath) {
    candidates.push({ path: job.fallbackPath, crop: null });
  }

  for (const c of candidates) {
    let blob = await extractViaVideoElement(c.path, c.crop);
    if (!blob) {
      blob = await extractViaMediabunny(c.path, c.crop);
    }
    if (blob && blob.size > 0) {
      return await persistAndCacheBlob(job.projectDir, blob);
    }
  }
  return null;
}

function pumpQueue() {
  if (activeProjectDir !== null || queue.length === 0) return;
  const next = queue.shift()!;
  activeProjectDir = next.projectDir;

  void extractThumbnailSerial(next).then((url) => {
    if (!url) {
      failedSet.add(next.projectDir);
    }
    for (const r of next.resolvers) {
      r(url);
    }
    activeProjectDir = null;
    if (queue.length > 0) {
      window.setTimeout(pumpQueue, 12);
    }
  });
}

/**
 * Request a persistent first-frame thumbnail via the strict concurrency-1 serial queue.
 */
export function requestProjectThumbnail(
  projectDir: string,
  screenPath: string,
  cropRect?: CaptureBounds | null,
  fallbackPath?: string | null
): Promise<string | null> {
  const cached = resolvedCache.get(projectDir);
  if (cached) return Promise.resolve(cached);
  if (failedSet.has(projectDir)) return Promise.resolve(null);

  return new Promise((resolve) => {
    const existing = queue.find((j) => j.projectDir === projectDir);
    if (existing) {
      existing.resolvers.push(resolve);
      return;
    }
    queue.push({
      projectDir,
      screenPath,
      cropRect,
      fallbackPath,
      resolvers: [resolve],
    });
    pumpQueue();
  });
}

/**
 * Cancel a queued (not yet running) thumbnail request when a card scrolls out of view.
 */
export function cancelProjectThumbnail(projectDir: string) {
  const idx = queue.findIndex((j) => j.projectDir === projectDir);
  if (idx >= 0) {
    const [removed] = queue.splice(idx, 1);
    for (const r of removed.resolvers) {
      r(null);
    }
  }
}
