import { memo, useEffect, useRef, useState, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  AppWindow,
  BringToFront,
  CameraOff,
  Crop,
  Eye,
  EyeOff,
  FileVideo,
  Loader2,
  Mic,
  MicOff,
  Monitor,
  MousePointerClick,
  Pause,
  Play,
  RefreshCw,
  ScrollText,
  Search,
  SlidersHorizontal,
  Square,
  Volume2,
  VolumeX,
} from "lucide-react";
import { UiSegmented, UiSelect, UiSlider, UiSwitch } from "./ui/UiControls";
import type {
  AudioDeviceLists,
  AudioLevelsPayload,
  CaptureBounds,
  HotkeyConfig,
  MonitorInfo,
  WindowInfo,
} from "../types";

export type RecorderViewProps = {
  targetKind: "monitor" | "window" | "region";
  setTargetKind: (k: "monitor" | "window" | "region") => void;
  monitors: MonitorInfo[];
  selectedMonitor: number;
  setSelectedMonitor: (idx: number) => void;
  windows: WindowInfo[];
  selectedWindowHwnd: number | null;
  setSelectedWindowHwnd: (hwnd: number | null) => void;
  windowThumb: string | null;
  thumbLoading: boolean;
  onRefreshWindowThumb: (hwnd: number | null) => void;
  selectedRegion: CaptureBounds | null;
  setSelectedRegion: (r: CaptureBounds | null) => void;
  regionFrameVisible: boolean;
  setRegionFrameVisible: (v: boolean) => void;
  onOpenRegionSelector: () => void;
  onRefreshSources: () => void;

  // Media tracks
  captureCamera: boolean;
  setCaptureCamera: (v: boolean) => void;
  cameras: MediaDeviceInfo[];
  selectedCameraId: string;
  setSelectedCameraId: (id: string) => void;
  cameraError: string | null;
  camPreviewRef: RefObject<HTMLVideoElement | null>;

  captureMic: boolean;
  setCaptureMic: (v: boolean) => void;
  audioDevices: AudioDeviceLists;
  selectedMicId: string;
  setSelectedMicId: (id: string) => void;

  captureSystemAudio: boolean;
  setCaptureSystemAudio: (v: boolean) => void;
  selectedSysId: string;
  setSelectedSysId: (id: string) => void;

  // Recording preferences (popover-disclosed)
  hideCursor: boolean;
  setHideCursor: (v: boolean) => void;
  hideBorder: boolean;
  setHideBorder: (v: boolean) => void;
  minimizeOnRecord: boolean;
  setMinimizeOnRecord: (v: boolean) => void;
  showLiveHud: boolean;
  setShowLiveHud: (v: boolean) => void;
  countdownSec: 0 | 3;
  setCountdownSec: (v: 0 | 3) => void;
  recordBitrate: number;
  setRecordBitrate: (v: number) => void;

  // Prompter options
  autoShowPrompter: boolean;
  setAutoShowPrompter: (v: boolean) => void;
  autoClosePrompterOnStop: boolean;
  setAutoClosePrompterOnStop: (v: boolean) => void;
  autoScrollPrompter: boolean;
  setAutoScrollPrompter: (v: boolean) => void;
  prompterOpacity: number;
  setPrompterOpacity: (v: number) => void;
  clickThrough: boolean;

  // Recording lifecycle
  isRecording: boolean;
  isStopping: boolean;
  isRecPaused: boolean;
  busyAction: string | null;
  elapsedMs: number;
  errorMsg: string | null;
  hotkeyWarnings: string[];
  onOpenSettings: () => void;
  activeHotkeys: HotkeyConfig;
  onStartRecording: () => void;
  onStopRecording: () => void;
  onTogglePause: () => void;
  onImportExternalVideo: () => void;
};

function formatDuration(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const min = Math.floor((totalSec % 3600) / 60)
    .toString()
    .padStart(2, "0");
  const sec = (totalSec % 60).toString().padStart(2, "0");
  return h > 0 ? `${h}:${min}:${sec}` : `${min}:${sec}`;
}

// Shared zero-React-rerender audio level dispatcher (single IPC listener -> GPU transform: scaleX)
const levelSubscribers = new Set<(payload: AudioLevelsPayload) => void>();
let levelUnlistenPromise: Promise<() => void> | null = null;

function subscribeAudioLevels(cb: (payload: AudioLevelsPayload) => void): () => void {
  levelSubscribers.add(cb);
  if (!levelUnlistenPromise) {
    levelUnlistenPromise = listen<AudioLevelsPayload>("audio:levels", (ev) => {
      for (const fn of levelSubscribers) {
        fn(ev.payload);
      }
    });
  }
  return () => {
    levelSubscribers.delete(cb);
    if (levelSubscribers.size === 0 && levelUnlistenPromise) {
      const p = levelUnlistenPromise;
      levelUnlistenPromise = null;
      void p.then((unlisten) => unlisten());
    }
  };
}

const LiveAudioBar = memo(function LiveAudioBar({
  channel,
  active,
  color,
}: {
  channel: "mic" | "system";
  active: boolean;
  color: string;
}) {
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = barRef.current;
    if (!active) {
      if (el) el.style.transform = "scaleX(0)";
      return;
    }
    return subscribeAudioLevels((payload) => {
      const node = barRef.current;
      if (!node) return;
      const v = channel === "mic" ? payload.mic_level : payload.system_level;
      const clamped = Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
      node.style.transform = `scaleX(${clamped})`;
    });
  }, [channel, active]);

  return (
    <div
      className="h-[2px] w-full overflow-hidden rounded-full"
      style={{ backgroundColor: "var(--bg-track-rail)" }}
    >
      <div
        ref={barRef}
        className="h-full w-full origin-left will-change-transform transition-transform duration-75"
        style={{
          transform: "scaleX(0)",
          backgroundColor: color,
        }}
      />
    </div>
  );
});

export function RecorderView(props: RecorderViewProps) {
  const [windowSearch, setWindowSearch] = useState("");
  const [showPrefs, setShowPrefs] = useState(false);
  const prefsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!showPrefs) return;
    const onDoc = (e: MouseEvent) => {
      if (prefsRef.current && !prefsRef.current.contains(e.target as Node)) {
        setShowPrefs(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowPrefs(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [showPrefs]);

  const filteredWindows = props.windows.filter((w) => {
    const q = windowSearch.trim().toLowerCase();
    if (!q) return true;
    return w.title.toLowerCase().includes(q) || w.process_name.toLowerCase().includes(q);
  });

  const camOptions =
    props.cameras.length > 0
      ? props.cameras.map((c, i) => ({
          value: c.deviceId,
          label: c.label || `摄像头 ${i + 1}`,
        }))
      : [{ value: "", label: "默认摄像头" }];

  const micOptions = props.audioDevices.mic_devices.map((d) => ({
    value: d.id,
    label: d.name,
    meta: d.is_default ? "默认" : undefined,
  }));

  const sysOptions = props.audioDevices.system_devices.map((d) => ({
    value: d.id,
    label: d.name,
    meta: d.is_default ? "默认" : undefined,
  }));

  const monOptions = props.monitors.map((m) => ({
    value: m.index,
    label: `显示器 ${m.index + 1}`,
    meta: `${m.width}×${m.height}`,
  }));

  return (
    <div className="cc-stage-grid flex flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-8">
      <div className="w-full max-w-[740px] space-y-5">
        {props.errorMsg && (
          <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2 text-xs text-red-400">
            {props.errorMsg}
          </div>
        )}

        {props.hotkeyWarnings.length > 0 && (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-400">
            <span className="truncate">{props.hotkeyWarnings[0]}</span>
            <button
              onClick={props.onOpenSettings}
              className="shrink-0 rounded-lg bg-amber-500/20 px-2.5 py-1 text-[11px] font-medium text-amber-300 hover:bg-amber-500/30 cursor-pointer"
            >
              修改快捷键
            </button>
          </div>
        )}

        {/* 1. VISUAL CAPTURE STAGE */}
        <section className="cc-card rounded-2xl p-4 space-y-4">
          <div className="flex items-center justify-between">
            <UiSegmented
              disabled={props.isRecording}
              value={props.targetKind}
              onChange={props.setTargetKind}
              options={[
                {
                  value: "monitor",
                  label: (
                    <>
                      <Monitor className="w-3.5 h-3.5" />
                      全屏
                    </>
                  ),
                },
                {
                  value: "window",
                  label: (
                    <>
                      <AppWindow className="w-3.5 h-3.5" />
                      窗口
                    </>
                  ),
                },
                {
                  value: "region",
                  label: (
                    <>
                      <Crop className="w-3.5 h-3.5" />
                      区域
                    </>
                  ),
                },
              ]}
            />

            <button
              disabled={props.isRecording}
              onClick={props.onRefreshSources}
              className="cc-btn-ghost rounded-lg p-1.5 cursor-pointer disabled:opacity-40"
              title="刷新采集源与音频设备"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Full Screen: Visual Monitor Cards */}
          {props.targetKind === "monitor" && (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {props.monitors.map((m) => {
                const active = m.index === props.selectedMonitor;
                return (
                  <button
                    key={m.index}
                    type="button"
                    disabled={props.isRecording}
                    onClick={() => props.setSelectedMonitor(m.index)}
                    className={`group relative flex flex-col items-center justify-center rounded-xl p-4 transition-all cursor-pointer ${
                      active ? "cc-btn-active" : "cc-elevated hover:bg-[var(--bg-hover)]"
                    }`}
                    style={{
                      border: active
                        ? "1px solid var(--accent-border)"
                        : "1px solid var(--border-subtle)",
                    }}
                  >
                    <div
                      className="mb-2.5 flex h-12 w-20 items-center justify-center rounded-md border"
                      style={{
                        backgroundColor: "var(--bg-input)",
                        borderColor: active ? "var(--accent)" : "var(--border-strong)",
                      }}
                    >
                      <Monitor
                        className="w-5 h-5"
                        style={{ color: active ? "var(--accent)" : "var(--text-muted)" }}
                      />
                    </div>
                    <div className="text-xs font-semibold cc-text-primary">
                      显示器 {m.index + 1}
                    </div>
                    <div className="mt-0.5 font-mono text-[10px] cc-text-muted">
                      {m.width}×{m.height} · {m.refresh_rate}Hz
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {/* Single Window: List + Live Thumbnail */}
          {props.targetKind === "window" && (
            <div className="grid grid-cols-12 gap-3">
              <div className="col-span-7 space-y-2">
                <div className="flex items-center gap-1.5">
                  <div className="relative flex-1 min-w-0">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 cc-text-muted" />
                    <input
                      disabled={props.isRecording}
                      value={windowSearch}
                      onChange={(e) => setWindowSearch(e.target.value)}
                      placeholder={`筛选窗口 (${props.windows.length})`}
                      className="cc-input w-full rounded-lg py-1.5 pl-8 pr-2.5 text-xs select-text"
                    />
                  </div>
                  <button
                    disabled={props.isRecording || !props.selectedWindowHwnd}
                    onClick={() => {
                      if (props.selectedWindowHwnd) {
                        void invoke("focus_window", { hwnd: props.selectedWindowHwnd }).then(() =>
                          setTimeout(() => props.onRefreshWindowThumb(props.selectedWindowHwnd), 220)
                        );
                      }
                    }}
                    className="cc-btn inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs cursor-pointer"
                    title="置顶预览该窗口"
                  >
                    <BringToFront className="w-3.5 h-3.5" />
                    置顶
                  </button>
                </div>

                <div className="max-h-40 overflow-y-auto rounded-xl border cc-border divide-y cc-border">
                  {filteredWindows.map((w) => {
                    const active = w.hwnd === props.selectedWindowHwnd;
                    return (
                      <button
                        key={w.hwnd}
                        type="button"
                        disabled={props.isRecording}
                        onClick={() => props.setSelectedWindowHwnd(w.hwnd)}
                        className={`flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors cursor-pointer ${
                          active ? "cc-btn-active font-medium" : "hover:bg-[var(--bg-elevated)]"
                        }`}
                      >
                        <div className="min-w-0 flex-1 truncate">
                          <span className="mr-1.5 text-[11px] cc-text-muted">{w.process_name}</span>
                          <span>{w.title}</span>
                        </div>
                        <span className="shrink-0 font-mono text-[10px] cc-text-muted">
                          {w.bounds.width}×{w.bounds.height}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="col-span-5 flex flex-col items-center justify-center overflow-hidden rounded-xl border cc-border bg-black/75 p-2 min-h-[168px]">
                {props.thumbLoading ? (
                  <Loader2 className="w-4 h-4 animate-spin text-zinc-500" />
                ) : props.windowThumb ? (
                  <img
                    src={props.windowThumb}
                    alt=""
                    className="max-h-40 max-w-full rounded object-contain"
                  />
                ) : (
                  <div className="flex flex-col items-center gap-1.5 text-zinc-500">
                    <AppWindow className="w-5 h-5 opacity-60" />
                    <span className="text-[11px]">最小化窗口</span>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Custom Region */}
          {props.targetKind === "region" && (
            <div className="flex items-center gap-2.5">
              <UiSelect
                disabled={props.isRecording}
                value={props.selectedMonitor}
                options={monOptions}
                onChange={(idx) => {
                  props.setSelectedMonitor(idx);
                  props.setSelectedRegion(null);
                  props.setRegionFrameVisible(false);
                  void invoke("hide_region_frame").catch(() => {});
                }}
              />
              {props.selectedRegion && (
                <>
                  <span className="cc-elevated rounded-lg px-2.5 py-1.5 font-mono text-xs cc-text-primary shrink-0">
                    {props.selectedRegion.width} × {props.selectedRegion.height}
                  </span>
                  <button
                    disabled={props.isRecording}
                    onClick={() => {
                      if (props.regionFrameVisible) {
                        props.setRegionFrameVisible(false);
                        void invoke("hide_region_frame");
                      } else if (props.selectedRegion) {
                        props.setRegionFrameVisible(true);
                        void invoke("show_region_frame", {
                          monitorIndex: props.selectedMonitor,
                          cropRect: props.selectedRegion,
                        });
                      }
                    }}
                    className="cc-btn rounded-lg p-2 cursor-pointer"
                    title={props.regionFrameVisible ? "隐藏选框" : "显示选框"}
                  >
                    {props.regionFrameVisible ? (
                      <Eye className="w-3.5 h-3.5" />
                    ) : (
                      <EyeOff className="w-3.5 h-3.5 cc-text-muted" />
                    )}
                  </button>
                </>
              )}
              <button
                disabled={props.isRecording}
                onClick={props.onOpenRegionSelector}
                className="cc-cta inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium cursor-pointer"
              >
                <Crop className="w-3.5 h-3.5" />
                {props.selectedRegion ? "重新框选" : "框选区域"}
              </button>
            </div>
          )}
        </section>

        {/* 2. UNIFIED 3-TRACK HARDWARE INPUT STRIP */}
        <section className="cc-card grid grid-cols-3 divide-x cc-border rounded-2xl overflow-visible">
          {/* Camera Slot */}
          <div
            className={`relative flex flex-col gap-2.5 p-3.5 transition-opacity ${
              props.captureCamera ? "opacity-100" : "opacity-50"
            }`}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-medium cc-text-primary">
                {props.captureCamera ? (
                  <div className="h-6 w-6 shrink-0 overflow-hidden rounded-full border border-white/20 bg-black">
                    <video
                      ref={props.camPreviewRef}
                      autoPlay
                      muted
                      playsInline
                      className="h-full w-full object-cover scale-x-[-1]"
                    />
                  </div>
                ) : (
                  <CameraOff className="w-4 h-4 cc-text-muted" />
                )}
                <span>摄像头</span>
              </div>
              <UiSwitch
                size="sm"
                disabled={props.isRecording}
                checked={props.captureCamera}
                onChange={props.setCaptureCamera}
              />
            </div>

            <UiSelect
              compact
              disabled={props.isRecording || !props.captureCamera}
              value={props.selectedCameraId}
              options={camOptions}
              onChange={props.setSelectedCameraId}
              placeholder="默认摄像头"
            />
            {props.cameraError && (
              <div className="text-[10px] text-amber-400 truncate" title={props.cameraError}>
                {props.cameraError}
              </div>
            )}
          </div>

          {/* Microphone Slot */}
          <div
            className={`relative flex flex-col gap-2.5 p-3.5 transition-opacity ${
              props.captureMic ? "opacity-100" : "opacity-50"
            }`}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-medium cc-text-primary">
                {props.captureMic ? (
                  <Mic className="w-4 h-4" style={{ color: "var(--ok-green)" }} />
                ) : (
                  <MicOff className="w-4 h-4 cc-text-muted" />
                )}
                <span>麦克风</span>
              </div>
              <UiSwitch
                size="sm"
                disabled={props.isRecording}
                checked={props.captureMic}
                onChange={props.setCaptureMic}
              />
            </div>

            <UiSelect
              compact
              disabled={props.isRecording || !props.captureMic}
              value={props.selectedMicId}
              options={micOptions}
              onChange={props.setSelectedMicId}
              placeholder="默认麦克风"
            />

            {/* Razor-thin live level bar (zero React re-renders via direct transform) */}
            <LiveAudioBar channel="mic" active={props.captureMic} color="var(--ok-green)" />
          </div>

          {/* System Audio Slot */}
          <div
            className={`relative flex flex-col gap-2.5 p-3.5 transition-opacity ${
              props.captureSystemAudio ? "opacity-100" : "opacity-50"
            }`}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-medium cc-text-primary">
                {props.captureSystemAudio ? (
                  <Volume2 className="w-4 h-4 text-sky-400" />
                ) : (
                  <VolumeX className="w-4 h-4 cc-text-muted" />
                )}
                <span>系统音频</span>
              </div>
              <UiSwitch
                size="sm"
                disabled={props.isRecording}
                checked={props.captureSystemAudio}
                onChange={props.setCaptureSystemAudio}
              />
            </div>

            <UiSelect
              compact
              disabled={props.isRecording || !props.captureSystemAudio}
              value={props.selectedSysId}
              options={sysOptions}
              onChange={props.setSelectedSysId}
              placeholder="默认扬声器"
            />

            <LiveAudioBar channel="system" active={props.captureSystemAudio} color="#38bdf8" />
          </div>
        </section>

        {/* 3. HERO RECORD DOCK + CONTEXTUAL PREFERENCES POPOVER */}
        <section className="flex flex-col items-center gap-3 pt-2">
          <div className="flex items-center justify-center gap-2.5 w-full">
            {/* Left Flank: Auto-Prompter Toggle */}
            <button
              type="button"
              disabled={props.isRecording}
              onClick={() => props.setAutoShowPrompter(!props.autoShowPrompter)}
              className={`inline-flex h-11 items-center gap-1.5 rounded-xl px-3.5 text-xs font-medium transition-all cursor-pointer disabled:opacity-45 ${
                props.autoShowPrompter ? "cc-btn-active" : "cc-btn"
              }`}
              title="开录时自动打开隐身提词器"
            >
              <ScrollText className="w-4 h-4" />
              提词
            </button>

            {/* Center Hero CTA */}
            {props.isStopping ? (
              <button
                disabled
                className="cc-cta inline-flex h-11 min-w-[240px] items-center justify-center gap-2 rounded-xl px-7 text-sm font-semibold opacity-80"
              >
                <Loader2 className="w-4 h-4 animate-spin" />
                正在保存...
              </button>
            ) : !props.isRecording ? (
              <button
                disabled={Boolean(props.busyAction)}
                onClick={props.onStartRecording}
                className="inline-flex h-11 min-w-[240px] items-center justify-center gap-2.5 rounded-xl bg-[#e5484d] hover:bg-[#f2555a] active:scale-[0.985] px-7 text-sm font-semibold text-white shadow-lg shadow-red-950/30 disabled:opacity-50 transition-all cursor-pointer"
              >
                {props.busyAction ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    {props.busyAction}
                  </>
                ) : (
                  <>
                    <span className="h-2.5 w-2.5 rounded-full bg-white" />
                    <span>开始录制</span>
                    <span className="cc-kbd ml-1">{props.activeHotkeys.toggle_recording}</span>
                  </>
                )}
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <button
                  disabled={Boolean(props.busyAction)}
                  onClick={props.onTogglePause}
                  className={`inline-flex h-11 items-center gap-1.5 rounded-xl px-4 text-xs font-semibold cursor-pointer ${
                    props.isRecPaused
                      ? "bg-[#30a46c] text-white"
                      : "cc-btn text-amber-400"
                  }`}
                >
                  {props.isRecPaused ? (
                    <>
                      <Play className="w-3.5 h-3.5 fill-current" />
                      继续
                    </>
                  ) : (
                    <>
                      <Pause className="w-3.5 h-3.5" />
                      暂停
                    </>
                  )}
                </button>
                <button
                  disabled={Boolean(props.busyAction)}
                  onClick={props.onStopRecording}
                  className="inline-flex h-11 min-w-[180px] items-center justify-center gap-2 rounded-xl bg-[#e5484d] hover:bg-[#f2555a] px-6 text-sm font-semibold text-white cursor-pointer"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                  <span className="font-mono tabular-nums">{formatDuration(props.elapsedMs)}</span>
                </button>
              </div>
            )}

            {/* Right Flank: Preferences Floating Popover */}
            <div ref={prefsRef} className="relative">
              <button
                type="button"
                onClick={() => setShowPrefs((v) => !v)}
                className={`inline-flex h-11 w-11 items-center justify-center rounded-xl transition-colors cursor-pointer ${
                  showPrefs ? "cc-btn-active" : "cc-btn"
                }`}
                title="录制偏好"
              >
                <SlidersHorizontal className="w-4 h-4" />
              </button>

              {showPrefs && (
                <div className="cc-popover absolute right-0 bottom-full mb-2.5 z-50 w-72 rounded-2xl p-4 space-y-3.5 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="cc-text-secondary">倒计时</span>
                    <UiSegmented
                      size="sm"
                      disabled={props.isRecording}
                      value={props.countdownSec}
                      onChange={props.setCountdownSec}
                      options={[
                        { value: 3, label: "3 秒" },
                        { value: 0, label: "立即" },
                      ]}
                    />
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="cc-text-secondary">原片码率</span>
                    <UiSegmented
                      size="sm"
                      disabled={props.isRecording}
                      value={props.recordBitrate}
                      onChange={props.setRecordBitrate}
                      options={[
                        { value: 3_500_000, label: "省空间" },
                        { value: 4_500_000, label: "标准" },
                        { value: 8_000_000, label: "高码" },
                      ]}
                    />
                  </div>

                  <div className="space-y-2.5 border-t cc-border pt-3">
                    <div className="flex items-center justify-between">
                      <span className="cc-text-secondary">开录隐身托盘</span>
                      <UiSwitch
                        size="sm"
                        disabled={props.isRecording}
                        checked={props.minimizeOnRecord}
                        onChange={props.setMinimizeOnRecord}
                      />
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="cc-text-secondary">隐身悬浮控制条</span>
                      <UiSwitch
                        size="sm"
                        disabled={props.isRecording}
                        checked={props.showLiveHud}
                        onChange={props.setShowLiveHud}
                      />
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="cc-text-secondary">隐藏系统光标</span>
                      <UiSwitch
                        size="sm"
                        disabled={props.isRecording}
                        checked={props.hideCursor}
                        onChange={props.setHideCursor}
                      />
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="cc-text-secondary">隐藏采集黄框</span>
                      <UiSwitch
                        size="sm"
                        disabled={props.isRecording}
                        checked={props.hideBorder}
                        onChange={props.setHideBorder}
                      />
                    </div>
                  </div>

                  <div className="space-y-2.5 border-t cc-border pt-3">
                    <UiSlider
                      label="提词器透明度"
                      min={0.35}
                      max={1}
                      step={0.05}
                      value={props.prompterOpacity}
                      formatValue={(v) => `${Math.round(v * 100)}%`}
                      onChange={(val) => {
                        props.setPrompterOpacity(val);
                        void invoke("set_prompter_opacity", { opacity: val });
                      }}
                    />
                    <div className="flex items-center justify-between">
                      <span className="cc-text-secondary">开录自动滚动提词</span>
                      <UiSwitch
                        size="sm"
                        checked={props.autoScrollPrompter}
                        onChange={props.setAutoScrollPrompter}
                      />
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="cc-text-secondary">停录关闭提词器</span>
                      <UiSwitch
                        size="sm"
                        checked={props.autoClosePrompterOnStop}
                        onChange={props.setAutoClosePrompterOnStop}
                      />
                    </div>
                    <button
                      onClick={() =>
                        void invoke("set_prompter_click_through", {
                          enabled: !props.clickThrough,
                        }).catch(() => {})
                      }
                      className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-[11px] cursor-pointer ${
                        props.clickThrough ? "cc-btn-active" : "cc-btn"
                      }`}
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <MousePointerClick className="w-3.5 h-3.5" />
                        提词鼠标穿透
                      </span>
                      <span>{props.clickThrough ? "开" : "关"}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          <button
            disabled={Boolean(props.busyAction)}
            onClick={props.onImportExternalVideo}
            className="cc-btn-ghost inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs cursor-pointer"
          >
            <FileVideo className="w-3.5 h-3.5" />
            导入外部视频
          </button>
        </section>
      </div>
    </div>
  );
}
