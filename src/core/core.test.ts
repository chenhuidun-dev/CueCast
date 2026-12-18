import test from "node:test";
import assert from "node:assert/strict";
import {
  computeClampedViewport,
  evaluateCameraAtTime,
  generateAutoZoomSegments,
} from "./autoZoom.ts";
import { mixWavTracks, parsePcm16Wav, softLimit } from "./wavMix.ts";
import {
  buildKeptSegments,
  detectSilenceCuts,
  generateSrtFromScript,
  mapSourceToEditedMs,
  mergeTimeRanges,
} from "./silenceCut.ts";
import { findActiveKeystroke, findActiveSubtitleCue, parseSrt } from "./subtitles.ts";
import {
  localBreathCut,
  mergeLineWithPrev,
  splitLineAtToken,
  toggleBreathGapAfter,
  tokenizeForManualSplit,
} from "./scriptTools.ts";
import type { MouseEventItem } from "../types.ts";

function buildPcm16StereoWav(sampleRate: number, frames: number, fillValue: number): ArrayBuffer {
  const dataBytes = frames * 2 * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 2, true); // stereo
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);

  const pcmVal = Math.round(Math.max(-1, Math.min(1, fillValue)) * 32767);
  for (let i = 0; i < frames * 2; i++) {
    view.setInt16(44 + i * 2, pcmVal, true);
  }
  return buf;
}

test("computeClampedViewport never leaks outside [0, 1] near corners", () => {
  const topLeft = computeClampedViewport(0.02, 0.03, 2.0);
  assert.equal(topLeft.sx, 0);
  assert.equal(topLeft.sy, 0);
  assert.equal(topLeft.sw, 0.5);
  assert.equal(topLeft.sh, 0.5);

  const bottomRight = computeClampedViewport(0.99, 0.98, 2.5);
  assert.ok(bottomRight.sx >= 0);
  assert.ok(bottomRight.sy >= 0);
  assert.ok(Math.abs(bottomRight.sx + bottomRight.sw - 1) < 1e-9);
  assert.ok(Math.abs(bottomRight.sy + bottomRight.sh - 1) < 1e-9);
});

test("generateAutoZoomSegments clusters nearby clicks and separates distant ones", () => {
  const events: MouseEventItem[] = [
    { t_ms: 1000, x: 0.25, y: 0.3, inside: true, kind: "down", button: "left" },
    { t_ms: 1500, x: 0.29, y: 0.32, inside: true, kind: "down", button: "left" },
    { t_ms: 6000, x: 0.8, y: 0.75, inside: true, kind: "down", button: "left" },
  ];

  const segs = generateAutoZoomSegments(events, 10_000);
  assert.equal(segs.length, 2);
  assert.ok(segs[0].endMs <= segs[1].startMs, "segments must not overlap");
  assert.ok(segs[0].targetX > 0.24 && segs[0].targetX < 0.3);
  assert.ok(segs[1].targetX > 0.79);
});

test("evaluateCameraAtTime smoothly ramps zoom and triggers click ripple", () => {
  const events: MouseEventItem[] = [
    { t_ms: 900, x: 0.4, y: 0.5, inside: true, kind: "move" },
    { t_ms: 1000, x: 0.42, y: 0.52, inside: true, kind: "down", button: "left" },
  ];
  const segs = generateAutoZoomSegments(events, 5000);

  const before = evaluateCameraAtTime(100, segs, events);
  assert.equal(before.zoom, 1.0);

  const mid = evaluateCameraAtTime(1100, segs, events);
  assert.ok(mid.zoom > 1.5, "should be zoomed in during active segment");
  assert.ok(mid.clickRipple > 0 && mid.clickRipple < 1, "should show click ripple 100ms after down");
  assert.equal(mid.cursorVisible, true);

  const after = evaluateCameraAtTime(4800, segs, events);
  assert.equal(after.zoom, 1.0);
});

test("parsePcm16Wav and mixWavTracks combine dual tracks with soft limiting", () => {
  const micWav = parsePcm16Wav(buildPcm16StereoWav(48000, 100, 0.7));
  const sysWav = parsePcm16Wav(buildPcm16StereoWav(48000, 150, 0.6));

  assert.equal(micWav.sampleRate, 48000);
  assert.equal(micWav.frames, 100);
  assert.equal(sysWav.frames, 150);

  const mixed = mixWavTracks(micWav, sysWav, 1.0, 1.0);
  assert.ok(mixed !== null);
  assert.equal(mixed.frames, 150);
  // 0.7 + 0.6 = 1.3 -> soft-limited strictly <= 1.0
  assert.ok(mixed.interleaved[0] > 0.8 && mixed.interleaved[0] < 1.0);
  // After mic ends (frame 120), only sysWav contributes (~0.6)
  assert.ok(Math.abs(mixed.interleaved[120 * 2] - 0.6) < 0.01);
  assert.ok(Math.abs(softLimit(0.5) - 0.5) < 1e-9);
});

test("detectSilenceCuts finds middle dead air and preserves breath padding", () => {
  const sr = 48000;
  // 1s speech + 1.5s silence + 1s speech = 3.5s
  const totalFrames = Math.round(sr * 3.5);
  const interleaved = new Float32Array(totalFrames * 2);
  for (let f = 0; f < totalFrames; f++) {
    const t = f / sr;
    const isSpeech = t < 1.0 || t >= 2.5;
    const val = isSpeech ? 0.25 * Math.sin(2 * Math.PI * 440 * t) : 0.0;
    interleaved[f * 2] = val;
    interleaved[f * 2 + 1] = val;
  }

  const cuts = detectSilenceCuts(
    { sampleRate: sr, channels: 2, frames: totalFrames, interleaved },
    { thresholdDb: -36, minSilenceMs: 650, paddingMs: 140 }
  );
  assert.equal(cuts.length, 1);
  assert.ok(cuts[0].startMs >= 1100 && cuts[0].startMs <= 1200);
  assert.ok(cuts[0].endMs >= 2300 && cuts[0].endMs <= 2400);

  // Mapping timestamps across the cut
  assert.equal(mapSourceToEditedMs(500, cuts), 500);
  assert.equal(mapSourceToEditedMs(1800, cuts), null);
  const after = mapSourceToEditedMs(3000, cuts);
  assert.ok(after !== null && after < 2000);

  const kept = buildKeptSegments(3500, cuts);
  const srt = generateSrtFromScript("第一句开场白\n第二句总结", kept, true);
  assert.ok(srt.includes("00:00:00,000 -->"));
  assert.ok(srt.includes("第一句开场白"));
  assert.ok(srt.includes("第二句总结"));
});

test("localBreathCut splits long Chinese/English paragraph into rhythmic lines", () => {
  const raw = "欢迎大家来到今天的演示视频，我们一起看看如何用CueCast完成自动缩放录屏和离线语音跟随提词！";
  const out = localBreathCut(raw, 16);
  const lines = out.split("\n").filter((l) => l.trim().length > 0);
  assert.ok(lines.length >= 3, `expected >=3 breath lines, got ${lines.length}`);
});

test("manual click-to-split, merge, and breath gap helpers work cleanly", () => {
  const tokens = tokenizeForManualSplit("欢迎使用CueCast提词器");
  assert.deepEqual(tokens, ["欢", "迎", "使", "用", "CueCast", "提", "词", "器"]);

  const split = splitLineAtToken(["欢迎使用CueCast提词器"], 0, 3);
  assert.deepEqual(split, ["欢迎使用", "CueCast提词器"]);

  const merged = mergeLineWithPrev(split, 1);
  assert.deepEqual(merged, ["欢迎使用CueCast提词器"]);

  const asciiMerged = mergeLineWithPrev(["Hello", "World"], 1);
  assert.deepEqual(asciiMerged, ["Hello World"]);

  const withGap = toggleBreathGapAfter(["第一句", "第二句"], 0);
  assert.deepEqual(withGap, ["第一句", "", "第二句"]);

  const gapRemoved = toggleBreathGapAfter(withGap, 0);
  assert.deepEqual(gapRemoved, ["第一句", "第二句"]);
});

test("parseSrt, findActiveSubtitleCue, and findActiveKeystroke work accurately", () => {
  const srt = `1
00:00:01,200 --> 00:00:03,500
大家好，欢迎使用 CueCast！

2
00:00:04,000 --> 00:00:06,500
今天演示 ChatGPT 与 Docker 镜像。
`;
  const cues = parseSrt(srt);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].startMs, 1200);
  assert.equal(cues[1].endMs, 6500);

  assert.equal(findActiveSubtitleCue(cues, 500), null);
  assert.equal(findActiveSubtitleCue(cues, 2000)?.text, "大家好，欢迎使用 CueCast！");
  assert.equal(findActiveSubtitleCue(cues, 5000)?.id, 2);

  const ks = [{ t_ms: 2000, label: "Ctrl + S", keys: ["Ctrl", "S"] }];
  const hit = findActiveKeystroke(ks, 2500);
  assert.ok(hit && hit.event.label === "Ctrl + S" && hit.alpha === 1);
  assert.equal(findActiveKeystroke(ks, 4000), null);
});

test("mixWavTracks Auto-Ducking lowers BGM during speech and restores it smoothly", () => {
  const sr = 48000;
  const totalFrames = sr * 2; // 2 seconds: 0-1s loud mic, 1-2s silent mic; constant 0.5 system music
  const micBuf = new Float32Array(totalFrames);
  const sysBuf = new Float32Array(totalFrames * 2);
  for (let f = 0; f < totalFrames; f++) {
    const t = f / sr;
    micBuf[f] = t < 0.8 ? 0.25 * Math.sin(2 * Math.PI * 300 * t) : 0.0;
    sysBuf[f * 2] = 0.5;
    sysBuf[f * 2 + 1] = 0.5;
  }

  const mixed = mixWavTracks(
    { sampleRate: sr, channels: 1, frames: totalFrames, interleaved: micBuf },
    { sampleRate: sr, channels: 2, frames: totalFrames, interleaved: sysBuf },
    1.0,
    1.0,
    { autoDucking: true, duckingDb: -12, loudnessNormalize: false }
  );
  assert.ok(mixed !== null);

  // Measure average DC offset at 0.5s (mid-speech: sys should be ducked to ~0.125) vs 1.9s (silent mic: sys back near ~0.5)
  let sumSpeech = 0;
  for (let f = Math.round(sr * 0.45); f < Math.round(sr * 0.55); f++) {
    sumSpeech += mixed.interleaved[f * 2];
  }
  const avgSpeechDc = sumSpeech / Math.round(sr * 0.1);

  let sumSilent = 0;
  for (let f = Math.round(sr * 1.85); f < Math.round(sr * 1.95); f++) {
    sumSilent += mixed.interleaved[f * 2];
  }
  const avgSilentDc = sumSilent / Math.round(sr * 0.1);

  assert.ok(avgSpeechDc < 0.2, `expected ducked music DC < 0.2, got ${avgSpeechDc}`);
  assert.ok(avgSilentDc > 0.42, `expected restored music DC > 0.42, got ${avgSilentDc}`);
});

test("mergeTimeRanges merges trim, pauses, silence cuts, and manual cuts cleanly", () => {
  const merged = mergeTimeRanges(
    [
      { startMs: 0, endMs: 1000 },
      { startMs: 900, endMs: 1500 },
      { startMs: 4000, endMs: 5200 },
      { startMs: 9000, endMs: 12000 },
    ],
    10_000
  );
  assert.deepEqual(merged, [
    { startMs: 0, endMs: 1500 },
    { startMs: 4000, endMs: 5200 },
    { startMs: 9000, endMs: 10000 },
  ]);
});

test("24H+ / 100H+ subtitles, O(log N) autoZoom, keystrokes, and silenceCut scale cleanly", () => {
  // 1. Subtitles beyond 24h and 100h
  const longSrt = `1
25:30:00,000 --> 25:30:04,500
第 25 小时测试字幕

2
120:00:00,500 --> 120:00:05,000
第 120 小时超长字幕
`;
  const cues = parseSrt(longSrt);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].startMs, (25 * 3600 + 30 * 60) * 1000);
  assert.equal(cues[1].startMs, 120 * 3600 * 1000 + 500);
  assert.equal(findActiveSubtitleCue(cues, 120 * 3600 * 1000 + 1000)?.id, 2);

  // 2. 24-hour timeline: 2,000 zoom segments, 50,000 mouse events, 2,000 keystrokes, 1,000 cuts
  const zoomSegs = Array.from({ length: 2000 }, (_, i) => ({
    id: `z_${i}`,
    startMs: i * 40_000,
    endMs: i * 40_000 + 5_000,
    targetX: 0.3,
    targetY: 0.7,
    scale: 1.7,
  }));
  const mouseEvents: MouseEventItem[] = Array.from({ length: 50_000 }, (_, i) => ({
    t_ms: i * 1700,
    x: 0.5,
    y: 0.5,
    inside: true,
    kind: "move",
  }));
  const keystrokes = Array.from({ length: 2000 }, (_, i) => ({
    t_ms: i * 43_000,
    label: "Ctrl + S",
    keys: ["Ctrl", "S"],
  }));
  const cuts = Array.from({ length: 1000 }, (_, i) => ({
    startMs: i * 80_000 + 10_000,
    endMs: i * 80_000 + 15_000,
  }));

  const t0 = performance.now();
  const state = evaluateCameraAtTime(1500 * 40_000 + 2500, zoomSegs, mouseEvents);
  const ks = findActiveKeystroke(keystrokes, 1500 * 43_000 + 400);
  const insideCut = mapSourceToEditedMs(500 * 80_000 + 12_000, cuts);
  const afterCuts = mapSourceToEditedMs(500 * 80_000 + 20_000, cuts);
  const elapsed = performance.now() - t0;

  assert.ok(state.zoom > 1.65);
  assert.equal(ks?.event.label, "Ctrl + S");
  assert.equal(insideCut, null);
  assert.equal(afterCuts, 500 * 80_000 + 20_000 - 501 * 5_000);
  assert.ok(elapsed < 50, `24H O(log N) lookups should be <50ms, took ${elapsed.toFixed(2)}ms`);
});
