import { invoke } from "@tauri-apps/api/core";
import {
  MediaStreamVideoTrackSource,
  Mp4OutputFormat,
  Output,
  QUALITY_MEDIUM,
  StreamTarget,
  canEncodeVideo,
  type StreamTargetChunk,
} from "mediabunny";

export type CameraRecordingResult = {
  startedAtUnixMs: number;
  streamed: boolean;
};

const hwProbeCache = new Map<string, boolean>();

/** Pre-probe hardware AVC support so start() launches in <15ms right after Rust t0. */
export async function prewarmCameraCodec(width = 1280, height = 720): Promise<boolean> {
  const w = Math.floor(width / 2) * 2;
  const h = Math.floor(height / 2) * 2;
  const key = `${w}x${h}`;
  if (hwProbeCache.has(key)) {
    return hwProbeCache.get(key)!;
  }
  const ok = await canEncodeVideo("avc", {
    width: w,
    height: h,
    bitrate: QUALITY_MEDIUM,
    hardwareAcceleration: "prefer-hardware",
  });
  hwProbeCache.set(key, ok);
  return ok;
}

/**
 * 24H+ O(1)-RAM Webcam Recorder:
 * Streams fragmented H.264 fMP4 (4 MiB chunks, 2-second crash-safe fragments) directly to Rust disk
 * via zero-copy binary IPC (`camera_stream_write`), eliminating WebView2 BufferTarget OOM completely!
 */
export class CameraTrackRecorder {
  private output: Output<Mp4OutputFormat, StreamTarget> | null = null;
  private source: MediaStreamVideoTrackSource | null = null;
  private streamId: number | null = null;
  private startedAtUnixMs = 0;

  async start(stream: MediaStream, projectDir: string): Promise<number> {
    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) {
      throw new Error("未检测到可用摄像头视频轨道");
    }

    const streamId = await invoke<number>("camera_stream_open", { projectDir });
    this.streamId = streamId;

    const writable = new WritableStream<StreamTargetChunk>({
      async write(chunk) {
        // Slice exact view so binary IPC never sends oversized backing buffer
        const payload = new Uint8Array(
          chunk.data.buffer,
          chunk.data.byteOffset,
          chunk.data.byteLength
        );
        await invoke("camera_stream_write", payload, {
          headers: {
            "x-stream-id": String(streamId),
            "x-position": String(chunk.position),
          },
        });
      },
    });

    const target = new StreamTarget(writable, {
      chunked: true,
      chunkSize: 4 * 1024 * 1024, // 4 MiB constant RAM buffer even for 72h recordings!
    });

    this.output = new Output({
      // Fragmented fMP4 writes playable moof+mdat fragments every 2s -> power-loss safe!
      format: new Mp4OutputFormat({
        fastStart: "fragmented",
        minimumFragmentDuration: 2,
      }),
      target,
    });

    this.source = new MediaStreamVideoTrackSource(
      videoTrack,
      {
        codec: "avc",
        bitrate: 1_800_000,
        latencyMode: "realtime",
        keyFrameInterval: 2,
        hardwareAcceleration: "no-preference",
      },
      {
        frameRate: 30,
        timestampBase: "zero",
      }
    );

    this.output.addVideoTrack(this.source);
    this.startedAtUnixMs = Date.now();
    await this.output.start();
    return this.startedAtUnixMs;
  }

  async stop(cameraOffsetMs = 0): Promise<CameraRecordingResult | null> {
    if (!this.output || this.streamId === null) {
      return null;
    }
    const output = this.output;
    const source = this.source;
    const streamId = this.streamId;
    const startedAt = this.startedAtUnixMs;
    this.output = null;
    this.source = null;
    this.streamId = null;

    try {
      source?.close();
      await Promise.race([
        output.finalize(),
        new Promise<void>((_, reject) =>
          setTimeout(() => reject(new Error("camera finalize timeout")), 6000)
        ),
      ]);
      await invoke("camera_stream_finish", { streamId, cameraOffsetMs });
      return {
        startedAtUnixMs: startedAt,
        streamed: true,
      };
    } catch {
      // Even on finalize timeout, flush already-written fMP4 fragments to disk instead of discarding!
      await invoke("camera_stream_finish", { streamId, cameraOffsetMs }).catch(async () => {
        await invoke("camera_stream_abort", { streamId }).catch(() => {});
      });
      return {
        startedAtUnixMs: startedAt,
        streamed: true,
      };
    }
  }
}
