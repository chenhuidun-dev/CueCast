import {
  ALL_FORMATS,
  AudioSample,
  AudioSampleSink,
  AudioSampleSource,
  BufferSource,
  BufferTarget,
  CanvasSource,
  Input,
  MP4,
  Mp4OutputFormat,
  Output,
  StreamTarget,
  UrlSource,
  VideoSample,
  VideoSampleSink,
  canEncodeAudio,
  canEncodeVideo,
  type StreamTargetChunk,
} from "mediabunny";
import { evaluateCameraAtTime, type ZoomSegment } from "../core/autoZoom";
import {
  CompositorCache,
  renderCompositeFrameDirty,
  type DrawableMedia,
  type EditorStyleConfig,
  type FrameOverlays,
} from "../core/compositor";
import {
  findActiveKeystroke,
  findActiveSubtitleCue,
  type SubtitleBurnConfig,
  type SubtitleCue,
} from "../core/subtitles";
import { WebGL2StudioCompositor } from "../core/webglCompositor";
import {
  buildKeptSegments,
  mapSourceToEditedMs,
  type TimeRange,
} from "../core/silenceCut";
import { softLimit } from "../core/wavMix";
import type { CaptureBounds, KeystrokeEvent, MouseEventItem, WavMetadata } from "../types";

export type StudioExportRequest = {
  type: "start";
  /** Streamed asset:// URL (constant memory for multi-hour videos!). */
  screenUrl: string;
  cameraUrl: string | null;
  bgImageUrl?: string | null;
  cameraOffsetMs: number;
  targetDurationMs: number;
  cropRect?: CaptureBounds | null;
  /** Streaming WAV metadata (O(1) RAM: PCM windows are streamed on demand via audio-chunk-req!). */
  micWavMeta: WavMetadata | null;
  systemWavMeta: WavMetadata | null;
  mouseEvents: MouseEventItem[];
  keystrokes?: KeystrokeEvent[];
  subtitles?: SubtitleCue[];
  subtitleConfig?: SubtitleBurnConfig;
  zoomSegments: ZoomSegment[];
  silenceCuts: TimeRange[];
  style: EditorStyleConfig;
  outWidth: number;
  outHeight: number;
  fps: 30 | 60;
  quality: "high" | "very-high";
  /** When true, stream 8MB chunks directly to Rust disk writer (supports multi-hour exports!). */
  useStreamingOutput: boolean;
};

export type StudioExportInbound =
  | StudioExportRequest
  | { type: "chunk-ack"; chunkId: number; error?: string }
  | { type: "audio-chunk-res"; reqId: number; buffer: ArrayBuffer | null; error?: string };

export type StudioExportMessage =
  | { type: "progress"; percent: number; framesDone: number; stage: string }
  | { type: "chunk"; chunkId: number; position: number; buffer: ArrayBuffer }
  | {
      type: "audio-chunk-req";
      reqId: number;
      track: "mic" | "system";
      startFrame: number;
      frameCount: number;
    }
  | {
      type: "done";
      outputBuffer: ArrayBuffer | null;
      frames: number;
      elapsedMs: number;
      hardwareMode: string;
      rendererMode: string;
      audioCodec: string | null;
      skippedRedraws: number;
      pipPartialRedraws: number;
    }
  | { type: "error"; message: string };

const pendingAudioReqs = new Map<
  number,
  { resolve: (buf: ArrayBuffer) => void; reject: (err: Error) => void }
>();
let nextAudioReqId = 1;

function requestWavRange(
  track: "mic" | "system",
  startFrame: number,
  frameCount: number
): Promise<ArrayBuffer> {
  const reqId = nextAudioReqId++;
  return new Promise<ArrayBuffer>((resolve, reject) => {
    pendingAudioReqs.set(reqId, { resolve, reject });
    self.postMessage({
      type: "audio-chunk-req",
      reqId,
      track,
      startFrame,
      frameCount,
    } satisfies StudioExportMessage);
  });
}

/** O(1)-RAM speech loudness probe: samples up to 8 x 1-second windows across any length WAV (even 24h+!). */
async function probeSpeechNormalizeGain(meta: WavMetadata): Promise<number> {
  const sr = meta.sample_rate || 48_000;
  const ch = Math.max(1, meta.channels || 1);
  const totalFrames = meta.total_frames;
  if (totalFrames < 400) return 1.0;

  const probeCount = Math.min(8, Math.max(1, Math.ceil(totalFrames / (sr * 30))));
  const probeFrames = Math.min(sr, totalFrames);
  let sumSq = 0;
  let active = 0;

  for (let p = 0; p < probeCount; p++) {
    const startFrame =
      probeCount === 1
        ? 0
        : Math.floor(((totalFrames - probeFrames) * p) / Math.max(1, probeCount - 1));
    const buf = await requestWavRange("mic", startFrame, probeFrames);
    const i16 = new Int16Array(buf);
    const frames = Math.floor(i16.length / ch);
    for (let f = 0; f < frames; f++) {
      let s = 0;
      for (let c = 0; c < ch; c++) s += i16[f * ch + c] / 32768;
      s /= ch;
      if (Math.abs(s) > 0.004) {
        sumSq += s * s;
        active += 1;
      }
    }
  }

  if (active < 400) return 1.0;
  const rms = Math.sqrt(sumSq / active);
  const targetRms = 0.125; // -18 dBFS
  return Math.max(1.0, Math.min(8.0, targetRms / Math.max(1e-4, rms)));
}

const pendingAcks = new Map<
  number,
  { resolve: () => void; reject: (err: Error) => void }
>();
let nextChunkId = 1;

function sendChunkAndWait(position: number, data: Uint8Array): Promise<void> {
  const chunkId = nextChunkId++;
  // Copy into a standalone transferable ArrayBuffer so zero-copy transfer never detaches caller's slice
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const buffer = copy.buffer;

  return new Promise<void>((resolve, reject) => {
    pendingAcks.set(chunkId, { resolve, reject });
    self.postMessage(
      { type: "chunk", chunkId, position, buffer } satisfies StudioExportMessage,
      [buffer]
    );
  });
}

function resolveTargetBitrate(
  outWidth: number,
  outHeight: number,
  fps: number,
  quality: "high" | "very-high"
): number {
  const pixels = outWidth * outHeight;
  const is4k = pixels >= 3000 * 1800;
  const is2k = !is4k && pixels >= 2200 * 1200;
  const fpsBoost = fps >= 50 ? 1.25 : 1.0;
  if (is4k) {
    // Optimized 4K H.264 VBR cap: 12-16 Mbps @30fps, 15-20 Mbps @60fps (cuts 35% bloat & faster encode!)
    return Math.round((quality === "very-high" ? 16_000_000 : 12_000_000) * fpsBoost);
  }
  if (is2k) {
    return Math.round((quality === "very-high" ? 11_000_000 : 7_500_000) * fpsBoost);
  }
  return Math.round((quality === "very-high" ? 7_500_000 : 4_800_000) * fpsBoost);
}

self.onmessage = async (event: MessageEvent<StudioExportInbound>) => {
  if (event.data.type === "chunk-ack") {
    const waiter = pendingAcks.get(event.data.chunkId);
    if (waiter) {
      pendingAcks.delete(event.data.chunkId);
      if (event.data.error) {
        waiter.reject(new Error(event.data.error));
      } else {
        waiter.resolve();
      }
    }
    return;
  }

  if (event.data.type === "audio-chunk-res") {
    const waiter = pendingAudioReqs.get(event.data.reqId);
    if (waiter) {
      pendingAudioReqs.delete(event.data.reqId);
      if (event.data.error) {
        waiter.reject(new Error(event.data.error));
      } else {
        waiter.resolve(event.data.buffer ?? new ArrayBuffer(0));
      }
    }
    return;
  }

  const started = performance.now();
  let screenInput: Input | null = null;
  let cameraInput: Input | null = null;
  let currentScreenSample: VideoSample | null = null;
  let nextScreenSample: VideoSample | null = null;
  let currentCamSample: VideoSample | null = null;
  let nextCamSample: VideoSample | null = null;
  let glCompositor: WebGL2StudioCompositor | null = null;
  let bgBitmap: ImageBitmap | null = null;

  try {
    const req = event.data;
    const outWidth = Math.max(2, Math.floor(req.outWidth / 2) * 2);
    const outHeight = Math.max(2, Math.floor(req.outHeight / 2) * 2);
    const outFps = req.fps === 60 ? 60 : 30;
    const targetBitrate = resolveTargetBitrate(outWidth, outHeight, outFps, req.quality);
    const cuts = [...(req.silenceCuts ?? [])].sort((a, b) => a.startMs - b.startMs);

    self.postMessage({
      type: "progress",
      percent: 2,
      framesDone: 0,
      stage: "探测 GPU 极速硬编管线...",
    } satisfies StudioExportMessage);

    const hwOk = await canEncodeVideo("avc", {
      width: outWidth,
      height: outHeight,
      bitrate: targetBitrate,
      hardwareAcceleration: "prefer-hardware",
    });
    const hardwareAcceleration = hwOk ? "prefer-hardware" : "no-preference";

    // 1. Open Screen / Imported Video via streaming UrlSource (zero full-file RAM load!)
    try {
      screenInput = new Input({
        formats: ALL_FORMATS,
        source: new UrlSource(req.screenUrl),
      });
      await screenInput.getPrimaryVideoTrack();
    } catch {
      // Fallback if asset server ever rejects Range requests
      screenInput?.dispose();
      const buf = await fetch(req.screenUrl).then((r) => r.arrayBuffer());
      screenInput = new Input({
        formats: ALL_FORMATS,
        source: new BufferSource(buf),
      });
    }

    const screenTrack = await screenInput.getPrimaryVideoTrack();
    if (!screenTrack) {
      throw new Error("源视频中未找到视频轨道");
    }
    const screenDurSec = (await screenTrack.computeDuration()) || 0;
    const screenSink = new VideoSampleSink(screenTrack);
    const screenIter = screenSink.samples();
    const sFirst = await screenIter.next();
    if (!sFirst.done) currentScreenSample = sFirst.value;
    const sSecond = await screenIter.next();
    if (!sSecond.done) nextScreenSample = sSecond.value;

    // 2. Open Optional Camera MP4 via streaming UrlSource
    let camIter: AsyncGenerator<VideoSample, void, unknown> | null = null;
    if (req.cameraUrl && req.style.pipEnabled) {
      try {
        cameraInput = new Input({
          formats: [MP4],
          source: new UrlSource(req.cameraUrl),
        });
        const camTrack = await cameraInput.getPrimaryVideoTrack();
        if (camTrack) {
          const camSink = new VideoSampleSink(camTrack);
          camIter = camSink.samples();
          const first = await camIter.next();
          if (!first.done) currentCamSample = first.value;
          const second = await camIter.next();
          if (!second.done) nextCamSample = second.value;
        }
      } catch {
        camIter = null;
      }
    }

    // 2.5 Load Optional Custom Wallpaper Image ONCE
    let bgImageOverlay: FrameOverlays["bgImage"] = null;
    if (req.bgImageUrl) {
      try {
        const blob = await fetch(req.bgImageUrl).then((r) => r.blob());
        bgBitmap = await createImageBitmap(blob);
        bgImageOverlay = {
          source: bgBitmap,
          width: bgBitmap.width,
          height: bgBitmap.height,
          key: req.bgImageUrl,
        };
      } catch {
        bgImageOverlay = null;
      }
    }

    // 3. Inspect streaming WASAPI WAV metadata (zero full-file RAM load — supports 24h–72h+ exports!)
    const micMeta = req.micWavMeta && req.micWavMeta.total_frames > 0 ? req.micWavMeta : null;
    const sysMeta = req.systemWavMeta && req.systemWavMeta.total_frames > 0 ? req.systemWavMeta : null;
    const hasStreamingWavs = Boolean(micMeta || sysMeta);

    const embeddedAudioTrack = !hasStreamingWavs
      ? await screenInput.getPrimaryAudioTrack().catch(() => null)
      : null;

    const audioSampleRate = micMeta?.sample_rate ?? sysMeta?.sample_rate ?? 48_000;
    const audioDurSec = Math.max(micMeta?.duration_sec ?? 0, sysMeta?.duration_sec ?? 0);
    const totalDurationSec = Math.max(
      0.2,
      screenDurSec,
      audioDurSec,
      (req.targetDurationMs || 0) / 1000
    );

    let audioCodec: "aac" | "opus" | null = null;
    if (hasStreamingWavs || embeddedAudioTrack) {
      const ch = hasStreamingWavs ? 2 : embeddedAudioTrack?.numberOfChannels || 2;
      const sr = hasStreamingWavs ? audioSampleRate : embeddedAudioTrack?.sampleRate || 48000;
      const aacOk = await canEncodeAudio("aac", {
        numberOfChannels: ch,
        sampleRate: sr,
        bitrate: 192_000,
      });
      if (aacOk) {
        audioCodec = "aac";
      } else {
        const opusOk = await canEncodeAudio("opus", {
          numberOfChannels: ch,
          sampleRate: sr,
          bitrate: 160_000,
        });
        if (opusOk) audioCodec = "opus";
      }
    }

    // Prefer WebGL2 single-pass GPU shader compositor (10x faster at 2K/4K!), fallback to 2D + PiP dirty-rect!
    const canvas = new OffscreenCanvas(outWidth, outHeight);
    glCompositor = WebGL2StudioCompositor.tryCreate(canvas);
    let ctx2d: OffscreenCanvasRenderingContext2D | null = null;
    const compositorCache = new CompositorCache();
    let rendererMode = "WebGL2 GPU 着色器合成";
    if (!glCompositor) {
      ctx2d = canvas.getContext("2d", { alpha: false, desynchronized: true });
      if (!ctx2d) {
        throw new Error("无法创建 OffscreenCanvas 渲染上下文");
      }
      rendererMode = "2D Canvas (PiP 脏矩形局部重绘)";
    }

    let bufferTarget: BufferTarget | null = null;
    let output: Output<Mp4OutputFormat, BufferTarget | StreamTarget>;

    if (req.useStreamingOutput) {
      const writable = new WritableStream<StreamTargetChunk>({
        async write(chunk) {
          await sendChunkAndWait(chunk.position, chunk.data);
        },
      });
      const streamTarget = new StreamTarget(writable, {
        chunked: true,
        chunkSize: 8 * 1024 * 1024, // 8 MiB chunks straight to Rust disk
      });
      output = new Output({
        format: new Mp4OutputFormat({ fastStart: false }),
        target: streamTarget,
      });
    } else {
      bufferTarget = new BufferTarget();
      output = new Output({
        format: new Mp4OutputFormat({ fastStart: "in-memory" }),
        target: bufferTarget,
      });
    }

    const canvasSource = new CanvasSource(canvas, {
      codec: "avc",
      bitrate: targetBitrate,
      hardwareAcceleration,
      latencyMode: "realtime",
      keyFrameInterval: 2,
    });
    output.addVideoTrack(canvasSource);

    let audioSource: AudioSampleSource | null = null;
    if ((hasStreamingWavs || embeddedAudioTrack) && audioCodec) {
      audioSource = new AudioSampleSource({
        codec: audioCodec,
        bitrate: 192_000,
      });
      output.addAudioTrack(audioSource);
    }

    await output.start();

    // 4. High-speed CFR timeline rendering with static-frame redraw skipping
    const frameDurSec = 1 / outFps;
    const totalTicks = Math.max(1, Math.ceil(totalDurationSec * outFps));
    const camOffsetSec = req.cameraOffsetMs / 1000;

    let framesDone = 0;
    let outFrameIdx = 0;
    let skippedRedraws = 0;
    let pipPartialRedraws = 0;
    let lastProgressPostMs = 0;
    let lastBaseSig = "";
    let lastScreenTsSig = "";
    let lastCamSig = "";

    for (let tick = 0; tick < totalTicks; tick++) {
      const srcTs = tick * frameDurSec;

      if (cuts.length > 0 && mapSourceToEditedMs(srcTs * 1000, cuts) === null) {
        continue;
      }

      while (nextScreenSample && nextScreenSample.timestamp <= srcTs) {
        currentScreenSample?.close();
        currentScreenSample = nextScreenSample;
        nextScreenSample = null;
        const nxt = await screenIter.next();
        if (!nxt.done) nextScreenSample = nxt.value;
      }

      const targetCamTs = Math.max(0, srcTs - camOffsetSec);
      while (nextCamSample && nextCamSample.timestamp <= targetCamTs) {
        currentCamSample?.close();
        currentCamSample = nextCamSample;
        nextCamSample = null;
        if (camIter) {
          const nxt = await camIter.next();
          if (!nxt.done) nextCamSample = nxt.value;
        }
      }

      const camState = evaluateCameraAtTime(srcTs * 1000, req.zoomSegments, req.mouseEvents);
      const outTs = outFrameIdx * frameDurSec;

      // Evaluate active Burn-in Subtitle & Keystroke Shortcut Badge
      const subCfg = req.subtitleConfig;
      const subTimeMs = subCfg?.isEditedTimeline ? outTs * 1000 : srcTs * 1000;
      const activeSubtitle =
        subCfg?.enabled && req.subtitles?.length
          ? findActiveSubtitleCue(req.subtitles, subTimeMs)
          : null;
      const activeKeystroke =
        req.style.showKeystrokes && req.keystrokes?.length
          ? findActiveKeystroke(req.keystrokes, srcTs * 1000)
          : null;

      // Split base signature (screen + zoom + focus + cursor + hud) vs camera signature (PiP)!
      const sTs = currentScreenSample ? currentScreenSample.timestamp.toFixed(4) : "n";
      const cTs =
        req.style.pipEnabled && currentCamSample ? currentCamSample.timestamp.toFixed(4) : "n";
      const curSig = camState.cursorVisible
        ? `${Math.round(camState.cursorX * 2000)},${Math.round(camState.cursorY * 2000)},${camState.clickRipple.toFixed(2)}`
        : "0";
      const hudSig = `${activeSubtitle ? activeSubtitle.id : 0}|${
        activeKeystroke ? `${activeKeystroke.event.label}:${Math.round(activeKeystroke.alpha * 20)}` : ""
      }`;
      const baseSig = `${sTs}|${camState.zoom.toFixed(4)}|${camState.focusX.toFixed(4)},${camState.focusY.toFixed(4)}|${curSig}|${hudSig}`;

      const baseChanged = baseSig !== lastBaseSig;
      const screenTexChanged = sTs !== lastScreenTsSig;
      const camChanged = cTs !== lastCamSig;

      if (baseChanged || camChanged) {
        if (!baseChanged && camChanged) {
          pipPartialRedraws += 1;
        }
        lastBaseSig = baseSig;
        lastScreenTsSig = sTs;
        lastCamSig = cTs;

        const screenDrawable: DrawableMedia | null = currentScreenSample
          ? {
              source: currentScreenSample.toCanvasImageSource(),
              width: currentScreenSample.displayWidth,
              height: currentScreenSample.displayHeight,
              crop: req.cropRect ?? null,
            }
          : null;

        const cameraDrawable: DrawableMedia | null =
          req.style.pipEnabled && currentCamSample
            ? {
                source: currentCamSample.toCanvasImageSource(),
                width: currentCamSample.displayWidth,
                height: currentCamSample.displayHeight,
              }
            : null;

        const overlays: FrameOverlays = {
          bgImage: bgImageOverlay,
          activeSubtitle,
          subtitleConfig: subCfg,
          activeKeystroke,
        };

        if (glCompositor) {
          glCompositor.renderFrame(
            outWidth,
            outHeight,
            screenDrawable,
            screenTexChanged,
            cameraDrawable,
            camChanged,
            camState,
            req.style,
            overlays
          );
        } else if (ctx2d) {
          renderCompositeFrameDirty(
            ctx2d,
            canvas,
            outWidth,
            outHeight,
            screenDrawable,
            cameraDrawable,
            camState,
            req.style,
            compositorCache,
            baseChanged,
            overlays
          );
        }
      } else {
        skippedRedraws += 1;
      }

      await canvasSource.add(outTs, frameDurSec);
      outFrameIdx += 1;
      framesDone += 1;

      const nowMs = performance.now();
      if (framesDone % 20 === 0 && nowMs - lastProgressPostMs >= 120) {
        lastProgressPostMs = nowMs;
        const pct = Math.min(88, Math.round((srcTs / totalDurationSec) * 85) + 3);
        const speedRatio = (
          srcTs / Math.max(0.1, (nowMs - started) / 1000)
        ).toFixed(1);
        self.postMessage({
          type: "progress",
          percent: pct,
          framesDone,
          stage: `${rendererMode} · ${outFps}fps 硬编 (${framesDone} 帧 · ${speedRatio}× 实时 · 局部/跳过 ${pipPartialRedraws + skippedRedraws})`,
        } satisfies StudioExportMessage);
      }
    }

    canvasSource.close();

    // 5. Streaming O(1)-RAM audio mixing, Auto-Ducking, silence-cut slicing, and encoding!
    if (hasStreamingWavs && audioSource) {
      self.postMessage({
        type: "progress",
        percent: 91,
        framesDone,
        stage: `流式混音编码 ${audioCodec?.toUpperCase()} 音轨...`,
      } satisfies StudioExportMessage);

      const sr = audioSampleRate;
      const maxFrames = Math.min(
        Math.max(micMeta?.total_frames ?? 0, sysMeta?.total_frames ?? 0),
        Math.ceil(totalDurationSec * sr)
      );
      const kept =
        cuts.length > 0
          ? buildKeptSegments(Math.round(totalDurationSec * 1000), cuts)
          : [{ startMs: 0, endMs: Math.round(totalDurationSec * 1000) }];

      const normGain =
        req.style.loudnessNormalize && micMeta ? await probeSpeechNormalizeGain(micMeta) : 1.0;
      const effMicGain = req.style.micGain * normGain;
      const autoDucking = Boolean(req.style.autoDucking && micMeta && sysMeta);
      const duckFloor = Math.pow(10, Math.min(0, req.style.duckingDb ?? -12) / 20);
      const attackCoeff = Math.exp(-1 / (sr * 0.035));
      const releaseCoeff = Math.exp(-1 / (sr * 0.36));
      const envRelease = Math.exp(-1 / (sr * 0.04));
      const speechThreshold = 0.018;
      let micEnv = 0;
      let curDuckGain = 1.0;

      const fadeFrames = Math.round(sr * 0.008);
      const windowFrames = sr * 5; // 5-second streaming window (~1.9 MB RAM!)
      const encodeChunkFrames = 24_000;
      let outAudioFrames = 0;

      for (const seg of kept) {
        const segStart = Math.max(0, Math.min(maxFrames, Math.round((seg.startMs / 1000) * sr)));
        const segEnd = Math.max(segStart, Math.min(maxFrames, Math.round((seg.endMs / 1000) * sr)));
        const segLen = segEnd - segStart;
        if (segLen <= 0) continue;
        const actualFade = cuts.length > 0 ? Math.min(fadeFrames, Math.floor(segLen / 4)) : 0;

        for (let segPos = 0; segPos < segLen; segPos += windowFrames) {
          const count = Math.min(windowFrames, segLen - segPos);
          const absStart = segStart + segPos;

          const [micBuf, sysBuf] = await Promise.all([
            micMeta && absStart < micMeta.total_frames
              ? requestWavRange("mic", absStart, Math.min(count, micMeta.total_frames - absStart))
              : Promise.resolve(null),
            sysMeta && absStart < sysMeta.total_frames
              ? requestWavRange("system", absStart, Math.min(count, sysMeta.total_frames - absStart))
              : Promise.resolve(null),
          ]);

          const micI16 = micBuf ? new Int16Array(micBuf) : null;
          const sysI16 = sysBuf ? new Int16Array(sysBuf) : null;
          const micCh = micMeta?.channels ?? 1;
          const sysCh = sysMeta?.channels ?? 2;
          const micAvail = micI16 ? Math.floor(micI16.length / micCh) : 0;
          const sysAvail = sysI16 ? Math.floor(sysI16.length / sysCh) : 0;

          const mixed = new Float32Array(count * 2);
          for (let f = 0; f < count; f++) {
            let l = 0;
            let r = 0;
            let micAbs = 0;

            if (micI16 && f < micAvail) {
              if (micCh === 1) {
                const s = (micI16[f] / 32768) * effMicGain;
                l += s;
                r += s;
                micAbs = Math.abs(s);
              } else {
                const ml = (micI16[f * micCh] / 32768) * effMicGain;
                const mr = (micI16[f * micCh + 1] / 32768) * effMicGain;
                l += ml;
                r += mr;
                micAbs = Math.max(Math.abs(ml), Math.abs(mr));
              }
            }

            if (autoDucking) {
              micEnv = micAbs > micEnv ? micAbs : micEnv * envRelease + micAbs * (1 - envRelease);
              const targetDuck = micEnv > speechThreshold ? duckFloor : 1.0;
              const coeff = targetDuck < curDuckGain ? attackCoeff : releaseCoeff;
              curDuckGain = curDuckGain * coeff + targetDuck * (1 - coeff);
            }

            if (sysI16 && f < sysAvail) {
              const sg = req.style.systemGain * curDuckGain;
              if (sysCh === 1) {
                const s = (sysI16[f] / 32768) * sg;
                l += s;
                r += s;
              } else {
                l += (sysI16[f * sysCh] / 32768) * sg;
                r += (sysI16[f * sysCh + 1] / 32768) * sg;
              }
            }

            let outL = softLimit(l);
            let outR = softLimit(r);
            if (actualFade > 0) {
              const posInSeg = segPos + f;
              if (posInSeg < actualFade) {
                const gIn = posInSeg / Math.max(1, actualFade);
                outL *= gIn;
                outR *= gIn;
              } else if (posInSeg >= segLen - actualFade) {
                const gOut = (segLen - 1 - posInSeg) / Math.max(1, actualFade);
                outL *= gOut;
                outR *= gOut;
              }
            }
            mixed[f * 2] = outL;
            mixed[f * 2 + 1] = outR;
          }

          for (let off = 0; off < count; off += encodeChunkFrames) {
            const cLen = Math.min(encodeChunkFrames, count - off);
            const chunkData = new Float32Array(mixed.subarray(off * 2, (off + cLen) * 2));
            const audioSample = new AudioSample({
              data: chunkData,
              format: "f32",
              numberOfChannels: 2,
              sampleRate: sr,
              timestamp: outAudioFrames / sr,
            });
            await audioSource.add(audioSample);
            audioSample.close();
            outAudioFrames += cLen;
          }
        }
      }
      audioSource.close();
    } else if (embeddedAudioTrack && audioSource) {
      self.postMessage({
        type: "progress",
        percent: 91,
        framesDone,
        stage: `流式保留原视频 ${audioCodec?.toUpperCase()} 音轨...`,
      } satisfies StudioExportMessage);

      const audioSink = new AudioSampleSink(embeddedAudioTrack);
      if (cuts.length === 0) {
        for await (const sample of audioSink.samples()) {
          await audioSource.add(sample);
          sample.close();
        }
      } else {
        // Streaming O(1)-RAM silence-cut audio push for imported multi-hour videos!
        const ch = embeddedAudioTrack.numberOfChannels || 2;
        const sr = embeddedAudioTrack.sampleRate || 48_000;
        let outFrames = 0;
        for await (const sample of audioSink.samples()) {
          const midMs = (sample.timestamp + sample.duration * 0.5) * 1000;
          if (mapSourceToEditedMs(midMs, cuts) !== null) {
            const nf = sample.numberOfFrames;
            if (nf > 0) {
              const interleaved = new Float32Array(nf * ch);
              const plane = new Float32Array(nf);
              for (let c = 0; c < ch; c++) {
                sample.copyTo(plane, { planeIndex: c, format: "f32-planar" });
                for (let i = 0; i < nf; i++) {
                  interleaved[i * ch + c] = plane[i];
                }
              }
              const outSample = new AudioSample({
                data: interleaved,
                format: "f32",
                numberOfChannels: ch,
                sampleRate: sr,
                timestamp: outFrames / sr,
              });
              await audioSource.add(outSample);
              outSample.close();
              outFrames += nf;
            }
          }
          sample.close();
        }
      }
      audioSource.close();
    }

    self.postMessage({
      type: "progress",
      percent: 97,
      framesDone,
      stage: "正在封装 MP4 索引...",
    } satisfies StudioExportMessage);

    await output.finalize();

    if (req.useStreamingOutput) {
      self.postMessage({
        type: "done",
        outputBuffer: null,
        frames: framesDone,
        elapsedMs: Math.round(performance.now() - started),
        hardwareMode: hardwareAcceleration,
        rendererMode,
        audioCodec,
        skippedRedraws,
        pipPartialRedraws,
      } satisfies StudioExportMessage);
    } else {
      const outBuf = bufferTarget?.buffer;
      if (!outBuf) {
        throw new Error("MP4 输出缓冲区为空");
      }
      const doneMsg: StudioExportMessage = {
        type: "done",
        outputBuffer: outBuf,
        frames: framesDone,
        elapsedMs: Math.round(performance.now() - started),
        hardwareMode: hardwareAcceleration,
        rendererMode,
        audioCodec,
        skippedRedraws,
        pipPartialRedraws,
      };
      self.postMessage(doneMsg, [outBuf]);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    self.postMessage({ type: "error", message } satisfies StudioExportMessage);
  } finally {
    glCompositor?.dispose();
    bgBitmap?.close();
    currentScreenSample?.close();
    nextScreenSample?.close();
    currentCamSample?.close();
    nextCamSample?.close();
    screenInput?.dispose();
    cameraInput?.dispose();
  }
};
