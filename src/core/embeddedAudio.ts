import { ALL_FORMATS, AudioSampleSink, BufferSource, Input, UrlSource } from "mediabunny";
import type { DecodedPcmWav } from "./wavMix";

export type ExtractedMono16kAudio = {
  pcmWav: DecodedPcmWav;
  pcm16Bytes: Uint8Array;
};

/**
 * Downsample interleaved or planar audio chunks to 16kHz mono Float32 + Int16 bytes.
 * Used for silence-cut detection and offline SenseVoice/Zipformer ASR on imported videos (MP4/MOV/MKV/WebM).
 */
export async function extractEmbeddedAudioMono16k(
  videoUrl: string
): Promise<ExtractedMono16kAudio | null> {
  // Path A: Stream-demux via Mediabunny (supports MP4, MOV, MKV, WebM with low memory!)
  let input: Input | null = null;
  try {
    try {
      input = new Input({
        formats: ALL_FORMATS,
        source: new UrlSource(videoUrl),
      });
      await input.getPrimaryAudioTrack();
    } catch {
      input?.dispose();
      const buf = await fetch(videoUrl).then((r) => r.arrayBuffer());
      input = new Input({
        formats: ALL_FORMATS,
        source: new BufferSource(buf),
      });
    }

    const audioTrack = await input.getPrimaryAudioTrack();
    if (!audioTrack) return null;

    const sr = audioTrack.sampleRate || 48_000;
    const ch = Math.max(1, audioTrack.numberOfChannels || 1);
    const step = Math.max(1, sr / 16_000);
    const sink = new AudioSampleSink(audioTrack);

    const monoChunks: Float32Array[] = [];
    let totalOut = 0;

    for await (const sample of sink.samples()) {
      const nf = sample.numberOfFrames;
      if (nf > 0) {
        const planes: Float32Array[] = [];
        for (let c = 0; c < ch; c++) {
          const p = new Float32Array(nf);
          sample.copyTo(p, { planeIndex: c, format: "f32-planar" });
          planes.push(p);
        }
        const outLen = Math.max(1, Math.floor(nf / step));
        const down = new Float32Array(outLen);
        for (let i = 0; i < outLen; i++) {
          const idx = Math.min(nf - 1, Math.round(i * step));
          let sum = 0;
          for (let c = 0; c < ch; c++) {
            sum += planes[c][idx];
          }
          down[i] = sum / ch;
        }
        monoChunks.push(down);
        totalOut += outLen;
      }
      sample.close();
    }

    if (totalOut === 0) return null;

    const merged = new Float32Array(totalOut);
    let cursor = 0;
    for (const c of monoChunks) {
      merged.set(c, cursor);
      cursor += c.length;
    }

    const int16 = new Int16Array(totalOut);
    for (let i = 0; i < totalOut; i++) {
      const clamped = Math.max(-1, Math.min(1, merged[i]));
      int16[i] = Math.round(clamped * 32767);
    }

    return {
      pcmWav: {
        sampleRate: 16_000,
        channels: 1,
        frames: totalOut,
        interleaved: merged,
      },
      pcm16Bytes: new Uint8Array(int16.buffer),
    };
  } catch {
    return null;
  } finally {
    input?.dispose();
  }
}
