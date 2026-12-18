export type DecodedPcmWav = {
  sampleRate: number;
  channels: number;
  frames: number;
  interleaved: Float32Array;
};

/**
 * Parse a standard RIFF PCM 16-bit WAV file (as written by Rust capture_audio.rs)
 * into interleaved float32 samples normalized to [-1, 1].
 */
export function parsePcm16Wav(buffer: ArrayBuffer): DecodedPcmWav {
  const view = new DataView(buffer);
  if (buffer.byteLength < 44) {
    throw new Error("WAV 文件过短，无法解析");
  }
  const riff = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3)
  );
  const wave = String.fromCharCode(
    view.getUint8(8),
    view.getUint8(9),
    view.getUint8(10),
    view.getUint8(11)
  );
  if (riff !== "RIFF" || wave !== "WAVE") {
    throw new Error("不是有效的 RIFF/WAVE 文件");
  }

  let offset = 12;
  let channels = 2;
  let sampleRate = 48000;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.byteLength) {
    const chunkId = String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3)
    );
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;

    if (chunkId === "fmt " && bodyStart + 16 <= buffer.byteLength) {
      channels = view.getUint16(bodyStart + 2, true);
      sampleRate = view.getUint32(bodyStart + 4, true);
      bitsPerSample = view.getUint16(bodyStart + 14, true);
    } else if (chunkId === "data") {
      dataOffset = bodyStart;
      dataSize = Math.min(chunkSize, buffer.byteLength - bodyStart);
      break;
    }

    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || bitsPerSample !== 16) {
    throw new Error(`暂仅支持 16-bit PCM WAV (检测到 ${bitsPerSample}-bit)`);
  }

  const totalSamples = Math.floor(dataSize / 2);
  const frames = Math.floor(totalSamples / Math.max(1, channels));
  const interleaved = new Float32Array(frames * channels);
  for (let i = 0; i < interleaved.length; i++) {
    interleaved[i] = view.getInt16(dataOffset + i * 2, true) / 32768;
  }

  return {
    sampleRate,
    channels,
    frames,
    interleaved,
  };
}

/** Gentle soft-clipper so summing mic + system audio never produces harsh digital distortion. */
export function softLimit(x: number): number {
  if (Math.abs(x) <= 0.9) return x;
  return Math.tanh(x);
}

export type AudioMixOptions = {
  /** Automatically lower background/system music whenever the speaker talks on mic. */
  autoDucking?: boolean;
  /** Ducking attenuation in dB (negative, e.g. -12 dB -> ~0.25x music volume during speech). */
  duckingDb?: number;
  /** Automatically normalize active microphone speech RMS to broadcast loudness (-18 dBFS). */
  loudnessNormalize?: boolean;
};

/** Compute auto-gain multiplier to bring active speech RMS up to -18 dBFS safely. */
function computeSpeechNormalizeGain(wav: DecodedPcmWav): number {
  let sumSq = 0;
  let active = 0;
  const ch = Math.max(1, wav.channels);
  for (let f = 0; f < wav.frames; f++) {
    let s = 0;
    for (let c = 0; c < ch; c++) s += wav.interleaved[f * ch + c];
    s /= ch;
    if (Math.abs(s) > 0.004) {
      sumSq += s * s;
      active += 1;
    }
  }
  if (active < 400) return 1.0;
  const rms = Math.sqrt(sumSq / active);
  const targetRms = 0.125; // -18 dBFS
  return Math.max(1.0, Math.min(8.0, targetRms / Math.max(1e-4, rms)));
}

/**
 * Mix optional microphone + system WAV tracks into a single interleaved 48kHz stereo Float32Array,
 * with optional broadcast Loudness Leveling and smooth side-chain Auto-Ducking!
 */
export function mixWavTracks(
  mic: DecodedPcmWav | null,
  system: DecodedPcmWav | null,
  micGain: number,
  systemGain: number,
  options: AudioMixOptions = {}
): DecodedPcmWav | null {
  if (!mic && !system) return null;

  const sampleRate = mic?.sampleRate ?? system?.sampleRate ?? 48000;
  const maxFrames = Math.max(mic?.frames ?? 0, system?.frames ?? 0);
  if (maxFrames === 0) return null;

  const autoDucking = Boolean(options.autoDucking && mic && system);
  const duckingDb = options.duckingDb ?? -12;
  const duckFloor = Math.pow(10, Math.min(0, duckingDb) / 20); // e.g. -12dB => 0.251
  const normGain =
    options.loudnessNormalize && mic ? computeSpeechNormalizeGain(mic) : 1.0;
  const effMicGain = micGain * normGain;

  // Smooth side-chain envelope follower for Auto-Ducking (35ms attack, 360ms release)
  const attackCoeff = Math.exp(-1 / (sampleRate * 0.035));
  const releaseCoeff = Math.exp(-1 / (sampleRate * 0.36));
  const envRelease = Math.exp(-1 / (sampleRate * 0.04));
  const speechThreshold = 0.018; // ~-35 dBFS after speech norm
  let micEnv = 0;
  let curDuckGain = 1.0;

  const out = new Float32Array(maxFrames * 2);

  for (let f = 0; f < maxFrames; f++) {
    let l = 0;
    let r = 0;
    let micAbs = 0;

    if (mic && f < mic.frames) {
      if (mic.channels === 1) {
        const s = mic.interleaved[f] * effMicGain;
        l += s;
        r += s;
        micAbs = Math.abs(s);
      } else {
        const ml = mic.interleaved[f * mic.channels] * effMicGain;
        const mr = mic.interleaved[f * mic.channels + 1] * effMicGain;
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

    if (system && f < system.frames) {
      const sg = systemGain * curDuckGain;
      if (system.channels === 1) {
        const s = system.interleaved[f] * sg;
        l += s;
        r += s;
      } else {
        l += system.interleaved[f * system.channels] * sg;
        r += system.interleaved[f * system.channels + 1] * sg;
      }
    }

    out[f * 2] = softLimit(l);
    out[f * 2 + 1] = softLimit(r);
  }

  return {
    sampleRate,
    channels: 2,
    frames: maxFrames,
    interleaved: out,
  };
}
