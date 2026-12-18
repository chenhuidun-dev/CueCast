import { computeClampedViewport, type CameraEvalState } from "./autoZoom";
import {
  renderKeystrokeOverlay,
  renderSubtitleOverlay,
  type SubtitleBurnConfig,
  type SubtitleCue,
} from "./subtitles";
import type { AspectRatioPreset, CaptureBounds, KeystrokeEvent } from "../types";

export type BackgroundPreset = {
  id: string;
  name: string;
  stops: [string, string, string];
  glowColor: string;
};

export const STUDIO_BACKGROUNDS: BackgroundPreset[] = [
  {
    id: "indigo-aura",
    name: "深靛极光",
    stops: ["#1e1b4b", "#312e81", "#0f172a"],
    glowColor: "rgba(129, 140, 248, 0.30)",
  },
  {
    id: "sunset-coral",
    name: "落日珊瑚",
    stops: ["#4c1d95", "#be185d", "#fb923c"],
    glowColor: "rgba(251, 146, 60, 0.28)",
  },
  {
    id: "emerald-mist",
    name: "翡翠青岚",
    stops: ["#064e3b", "#0f766e", "#0f172a"],
    glowColor: "rgba(52, 211, 153, 0.25)",
  },
  {
    id: "ocean-cobalt",
    name: "深海钴蓝",
    stops: ["#0c4a6e", "#1d4ed8", "#1e1b4b"],
    glowColor: "rgba(56, 189, 248, 0.28)",
  },
  {
    id: "rose-velvet",
    name: "暗夜玫瑰",
    stops: ["#3b0764", "#881337", "#18181b"],
    glowColor: "rgba(244, 114, 182, 0.24)",
  },
  {
    id: "warm-sand",
    name: "极简浅灰",
    stops: ["#e2e8f0", "#cbd5e1", "#94a3b8"],
    glowColor: "rgba(255, 255, 255, 0.45)",
  },
  {
    id: "midnight-carbon",
    name: "炭黑影棚",
    stops: ["#18181b", "#27272a", "#09090b"],
    glowColor: "rgba(161, 161, 170, 0.16)",
  },
  {
    id: "pure-black",
    name: "纯黑无边距",
    stops: ["#000000", "#000000", "#000000"],
    glowColor: "rgba(0, 0, 0, 0)",
  },
];

export type PipShape = "circle" | "rounded" | "rectangle";
export type PipCorner = "bottom-right" | "bottom-left" | "top-right" | "top-left";

export type EditorStyleConfig = {
  aspectRatio: AspectRatioPreset;
  backgroundId: string;
  bgImagePath: string | null;
  paddingPct: number; // 0..0.14
  borderRadius: number; // 0..36 px (at 1080p scale)
  shadowIntensity: number; // 0..1
  showCursor: boolean;
  cursorScale: number; // 0.7..1.8
  showClickRipple: boolean;
  showKeystrokes: boolean;
  pipEnabled: boolean;
  pipShape: PipShape;
  pipCorner: PipCorner;
  pipSizeRatio: number; // 0.14..0.32 of output height
  pipMirror: boolean;
  pipAutoDodge: boolean;
  micGain: number; // 0..2.0
  systemGain: number; // 0..2.0
  autoDucking: boolean;
  duckingDb: number; // -20..-4 dB
  loudnessNormalize: boolean;
};

export const DEFAULT_EDITOR_STYLE: EditorStyleConfig = {
  aspectRatio: "16:9",
  backgroundId: "indigo-aura",
  bgImagePath: null,
  paddingPct: 0.06,
  borderRadius: 20,
  shadowIntensity: 0.75,
  showCursor: true,
  cursorScale: 1.15,
  showClickRipple: true,
  showKeystrokes: true,
  pipEnabled: true,
  pipShape: "circle",
  pipCorner: "bottom-right",
  pipSizeRatio: 0.22,
  pipMirror: true,
  pipAutoDodge: false,
  micGain: 1.0,
  systemGain: 0.75,
  autoDucking: true,
  duckingDb: -12,
  loudnessNormalize: true,
};

export type FrameOverlays = {
  bgImage?: { source: CanvasImageSource; width: number; height: number; key: string } | null;
  activeSubtitle?: SubtitleCue | null;
  subtitleConfig?: SubtitleBurnConfig;
  activeKeystroke?: { event: KeystrokeEvent; alpha: number } | null;
};

export type DrawableMedia = {
  source: CanvasImageSource;
  width: number;
  height: number;
  /** Optional physical pixel crop inside source (used for custom region recordings). */
  crop?: CaptureBounds | null;
};

function createScratchCanvas(
  w: number,
  h: number
): OffscreenCanvas | HTMLCanvasElement | null {
  if (typeof OffscreenCanvas !== "undefined") {
    return new OffscreenCanvas(w, h);
  }
  if (typeof document !== "undefined") {
    const el = document.createElement("canvas");
    el.width = w;
    el.height = h;
    return el;
  }
  return null;
}

/**
 * High-speed compositor cache:
 * 1. Pre-bakes a rounded-hole backdrop OVERLAY (gradient + glow + 48px Gaussian shadow +
 *    punched rounded cutout via `destination-out` + glass rim) ONCE.
 *    Drawing the screen unclipped and stamping this overlay on top eliminates expensive
 *    per-frame `ctx.roundRect() + ctx.clip()` anti-aliased stencil masking on 4K/1080p frames!
 * 2. Pre-bakes the PiP drop-shadow sprite ONCE per PiP size.
 */
export class CompositorCache {
  private overlayKey = "";
  private overlayCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  private pipShadowKey = "";
  private pipShadowCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  private pipShadowPad = 0;
  private pipUnderlayCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  private pipUnderlayRect: { x: number; y: number; w: number; h: number } | null = null;

  getFrameOverlay(
    outWidth: number,
    outHeight: number,
    bg: BackgroundPreset,
    cardX: number,
    cardY: number,
    cardW: number,
    cardH: number,
    radius: number,
    paddingPct: number,
    shadowIntensity: number,
    bgImage?: { source: CanvasImageSource; width: number; height: number; key: string } | null
  ): OffscreenCanvas | HTMLCanvasElement | null {
    const imgKey = bgImage ? bgImage.key : "";
    const key = `${outWidth}x${outHeight}|${bg.id}|${imgKey}|${cardX},${cardY},${cardW},${cardH}|${radius}|${paddingPct.toFixed(
      3
    )}|${shadowIntensity.toFixed(2)}`;
    if (this.overlayCanvas && this.overlayKey === key) {
      return this.overlayCanvas;
    }

    const canvas = createScratchCanvas(outWidth, outHeight);
    if (!canvas) return null;
    const ctx = canvas.getContext("2d") as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null;
    if (!ctx) return null;

    const scaleFactor = Math.min(outWidth, outHeight) / 1080;

    // 1. Custom Wallpaper Image (object-fit: cover) OR Linear Gradient Backdrop
    if (bgImage && bgImage.width > 0 && bgImage.height > 0) {
      const imgAspect = bgImage.width / bgImage.height;
      const outAspect = outWidth / Math.max(1, outHeight);
      let sx = 0;
      let sy = 0;
      let sw = bgImage.width;
      let sh = bgImage.height;
      if (imgAspect > outAspect) {
        sw = bgImage.height * outAspect;
        sx = (bgImage.width - sw) / 2;
      } else {
        sh = bgImage.width / outAspect;
        sy = (bgImage.height - sh) / 2;
      }
      ctx.drawImage(bgImage.source, sx, sy, sw, sh, 0, 0, outWidth, outHeight);
      // Subtle dark vignette for crisp foreground contrast
      ctx.fillStyle = "rgba(0, 0, 0, 0.16)";
      ctx.fillRect(0, 0, outWidth, outHeight);
    } else {
      const grad = ctx.createLinearGradient(0, 0, outWidth, outHeight);
      grad.addColorStop(0, bg.stops[0]);
      grad.addColorStop(0.5, bg.stops[1]);
      grad.addColorStop(1, bg.stops[2]);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, outWidth, outHeight);

      // 2. Ambient radial glow
      if (bg.glowColor !== "rgba(0, 0, 0, 0)") {
        const glow = ctx.createRadialGradient(
          outWidth * 0.24,
          outHeight * 0.18,
          20 * scaleFactor,
          outWidth * 0.24,
          outHeight * 0.18,
          outWidth * 0.6
        );
        glow.addColorStop(0, bg.glowColor);
        glow.addColorStop(1, "rgba(0, 0, 0, 0)");
        ctx.fillStyle = glow;
        ctx.fillRect(0, 0, outWidth, outHeight);
      }
    }

    // 3. Soft multi-layer outer shadow around the screen card (baked ONCE!)
    if (shadowIntensity > 0.01 && paddingPct > 0.005) {
      ctx.save();
      ctx.shadowColor = `rgba(0, 0, 0, ${(0.62 * shadowIntensity).toFixed(2)})`;
      ctx.shadowBlur = 48 * scaleFactor;
      ctx.shadowOffsetY = 22 * scaleFactor;
      ctx.fillStyle = "#09090b";
      ctx.beginPath();
      ctx.roundRect(cardX, cardY, cardW, cardH, radius);
      ctx.fill();
      ctx.restore();
    }

    // 4. Punch out the exact rounded card hole so video painted underneath shines cleanly through!
    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    ctx.fillStyle = "#000000";
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, radius);
    ctx.fill();
    ctx.restore();

    // 5. Crisp glass rim around the punched rounded window
    if (paddingPct > 0.005) {
      ctx.save();
      ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
      ctx.lineWidth = Math.max(1, 1.5 * scaleFactor);
      ctx.beginPath();
      ctx.roundRect(cardX, cardY, cardW, cardH, radius);
      ctx.stroke();
      ctx.restore();
    }

    this.overlayKey = key;
    this.overlayCanvas = canvas;
    return canvas;
  }

  getPipShadow(
    pipW: number,
    pipH: number,
    pipRadius: number,
    scaleFactor: number
  ): { canvas: OffscreenCanvas | HTMLCanvasElement; pad: number } | null {
    const rw = Math.round(pipW);
    const rh = Math.round(pipH);
    const rr = Math.round(pipRadius);
    const key = `${rw}x${rh}|${rr}|${scaleFactor.toFixed(2)}`;
    if (this.pipShadowCanvas && this.pipShadowKey === key) {
      return { canvas: this.pipShadowCanvas, pad: this.pipShadowPad };
    }

    const pad = Math.ceil(44 * scaleFactor);
    const canvas = createScratchCanvas(rw + pad * 2, rh + pad * 2);
    if (!canvas) return null;
    const ctx = canvas.getContext("2d") as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null;
    if (!ctx) return null;

    ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
    ctx.shadowBlur = 28 * scaleFactor;
    ctx.shadowOffsetY = 10 * scaleFactor;
    ctx.fillStyle = "#09090b";
    ctx.beginPath();
    ctx.roundRect(pad, pad, rw, rh, rr);
    ctx.fill();

    this.pipShadowKey = key;
    this.pipShadowCanvas = canvas;
    this.pipShadowPad = pad;
    return { canvas, pad };
  }

  /** Save a clean snapshot of the small PiP bounding box from base frame for dirty-rect redraws. */
  savePipUnderlay(
    srcCanvas: OffscreenCanvas | HTMLCanvasElement,
    x: number,
    y: number,
    w: number,
    h: number
  ) {
    const rx = Math.max(0, Math.floor(x));
    const ry = Math.max(0, Math.floor(y));
    const rw = Math.max(2, Math.ceil(w));
    const rh = Math.max(2, Math.ceil(h));
    if (
      !this.pipUnderlayCanvas ||
      this.pipUnderlayCanvas.width !== rw ||
      this.pipUnderlayCanvas.height !== rh
    ) {
      this.pipUnderlayCanvas = createScratchCanvas(rw, rh);
    }
    const uctx = this.pipUnderlayCanvas?.getContext("2d", { alpha: false }) as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null;
    if (!uctx) return;
    uctx.drawImage(srcCanvas, rx, ry, rw, rh, 0, 0, rw, rh);
    this.pipUnderlayRect = { x: rx, y: ry, w: rw, h: rh };
  }

  restorePipUnderlay(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D): boolean {
    if (!this.pipUnderlayCanvas || !this.pipUnderlayRect) return false;
    ctx.drawImage(this.pipUnderlayCanvas, this.pipUnderlayRect.x, this.pipUnderlayRect.y);
    return true;
  }
}

function drawCustomCursor(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  x: number,
  y: number,
  scale: number
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);

  ctx.beginPath();
  ctx.moveTo(1, 2);
  ctx.lineTo(1, 24);
  ctx.lineTo(6.6, 18.8);
  ctx.lineTo(10.4, 26.4);
  ctx.lineTo(13.6, 24.9);
  ctx.lineTo(9.8, 17.2);
  ctx.lineTo(16.6, 17.2);
  ctx.closePath();
  ctx.fillStyle = "rgba(0, 0, 0, 0.35)";
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 22);
  ctx.lineTo(5.6, 16.8);
  ctx.lineTo(9.4, 24.4);
  ctx.lineTo(12.6, 22.9);
  ctx.lineTo(8.8, 15.2);
  ctx.lineTo(15.6, 15.2);
  ctx.closePath();

  ctx.fillStyle = "#0f172a";
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.lineJoin = "round";
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();
  ctx.restore();
}

/**
 * Unified 2D Canvas compositor shared between the 60fps Editor Preview
 * and the Web Worker OffscreenCanvas MP4 Exporter (100% WYSIWYG parity).
 * Uses zero-clip pre-baked overlay masking when a `CompositorCache` is passed!
 */
export function renderCompositeFrame(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  outWidth: number,
  outHeight: number,
  screen: DrawableMedia | null,
  camera: DrawableMedia | null,
  camState: CameraEvalState,
  style: EditorStyleConfig,
  cache?: CompositorCache,
  overlays?: FrameOverlays
) {
  const scaleFactor = Math.min(outWidth, outHeight) / 1080;
  const bg =
    STUDIO_BACKGROUNDS.find((b) => b.id === style.backgroundId) ?? STUDIO_BACKGROUNDS[0];

  const rawW = screen?.width || 1920;
  const rawH = screen?.height || 1080;
  const cropX = screen?.crop ? Math.max(0, Math.min(rawW - 2, screen.crop.x)) : 0;
  const cropY = screen?.crop ? Math.max(0, Math.min(rawH - 2, screen.crop.y)) : 0;
  const srcW = screen?.crop
    ? Math.max(2, Math.min(rawW - cropX, screen.crop.width))
    : rawW;
  const srcH = screen?.crop
    ? Math.max(2, Math.min(rawH - cropY, screen.crop.height))
    : rawH;

  const padX = Math.round(outWidth * style.paddingPct);
  const padY = Math.round(outHeight * style.paddingPct);
  const availW = Math.max(2, outWidth - padX * 2);
  const availH = Math.max(2, outHeight - padY * 2);

  const srcAspect = srcW / Math.max(1, srcH);
  const availAspect = availW / Math.max(1, availH);

  let cardW = availW;
  let cardH = availH;
  if (srcAspect > availAspect) {
    cardH = Math.round(availW / srcAspect);
  } else {
    cardW = Math.round(availH * srcAspect);
  }
  const cardX = Math.round((outWidth - cardW) / 2);
  const cardY = Math.round((outHeight - cardH) / 2);
  const radius = Math.round(style.borderRadius * scaleFactor);

  const vp = computeClampedViewport(camState.focusX, camState.focusY, camState.zoom);

  // Fast zero-clip path: draw screen + cursor directly, then stamp pre-baked rounded-hole overlay ON TOP!
  const overlay = cache?.getFrameOverlay(
    outWidth,
    outHeight,
    bg,
    cardX,
    cardY,
    cardW,
    cardH,
    radius,
    style.paddingPct,
    style.shadowIntensity,
    overlays?.bgImage
  );

  if (overlay) {
    if (screen && screen.width > 0 && screen.height > 0) {
      ctx.drawImage(
        screen.source,
        cropX + vp.sx * srcW,
        cropY + vp.sy * srcH,
        vp.sw * srcW,
        vp.sh * srcH,
        cardX,
        cardY,
        cardW,
        cardH
      );
    } else {
      ctx.fillStyle = "#09090b";
      ctx.fillRect(cardX, cardY, cardW, cardH);
    }

    if (camState.cursorVisible) {
      const cx = cardX + ((camState.cursorX - vp.sx) / vp.sw) * cardW;
      const cy = cardY + ((camState.cursorY - vp.sy) / vp.sh) * cardH;

      if (style.showClickRipple && camState.clickRipple > 0) {
        const p = camState.clickRipple;
        const ringR = (10 + p * 36) * scaleFactor * Math.sqrt(camState.zoom);
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, ringR, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(99, 102, 241, ${(1 - p) * 0.85})`;
        ctx.lineWidth = 3.5 * scaleFactor;
        ctx.stroke();
        ctx.fillStyle = `rgba(129, 140, 248, ${(1 - p) * 0.22})`;
        ctx.fill();
        ctx.restore();
      }

      if (style.showCursor) {
        drawCustomCursor(ctx, cx, cy, style.cursorScale * scaleFactor);
      }
    }

    // Single GPU blit paints backdrop, outer shadow, rounded corner masks, and glass rim!
    if (cardX > 0 || cardY > 0 || radius > 0) {
      ctx.drawImage(overlay, 0, 0);
    }
  } else {
    // Fallback path when no cache is supplied
    const grad = ctx.createLinearGradient(0, 0, outWidth, outHeight);
    grad.addColorStop(0, bg.stops[0]);
    grad.addColorStop(0.5, bg.stops[1]);
    grad.addColorStop(1, bg.stops[2]);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, outWidth, outHeight);

    ctx.save();
    ctx.beginPath();
    ctx.roundRect(cardX, cardY, cardW, cardH, radius);
    ctx.clip();
    if (screen && screen.width > 0 && screen.height > 0) {
      ctx.drawImage(
        screen.source,
        cropX + vp.sx * srcW,
        cropY + vp.sy * srcH,
        vp.sw * srcW,
        vp.sh * srcH,
        cardX,
        cardY,
        cardW,
        cardH
      );
    } else {
      ctx.fillStyle = "#09090b";
      ctx.fillRect(cardX, cardY, cardW, cardH);
    }
    ctx.restore();
  }

  renderPipOverlay(ctx, outWidth, outHeight, camera, camState, style, cache);

  // Keystroke shortcut badge + Burn-in Subtitles (topmost layer!)
  const hasSub = Boolean(overlays?.subtitleConfig?.enabled && overlays?.activeSubtitle);
  if (style.showKeystrokes && overlays?.activeKeystroke) {
    renderKeystrokeOverlay(
      ctx,
      outWidth,
      outHeight,
      overlays.activeKeystroke.event,
      overlays.activeKeystroke.alpha,
      hasSub
    );
  }
  if (hasSub && overlays?.activeSubtitle && overlays?.subtitleConfig) {
    renderSubtitleOverlay(
      ctx,
      outWidth,
      outHeight,
      overlays.activeSubtitle,
      overlays.subtitleConfig
    );
  }
}

export function computePipRect(
  outWidth: number,
  outHeight: number,
  camState: CameraEvalState,
  style: EditorStyleConfig
) {
  const scaleFactor = Math.min(outWidth, outHeight) / 1080;
  let dodgeScale = 1.0;
  if (style.pipAutoDodge && camState.zoom > 1.05) {
    const zoomFactor = Math.min(1, (camState.zoom - 1.0) / 0.65);
    dodgeScale = 1.0 - 0.22 * zoomFactor;
  }

  const baseSize = Math.min(outWidth, outHeight) * style.pipSizeRatio * dodgeScale;
  const pipW = style.pipShape === "rectangle" ? baseSize * 1.42 : baseSize;
  const pipH = baseSize;
  const margin = Math.round(outHeight * 0.036);

  let pipX = outWidth - pipW - margin;
  let pipY = outHeight - pipH - margin;
  if (style.pipCorner === "bottom-left") {
    pipX = margin;
    pipY = outHeight - pipH - margin;
  } else if (style.pipCorner === "top-right") {
    pipX = outWidth - pipW - margin;
    pipY = margin;
  } else if (style.pipCorner === "top-left") {
    pipX = margin;
    pipY = margin;
  }

  const pipRadius =
    style.pipShape === "circle"
      ? Math.min(pipW, pipH) / 2
      : style.pipShape === "rounded"
      ? Math.round(24 * scaleFactor)
      : Math.round(10 * scaleFactor);

  return { pipX, pipY, pipW, pipH, pipRadius, scaleFactor };
}

/** Paint ONLY the webcam PiP (used both in full render and in dirty-rect partial redraws!). */
export function renderPipOverlay(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  outWidth: number,
  outHeight: number,
  camera: DrawableMedia | null,
  camState: CameraEvalState,
  style: EditorStyleConfig,
  cache?: CompositorCache
) {
  if (!style.pipEnabled || !camera || camera.width <= 0 || camera.height <= 0) {
    return;
  }
  const { pipX, pipY, pipW, pipH, pipRadius, scaleFactor } = computePipRect(
    outWidth,
    outHeight,
    camState,
    style
  );

  const pipShadow = cache?.getPipShadow(pipW, pipH, pipRadius, scaleFactor);
  if (pipShadow) {
    ctx.drawImage(pipShadow.canvas, pipX - pipShadow.pad, pipY - pipShadow.pad);
  }

  ctx.save();
  ctx.beginPath();
  ctx.roundRect(pipX, pipY, pipW, pipH, pipRadius);
  ctx.clip();

  if (style.pipMirror) {
    ctx.translate(pipX + pipW, pipY);
    ctx.scale(-1, 1);
    ctx.translate(-pipX, -pipY);
  }

  const camAspect = camera.width / Math.max(1, camera.height);
  const boxAspect = pipW / Math.max(1, pipH);
  let sx = 0;
  let sy = 0;
  let sw = camera.width;
  let sh = camera.height;
  if (camAspect > boxAspect) {
    sw = camera.height * boxAspect;
    sx = (camera.width - sw) / 2;
  } else {
    sh = camera.width / boxAspect;
    sy = (camera.height - sh) / 2;
  }
  ctx.drawImage(camera.source, sx, sy, sw, sh, pipX, pipY, pipW, pipH);
  ctx.restore();

  ctx.save();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.35)";
  ctx.lineWidth = Math.max(2, 3 * scaleFactor);
  ctx.beginPath();
  ctx.roundRect(pipX, pipY, pipW, pipH, pipRadius);
  ctx.stroke();
  ctx.restore();
}

/**
 * Fast dirty-rect PiP update on 2D Canvas: restores the saved ~4% underlay rect
 * and repaints ONLY the webcam PiP, skipping 96% of 4K screen/overlay pixels!
 */
export function renderCompositeFrameDirty(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  canvas: OffscreenCanvas | HTMLCanvasElement,
  outWidth: number,
  outHeight: number,
  screen: DrawableMedia | null,
  camera: DrawableMedia | null,
  camState: CameraEvalState,
  style: EditorStyleConfig,
  cache: CompositorCache,
  baseDirty: boolean,
  overlays?: FrameOverlays
) {
  const hasDynamicHud = Boolean(
    (overlays?.subtitleConfig?.enabled && overlays?.activeSubtitle) ||
      (style.showKeystrokes && overlays?.activeKeystroke)
  );
  if (!baseDirty && !hasDynamicHud && style.pipEnabled && cache.restorePipUnderlay(ctx)) {
    renderPipOverlay(ctx, outWidth, outHeight, camera, camState, style, cache);
    return;
  }
  // Full base render (without PiP), then snapshot clean PiP underlay, then stamp PiP + HUD!
  renderCompositeFrame(ctx, outWidth, outHeight, screen, null, camState, style, cache, {
    bgImage: overlays?.bgImage,
  });
  if (style.pipEnabled && camera && camera.width > 0 && camera.height > 0) {
    const { pipX, pipY, pipW, pipH, pipRadius, scaleFactor } = computePipRect(
      outWidth,
      outHeight,
      camState,
      style
    );
    const pad =
      cache.getPipShadow(pipW, pipH, pipRadius, scaleFactor)?.pad ?? Math.ceil(48 * scaleFactor);
    cache.savePipUnderlay(
      canvas,
      pipX - pad - 4,
      pipY - pad - 4,
      pipW + (pad + 4) * 2,
      pipH + (pad + 4) * 2
    );
    renderPipOverlay(ctx, outWidth, outHeight, camera, camState, style, cache);
  }
  const hasSub = Boolean(overlays?.subtitleConfig?.enabled && overlays?.activeSubtitle);
  if (style.showKeystrokes && overlays?.activeKeystroke) {
    renderKeystrokeOverlay(
      ctx,
      outWidth,
      outHeight,
      overlays.activeKeystroke.event,
      overlays.activeKeystroke.alpha,
      hasSub
    );
  }
  if (hasSub && overlays?.activeSubtitle && overlays?.subtitleConfig) {
    renderSubtitleOverlay(
      ctx,
      outWidth,
      outHeight,
      overlays.activeSubtitle,
      overlays.subtitleConfig
    );
  }
}
