import { computeClampedViewport, type CameraEvalState } from "./autoZoom";
import {
  CompositorCache,
  STUDIO_BACKGROUNDS,
  type DrawableMedia,
  type EditorStyleConfig,
  type FrameOverlays,
} from "./compositor";
import { renderKeystrokeOverlay, renderSubtitleOverlay } from "./subtitles";

const VERT_SRC = `#version 300 es
precision highp float;
in vec2 a_pos;
out vec2 v_uv;
uniform vec4 u_rect; // x, y, w, h in normalized [0..1] top-left canvas space
uniform vec4 u_uv;   // u0, v0, uw, vh in [0..1] texture space
void main() {
  vec2 p = u_rect.xy + a_pos * u_rect.zw;
  vec2 ndc = vec2(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
  v_uv = u_uv.xy + a_pos * u_uv.zw;
}
`;

const FRAG_TEX_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_tex;
void main() {
  outColor = texture(u_tex, v_uv);
}
`;

const FRAG_PIP_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_tex;
uniform vec2 u_boxSize;   // pipW, pipH in pixels
uniform float u_radius;   // corner radius in pixels
uniform float u_border;   // border width in pixels
uniform vec4 u_camUv;     // crop uv inside camera texture (u0, v0, uw, vh)
uniform float u_mirror;   // 1.0 = mirror X, 0.0 = normal

float roundedBoxSdf(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

void main() {
  vec2 px = (v_uv - 0.5) * u_boxSize;
  float dist = roundedBoxSdf(px, u_boxSize * 0.5, u_radius);
  float aa = 1.1;
  float mask = 1.0 - smoothstep(-aa, aa, dist);
  if (mask <= 0.001) discard;

  float mx = mix(v_uv.x, 1.0 - v_uv.x, u_mirror);
  vec2 camCoord = u_camUv.xy + vec2(mx, v_uv.y) * u_camUv.zw;
  vec4 camColor = texture(u_tex, camCoord);

  // Subtle translucent white rim border matching 2D compositor
  float borderMask = smoothstep(-u_border - aa, -u_border + aa, dist);
  vec3 finalRgb = mix(camColor.rgb, mix(camColor.rgb, vec3(1.0), 0.35), borderMask);
  outColor = vec4(finalRgb, mask);
}
`;

const FRAG_RIPPLE_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;
uniform float u_progress; // 0..1
uniform float u_ringPx;
uniform float u_strokePx;

void main() {
  vec2 p = (v_uv - 0.5) * 2.0 * u_ringPx;
  float d = length(p);
  float outer = u_ringPx - u_strokePx * 0.5;
  float fillMask = 1.0 - smoothstep(outer - 1.2, outer + 1.2, d);
  float ringDist = abs(d - outer);
  float strokeMask = 1.0 - smoothstep(u_strokePx * 0.5 - 1.0, u_strokePx * 0.5 + 1.0, ringDist);

  float fade = 1.0 - u_progress;
  vec4 fillCol = vec4(129.0 / 255.0, 140.0 / 255.0, 248.0 / 255.0, fade * 0.22 * fillMask);
  vec4 strokeCol = vec4(99.0 / 255.0, 102.0 / 255.0, 241.0 / 255.0, fade * 0.85 * strokeMask);

  // Blend stroke over fill
  float a = strokeCol.a + fillCol.a * (1.0 - strokeCol.a);
  if (a <= 0.001) discard;
  vec3 rgb = (strokeCol.rgb * strokeCol.a + fillCol.rgb * fillCol.a * (1.0 - strokeCol.a)) / a;
  outColor = vec4(rgb, a);
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error("Failed to create WebGL2 shader");
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || "unknown error";
    gl.deleteShader(sh);
    throw new Error(`WebGL2 shader compile failed: ${log}`);
  }
  return sh;
}

function createProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) throw new Error("Failed to create WebGL2 program");
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || "unknown error";
    gl.deleteProgram(prog);
    throw new Error(`WebGL2 program link failed: ${log}`);
  }
  return prog;
}

function createLinearTexture(gl: WebGL2RenderingContext): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error("Failed to create WebGL2 texture");
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return tex;
}

function buildCursorSpriteCanvas(): OffscreenCanvas {
  const c = new OffscreenCanvas(64, 64);
  const ctx = c.getContext("2d");
  if (!ctx) return c;
  ctx.scale(2, 2);
  ctx.translate(4, 4);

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
  return c;
}

/**
 * Hardware-accelerated WebGL2 GPU compositor for 1080p/2K/4K MP4 export.
 * Composites screen zoom, pre-baked rounded-hole backdrop/shadow overlay,
 * cursor/ripple, and SDF-masked webcam PiP in <2ms on GPU!
 */
export class WebGL2StudioCompositor {
  private gl: WebGL2RenderingContext;
  private vao: WebGLVertexArrayObject;
  private vbo: WebGLBuffer;
  private texProg: WebGLProgram;
  private pipProg: WebGLProgram;
  private rippleProg: WebGLProgram;

  private screenTex: WebGLTexture;
  private overlayTex: WebGLTexture;
  private cameraTex: WebGLTexture;
  private pipShadowTex: WebGLTexture;
  private cursorTex: WebGLTexture;
  private hudTex: WebGLTexture;
  private hudCanvas: OffscreenCanvas | null = null;
  private lastHudKey = "";

  private lastOverlayRef: OffscreenCanvas | HTMLCanvasElement | null = null;
  private lastPipShadowRef: OffscreenCanvas | HTMLCanvasElement | null = null;
  private cache = new CompositorCache();

  // Cached uniform locations
  private uTexRect: WebGLUniformLocation | null;
  private uTexUv: WebGLUniformLocation | null;
  private uTexSampler: WebGLUniformLocation | null;

  private uPipRect: WebGLUniformLocation | null;
  private uPipUv: WebGLUniformLocation | null;
  private uPipSampler: WebGLUniformLocation | null;
  private uPipBoxSize: WebGLUniformLocation | null;
  private uPipRadius: WebGLUniformLocation | null;
  private uPipBorder: WebGLUniformLocation | null;
  private uPipCamUv: WebGLUniformLocation | null;
  private uPipMirror: WebGLUniformLocation | null;

  private uRipRect: WebGLUniformLocation | null;
  private uRipUv: WebGLUniformLocation | null;
  private uRipProgress: WebGLUniformLocation | null;
  private uRipRingPx: WebGLUniformLocation | null;
  private uRipStrokePx: WebGLUniformLocation | null;

  private constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.texProg = createProgram(gl, VERT_SRC, FRAG_TEX_SRC);
    this.pipProg = createProgram(gl, VERT_SRC, FRAG_PIP_SRC);
    this.rippleProg = createProgram(gl, VERT_SRC, FRAG_RIPPLE_SRC);

    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!vao || !vbo) throw new Error("Failed to create WebGL2 buffers");
    this.vao = vao;
    this.vbo = vbo;

    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    const quad = new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.screenTex = createLinearTexture(gl);
    this.overlayTex = createLinearTexture(gl);
    this.cameraTex = createLinearTexture(gl);
    this.pipShadowTex = createLinearTexture(gl);
    this.cursorTex = createLinearTexture(gl);
    this.hudTex = createLinearTexture(gl);

    // Upload crisp pre-rendered cursor sprite ONCE
    const cursorSprite = buildCursorSpriteCanvas();
    gl.bindTexture(gl.TEXTURE_2D, this.cursorTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cursorSprite);

    this.uTexRect = gl.getUniformLocation(this.texProg, "u_rect");
    this.uTexUv = gl.getUniformLocation(this.texProg, "u_uv");
    this.uTexSampler = gl.getUniformLocation(this.texProg, "u_tex");

    this.uPipRect = gl.getUniformLocation(this.pipProg, "u_rect");
    this.uPipUv = gl.getUniformLocation(this.pipProg, "u_uv");
    this.uPipSampler = gl.getUniformLocation(this.pipProg, "u_tex");
    this.uPipBoxSize = gl.getUniformLocation(this.pipProg, "u_boxSize");
    this.uPipRadius = gl.getUniformLocation(this.pipProg, "u_radius");
    this.uPipBorder = gl.getUniformLocation(this.pipProg, "u_border");
    this.uPipCamUv = gl.getUniformLocation(this.pipProg, "u_camUv");
    this.uPipMirror = gl.getUniformLocation(this.pipProg, "u_mirror");

    this.uRipRect = gl.getUniformLocation(this.rippleProg, "u_rect");
    this.uRipUv = gl.getUniformLocation(this.rippleProg, "u_uv");
    this.uRipProgress = gl.getUniformLocation(this.rippleProg, "u_progress");
    this.uRipRingPx = gl.getUniformLocation(this.rippleProg, "u_ringPx");
    this.uRipStrokePx = gl.getUniformLocation(this.rippleProg, "u_strokePx");

    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  static tryCreate(canvas: OffscreenCanvas): WebGL2StudioCompositor | null {
    try {
      const gl = canvas.getContext("webgl2", {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: true,
        powerPreference: "high-performance",
      });
      if (!gl) return null;
      return new WebGL2StudioCompositor(gl);
    } catch {
      return null;
    }
  }

  renderFrame(
    outWidth: number,
    outHeight: number,
    screen: DrawableMedia | null,
    screenUploaded: boolean,
    camera: DrawableMedia | null,
    cameraUploaded: boolean,
    camState: CameraEvalState,
    style: EditorStyleConfig,
    overlays?: FrameOverlays
  ) {
    const gl = this.gl;
    gl.viewport(0, 0, outWidth, outHeight);
    gl.bindVertexArray(this.vao);

    const scaleFactor = Math.min(outWidth, outHeight) / 1080;
    const bg =
      STUDIO_BACKGROUNDS.find((b) => b.id === style.backgroundId) ?? STUDIO_BACKGROUNDS[0];

    const rawW = screen?.width || 1920;
    const rawH = screen?.height || 1080;
    const cropX = screen?.crop ? Math.max(0, Math.min(rawW - 2, screen.crop.x)) : 0;
    const cropY = screen?.crop ? Math.max(0, Math.min(rawH - 2, screen.crop.y)) : 0;
    const srcW = screen?.crop ? Math.max(2, Math.min(rawW - cropX, screen.crop.width)) : rawW;
    const srcH = screen?.crop ? Math.max(2, Math.min(rawH - cropY, screen.crop.height)) : rawH;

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

    gl.clearColor(0.035, 0.035, 0.043, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    // 1. Upload & draw Screen texture (upload ONLY when screen frame actually changed!)
    if (screen && screen.width > 0 && screen.height > 0) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.screenTex);
      if (screenUploaded) {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          screen.source as TexImageSource
        );
      }
      gl.disable(gl.BLEND);
      gl.useProgram(this.texProg);
      gl.uniform1i(this.uTexSampler, 0);
      gl.uniform4f(
        this.uTexRect,
        cardX / outWidth,
        cardY / outHeight,
        cardW / outWidth,
        cardH / outHeight
      );
      gl.uniform4f(
        this.uTexUv,
        (cropX + vp.sx * srcW) / rawW,
        (cropY + vp.sy * srcH) / rawH,
        (vp.sw * srcW) / rawW,
        (vp.sh * srcH) / rawH
      );
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      gl.enable(gl.BLEND);
    }

    // 2. Click Ripple + Custom Cursor (inside card before overlay mask!)
    if (camState.cursorVisible) {
      const cx = cardX + ((camState.cursorX - vp.sx) / vp.sw) * cardW;
      const cy = cardY + ((camState.cursorY - vp.sy) / vp.sh) * cardH;

      if (style.showClickRipple && camState.clickRipple > 0) {
        const p = camState.clickRipple;
        const ringR = (10 + p * 36) * scaleFactor * Math.sqrt(camState.zoom);
        const strokePx = 3.5 * scaleFactor;
        const box = (ringR + strokePx) * 2;
        gl.useProgram(this.rippleProg);
        gl.uniform4f(
          this.uRipRect,
          (cx - box * 0.5) / outWidth,
          (cy - box * 0.5) / outHeight,
          box / outWidth,
          box / outHeight
        );
        gl.uniform4f(this.uRipUv, 0, 0, 1, 1);
        gl.uniform1f(this.uRipProgress, p);
        gl.uniform1f(this.uRipRingPx, ringR + strokePx);
        gl.uniform1f(this.uRipStrokePx, strokePx);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      }

      if (style.showCursor) {
        const sc = style.cursorScale * scaleFactor;
        const drawW = 32 * sc;
        const drawH = 32 * sc;
        const off = 4 * sc;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.cursorTex);
        gl.useProgram(this.texProg);
        gl.uniform1i(this.uTexSampler, 0);
        gl.uniform4f(
          this.uTexRect,
          (cx - off) / outWidth,
          (cy - off) / outHeight,
          drawW / outWidth,
          drawH / outHeight
        );
        gl.uniform4f(this.uTexUv, 0, 0, 1, 1);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      }
    }

    // 3. Stamp pre-baked rounded-hole backdrop/shadow overlay (uploaded ONCE per export!)
    if (cardX > 0 || cardY > 0 || radius > 0) {
      const overlay = this.cache.getFrameOverlay(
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
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.overlayTex);
        if (overlay !== this.lastOverlayRef) {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, overlay);
          this.lastOverlayRef = overlay;
        }
        gl.useProgram(this.texProg);
        gl.uniform1i(this.uTexSampler, 0);
        gl.uniform4f(this.uTexRect, 0, 0, 1, 1);
        gl.uniform4f(this.uTexUv, 0, 0, 1, 1);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      }
    }

    // 4. Webcam PiP (SDF rounded/circle mask + mirror + shadow!)
    if (style.pipEnabled && camera && camera.width > 0 && camera.height > 0) {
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

      const pipShadow = this.cache.getPipShadow(pipW, pipH, pipRadius, scaleFactor);
      if (pipShadow) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.pipShadowTex);
        if (pipShadow.canvas !== this.lastPipShadowRef) {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pipShadow.canvas);
          this.lastPipShadowRef = pipShadow.canvas;
        }
        gl.useProgram(this.texProg);
        gl.uniform1i(this.uTexSampler, 0);
        gl.uniform4f(
          this.uTexRect,
          (pipX - pipShadow.pad) / outWidth,
          (pipY - pipShadow.pad) / outHeight,
          (pipW + pipShadow.pad * 2) / outWidth,
          (pipH + pipShadow.pad * 2) / outHeight
        );
        gl.uniform4f(this.uTexUv, 0, 0, 1, 1);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      }

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.cameraTex);
      if (cameraUploaded) {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          camera.source as TexImageSource
        );
      }

      const camAspect = camera.width / Math.max(1, camera.height);
      const boxAspect = pipW / Math.max(1, pipH);
      let u0 = 0;
      let v0 = 0;
      let uw = 1;
      let vh = 1;
      if (camAspect > boxAspect) {
        uw = boxAspect / camAspect;
        u0 = (1 - uw) * 0.5;
      } else {
        vh = camAspect / boxAspect;
        v0 = (1 - vh) * 0.5;
      }

      gl.useProgram(this.pipProg);
      gl.uniform1i(this.uPipSampler, 0);
      gl.uniform4f(
        this.uPipRect,
        pipX / outWidth,
        pipY / outHeight,
        pipW / outWidth,
        pipH / outHeight
      );
      gl.uniform4f(this.uPipUv, 0, 0, 1, 1);
      gl.uniform2f(this.uPipBoxSize, pipW, pipH);
      gl.uniform1f(this.uPipRadius, pipRadius);
      gl.uniform1f(this.uPipBorder, Math.max(2, 3 * scaleFactor));
      gl.uniform4f(this.uPipCamUv, u0, v0, uw, vh);
      gl.uniform1f(this.uPipMirror, style.pipMirror ? 1.0 : 0.0);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    // 5. Cached HUD overlay texture (Burn-in Subtitles + Keystroke Badges — only rasterizes on text/alpha change!)
    const hasSub = Boolean(overlays?.subtitleConfig?.enabled && overlays?.activeSubtitle);
    const hasKey = Boolean(style.showKeystrokes && overlays?.activeKeystroke);
    if (hasSub || hasKey) {
      const subSig =
        hasSub && overlays?.activeSubtitle && overlays?.subtitleConfig
          ? `s:${overlays.activeSubtitle.id}:${overlays.activeSubtitle.text}:${overlays.subtitleConfig.preset}:${overlays.subtitleConfig.size}:${overlays.subtitleConfig.bottomMarginPct.toFixed(2)}`
          : "";
      const keySig =
        hasKey && overlays?.activeKeystroke
          ? `k:${overlays.activeKeystroke.event.label}:${Math.round(overlays.activeKeystroke.alpha * 20)}`
          : "";
      const hudKey = `${outWidth}x${outHeight}|${subSig}|${keySig}`;

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.hudTex);

      if (hudKey !== this.lastHudKey) {
        if (
          !this.hudCanvas ||
          this.hudCanvas.width !== outWidth ||
          this.hudCanvas.height !== outHeight
        ) {
          this.hudCanvas = new OffscreenCanvas(outWidth, outHeight);
        }
        const hctx = this.hudCanvas.getContext("2d");
        if (hctx) {
          hctx.clearRect(0, 0, outWidth, outHeight);
          if (hasKey && overlays?.activeKeystroke) {
            renderKeystrokeOverlay(
              hctx,
              outWidth,
              outHeight,
              overlays.activeKeystroke.event,
              overlays.activeKeystroke.alpha,
              hasSub
            );
          }
          if (hasSub && overlays?.activeSubtitle && overlays?.subtitleConfig) {
            renderSubtitleOverlay(
              hctx,
              outWidth,
              outHeight,
              overlays.activeSubtitle,
              overlays.subtitleConfig
            );
          }
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.hudCanvas);
          this.lastHudKey = hudKey;
        }
      }

      gl.useProgram(this.texProg);
      gl.uniform1i(this.uTexSampler, 0);
      gl.uniform4f(this.uTexRect, 0, 0, 1, 1);
      gl.uniform4f(this.uTexUv, 0, 0, 1, 1);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
  }

  dispose() {
    const gl = this.gl;
    gl.deleteTexture(this.screenTex);
    gl.deleteTexture(this.overlayTex);
    gl.deleteTexture(this.cameraTex);
    gl.deleteTexture(this.pipShadowTex);
    gl.deleteTexture(this.cursorTex);
    gl.deleteTexture(this.hudTex);
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.texProg);
    gl.deleteProgram(this.pipProg);
    gl.deleteProgram(this.rippleProg);
  }
}
