import type { DecodedPcmWav } from "./wavMix";

/**
 * Dual-mode Web Audio preview player (mic + system):
 * - Short recordings (< 150 MB): in-memory Web Audio AudioBuffer (zero-latency silence-cut skips).
 * - Long recordings (>= 150 MB, up to 24h+): streaming HTMLAudioElement -> MediaElementAudioSourceNode -> GainNode
 *   (constant < 20 MB RAM while still supporting >100% gain boost and synced playback!).
 */
export class DualTrackPreviewAudio {
  private ctx: AudioContext | null = null;
  private micBuf: AudioBuffer | null = null;
  private sysBuf: AudioBuffer | null = null;
  private micNode: AudioBufferSourceNode | null = null;
  private sysNode: AudioBufferSourceNode | null = null;

  // Streaming mode for multi-hour WAVs (constant O(1) RAM)
  private streamingMode = false;
  private micAudioEl: HTMLAudioElement | null = null;
  private sysAudioEl: HTMLAudioElement | null = null;
  private micElSource: MediaElementAudioSourceNode | null = null;
  private sysElSource: MediaElementAudioSourceNode | null = null;

  private micGainNode: GainNode | null = null;
  private sysGainNode: GainNode | null = null;
  private micGain = 1.0;
  private sysGain = 0.75;
  private playing = false;

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext({ sampleRate: 48000 });
      this.micGainNode = this.ctx.createGain();
      this.sysGainNode = this.ctx.createGain();
      this.micGainNode.gain.value = this.micGain;
      this.sysGainNode.gain.value = this.sysGain;
      this.micGainNode.connect(this.ctx.destination);
      this.sysGainNode.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  private toAudioBuffer(wav: DecodedPcmWav): AudioBuffer {
    const ctx = this.ensureContext();
    const buf = ctx.createBuffer(wav.channels, wav.frames, wav.sampleRate);
    for (let ch = 0; ch < wav.channels; ch++) {
      const dst = buf.getChannelData(ch);
      for (let f = 0; f < wav.frames; f++) {
        dst[f] = wav.interleaved[f * wav.channels + ch];
      }
    }
    return buf;
  }

  private teardownStreamingElements() {
    if (this.micElSource) {
      try {
        this.micElSource.disconnect();
      } catch {
        // ignore
      }
      this.micElSource = null;
    }
    if (this.sysElSource) {
      try {
        this.sysElSource.disconnect();
      } catch {
        // ignore
      }
      this.sysElSource = null;
    }
    if (this.micAudioEl) {
      this.micAudioEl.pause();
      this.micAudioEl.src = "";
      this.micAudioEl = null;
    }
    if (this.sysAudioEl) {
      this.sysAudioEl.pause();
      this.sysAudioEl.src = "";
      this.sysAudioEl = null;
    }
  }

  load(mic: DecodedPcmWav | null, sys: DecodedPcmWav | null) {
    this.stop();
    this.teardownStreamingElements();
    this.streamingMode = false;
    this.micBuf = mic && mic.frames > 0 ? this.toAudioBuffer(mic) : null;
    this.sysBuf = sys && sys.frames > 0 ? this.toAudioBuffer(sys) : null;
  }

  loadStreaming(micUrl: string | null, sysUrl: string | null) {
    this.stop();
    this.teardownStreamingElements();
    this.micBuf = null;
    this.sysBuf = null;
    this.streamingMode = true;

    const ctx = this.ensureContext();
    if (micUrl && this.micGainNode) {
      const el = new Audio();
      el.crossOrigin = "anonymous";
      el.preload = "auto";
      el.src = micUrl;
      const src = ctx.createMediaElementSource(el);
      src.connect(this.micGainNode);
      this.micAudioEl = el;
      this.micElSource = src;
    }
    if (sysUrl && this.sysGainNode) {
      const el = new Audio();
      el.crossOrigin = "anonymous";
      el.preload = "auto";
      el.src = sysUrl;
      const src = ctx.createMediaElementSource(el);
      src.connect(this.sysGainNode);
      this.sysAudioEl = el;
      this.sysElSource = src;
    }
  }

  setGains(micGain: number, sysGain: number) {
    this.micGain = micGain;
    this.sysGain = sysGain;
    if (this.micGainNode) this.micGainNode.gain.value = micGain;
    if (this.sysGainNode) this.sysGainNode.gain.value = sysGain;
  }

  playFrom(offsetSec: number) {
    this.stopSourcesOnly();
    const safeOffset = Math.max(0, offsetSec);

    if (this.streamingMode) {
      if (!this.micAudioEl && !this.sysAudioEl) return;
      const ctx = this.ensureContext();
      if (ctx.state === "suspended") {
        void ctx.resume();
      }
      const playEl = (el: HTMLAudioElement | null) => {
        if (!el) return;
        try {
          if (!Number.isFinite(el.duration) || safeOffset < el.duration) {
            el.currentTime = safeOffset;
            void el.play().catch(() => {});
          } else {
            el.pause();
          }
        } catch {
          // ignore
        }
      };
      playEl(this.micAudioEl);
      playEl(this.sysAudioEl);
      this.playing = true;
      return;
    }

    if (!this.micBuf && !this.sysBuf) return;

    const ctx = this.ensureContext();
    if (ctx.state === "suspended") {
      void ctx.resume();
    }

    if (this.micBuf && this.micGainNode && safeOffset < this.micBuf.duration) {
      const node = ctx.createBufferSource();
      node.buffer = this.micBuf;
      node.connect(this.micGainNode);
      node.start(0, safeOffset);
      this.micNode = node;
    }
    if (this.sysBuf && this.sysGainNode && safeOffset < this.sysBuf.duration) {
      const node = ctx.createBufferSource();
      node.buffer = this.sysBuf;
      node.connect(this.sysGainNode);
      node.start(0, safeOffset);
      this.sysNode = node;
    }
    this.playing = true;
  }

  stop() {
    this.stopSourcesOnly();
    this.playing = false;
  }

  isPlaying(): boolean {
    return this.playing;
  }

  private stopSourcesOnly() {
    if (this.micAudioEl) {
      this.micAudioEl.pause();
    }
    if (this.sysAudioEl) {
      this.sysAudioEl.pause();
    }
    if (this.micNode) {
      try {
        this.micNode.stop();
        this.micNode.disconnect();
      } catch {
        // already stopped
      }
      this.micNode = null;
    }
    if (this.sysNode) {
      try {
        this.sysNode.stop();
        this.sysNode.disconnect();
      } catch {
        // already stopped
      }
      this.sysNode = null;
    }
  }

  dispose() {
    this.stop();
    this.teardownStreamingElements();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
    this.micBuf = null;
    this.sysBuf = null;
  }
}
