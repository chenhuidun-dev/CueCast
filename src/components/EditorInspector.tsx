import { memo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  AlertCircle,
  Camera,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  Loader2,
  MousePointerClick,
  Palette,
  RotateCcw,
  Subtitles,
  Volume2,
  Wand2,
} from "lucide-react";
import {
  AspectIcon,
  CornerPicker,
  UiSegmented,
  UiSlider,
  UiSwitch,
} from "./ui/UiControls";
import {
  STUDIO_BACKGROUNDS,
  type EditorStyleConfig,
  type PipShape,
} from "../core/compositor";
import type {
  SubtitleBurnConfig,
  SubtitleCue,
  SubtitleSizePreset,
  SubtitleStylePreset,
} from "../core/subtitles";
import type {
  AspectRatioPreset,
  AsrDownloadProgress,
  AsrModelStatus,
  ProjectManifest,
} from "../types";

export type InspectorSection = "canvas" | "cursor" | "camera" | "audio" | "subtitles";

export type EditorInspectorProps = {
  section: InspectorSection;
  setSection: (s: InspectorSection) => void;
  project: ProjectManifest;
  style: EditorStyleConfig;
  setStyle: (updater: (prev: EditorStyleConfig) => EditorStyleConfig) => void;
  keystrokeCount: number;
  clickCount: number;
  hasSeparateAudio: boolean;
  hasAnalyzedAudio: boolean;
  embeddedAudioBusy: boolean;
  silenceCutsCount: number;
  savedSilenceSec: number;
  silenceCutEnabled: boolean;
  setSilenceCutEnabled: (v: boolean) => void;
  silenceThresholdDb: number;
  setSilenceThresholdDb: (v: number) => void;
  minSilenceMs: number;
  setMinSilenceMs: (v: number) => void;
  onExtractEmbeddedAudio: () => void;
  onPickWallpaper: () => void;
  zoomCount: number;
  onRegenerateZoom: () => void;
  onClearAllZoom: () => void;

  // Subtitles & SenseVoice
  asrStatus: AsrModelStatus | null;
  svDownloading: boolean;
  svProgress: AsrDownloadProgress | null;
  onDownloadSenseVoice: () => void;
  srtBusy: boolean;
  srtStage: string;
  srtError: string | null;
  srtResult: { srtPath: string; txtPath: string; info: string } | null;
  onExportAsrSrt: () => void;
  onExportScriptSrt: () => void;
  onImportExternalSrt: () => void;
  subtitleCues: SubtitleCue[];
  setSubtitleCues: (updater: (prev: SubtitleCue[]) => SubtitleCue[]) => void;
  subtitleConfig: SubtitleBurnConfig;
  setSubtitleConfig: (updater: (prev: SubtitleBurnConfig) => SubtitleBurnConfig) => void;
  onSeekToSec: (sec: number) => void;
};

function fmtTime(sec: number): string {
  const safe = Math.max(0, sec);
  const m = Math.floor(safe / 60)
    .toString()
    .padStart(2, "0");
  const s = Math.floor(safe % 60)
    .toString()
    .padStart(2, "0");
  return `${m}:${s}`;
}

export const EditorInspector = memo(function EditorInspector(props: EditorInspectorProps) {
  const [showSilenceTuning, setShowSilenceTuning] = useState(false);

  const tabs: { id: InspectorSection; label: string; icon: typeof Palette; badge?: string }[] = [
    { id: "canvas", label: "画面", icon: Palette },
    { id: "cursor", label: "光标", icon: MousePointerClick },
    { id: "camera", label: "镜头", icon: Camera },
    { id: "audio", label: "音频", icon: Volume2 },
    {
      id: "subtitles",
      label: "字幕",
      icon: Subtitles,
      badge: props.subtitleCues.length > 0 ? String(props.subtitleCues.length) : undefined,
    },
  ];

  return (
    <aside className="cc-panel flex h-full border-l overflow-hidden">
      {/* Narrow 52px Precision Icon Rail (Linear / Screen Studio style) */}
      <nav className="flex w-[52px] shrink-0 flex-col items-center gap-1 border-r cc-border py-2.5 px-1">
        {tabs.map((t) => {
          const Icon = t.icon;
          const active = props.section === t.id;
          return (
            <button
              key={t.id}
              onClick={() => props.setSection(t.id)}
              title={t.label}
              className={`relative flex w-full flex-col items-center justify-center gap-1 rounded-lg py-2 text-[10px] font-medium transition-colors cursor-pointer ${
                active
                  ? "cc-elevated cc-text-primary"
                  : "cc-text-muted hover:cc-text-primary hover:bg-white/[0.03]"
              }`}
            >
              {active && (
                <span
                  className="absolute left-0 top-2 bottom-2 w-[2px] rounded-full"
                  style={{ backgroundColor: "var(--accent)" }}
                />
              )}
              <Icon className="w-4 h-4" />
              <span>{t.label}</span>
              {t.badge && (
                <span
                  className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: "var(--accent)" }}
                />
              )}
            </button>
          );
        })}
      </nav>

      {/* Focused Single-Domain Inspector Body */}
      <div className="flex-1 overflow-y-auto p-4 space-y-5 text-xs min-w-0">
        {/* 1. CANVAS & WALLPAPER */}
        {props.section === "canvas" && (
          <>
            <div className="space-y-2">
              <div className="text-[11px] font-medium cc-text-muted">画幅</div>
              <UiSegmented
                fullWidth
                value={props.style.aspectRatio}
                onChange={(ar: AspectRatioPreset) =>
                  props.setStyle((s) => ({ ...s, aspectRatio: ar }))
                }
                options={[
                  {
                    value: "16:9",
                    label: (
                      <>
                        <AspectIcon ratio="16:9" />
                        16:9
                      </>
                    ),
                  },
                  {
                    value: "9:16",
                    label: (
                      <>
                        <AspectIcon ratio="9:16" />
                        9:16
                      </>
                    ),
                  },
                  {
                    value: "1:1",
                    label: (
                      <>
                        <AspectIcon ratio="1:1" />
                        1:1
                      </>
                    ),
                  },
                ]}
              />
            </div>

            <div className="space-y-2.5 border-t cc-border pt-4">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium cc-text-muted">背景</span>
                <div className="flex items-center gap-1">
                  <button
                    onClick={props.onPickWallpaper}
                    className="cc-btn-ghost inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] cursor-pointer"
                    title="导入自定义背景图"
                  >
                    <ImageIcon className="w-3 h-3" />
                    图片
                  </button>
                  {props.style.bgImagePath && (
                    <button
                      onClick={() => props.setStyle((s) => ({ ...s, bgImagePath: null }))}
                      className="cc-btn-ghost rounded-md p-1 cursor-pointer"
                      title="清除自定义背景"
                    >
                      <RotateCcw className="w-3 h-3" />
                    </button>
                  )}
                </div>
              </div>

              {/* Clean Borderless Gradient Swatches (hover tooltip shows name) */}
              <div className="grid grid-cols-4 gap-2">
                {STUDIO_BACKGROUNDS.map((bg) => {
                  const active = !props.style.bgImagePath && props.style.backgroundId === bg.id;
                  return (
                    <button
                      key={bg.id}
                      onClick={() =>
                        props.setStyle((s) => ({ ...s, backgroundId: bg.id, bgImagePath: null }))
                      }
                      title={bg.name}
                      className={`h-9 w-full rounded-lg transition-transform hover:scale-[1.03] cursor-pointer ${
                        active ? "ring-2 ring-offset-2 ring-offset-[var(--bg-panel)]" : ""
                      }`}
                      style={{
                        background: `linear-gradient(135deg, ${bg.stops[0]}, ${bg.stops[1]}, ${bg.stops[2]})`,
                        border: "1px solid rgba(255,255,255,0.12)",
                        boxShadow: active ? "0 0 0 2px var(--accent)" : undefined,
                      }}
                    />
                  );
                })}
              </div>
            </div>

            <div className="space-y-3.5 border-t cc-border pt-4">
              <UiSlider
                label="边距"
                min={0}
                max={0.14}
                step={0.01}
                value={props.style.paddingPct}
                formatValue={(v) => `${Math.round(v * 100)}%`}
                onChange={(v) => props.setStyle((s) => ({ ...s, paddingPct: v }))}
              />
              <UiSlider
                label="圆角"
                min={0}
                max={36}
                step={2}
                value={props.style.borderRadius}
                formatValue={(v) => `${v}px`}
                onChange={(v) => props.setStyle((s) => ({ ...s, borderRadius: v }))}
              />
              <UiSlider
                label="投影"
                min={0}
                max={1}
                step={0.05}
                value={props.style.shadowIntensity}
                formatValue={(v) => `${Math.round(v * 100)}%`}
                onChange={(v) => props.setStyle((s) => ({ ...s, shadowIntensity: v }))}
              />
            </div>
          </>
        )}

        {/* 2. CURSOR & AUTO-ZOOM */}
        {props.section === "cursor" && (
          <>
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="cc-text-primary">矢量光标</span>
                <UiSwitch
                  checked={props.style.showCursor}
                  onChange={(v) => props.setStyle((s) => ({ ...s, showCursor: v }))}
                />
              </div>
              <div className="flex items-center justify-between">
                <span className="cc-text-primary">点击波纹</span>
                <UiSwitch
                  checked={props.style.showClickRipple}
                  onChange={(v) => props.setStyle((s) => ({ ...s, showClickRipple: v }))}
                />
              </div>
              <div className="flex items-center justify-between">
                <span className="cc-text-primary">
                  快捷键气泡
                  {props.keystrokeCount > 0 && (
                    <span className="ml-1.5 font-mono text-[10px] cc-text-muted">
                      {props.keystrokeCount}
                    </span>
                  )}
                </span>
                <UiSwitch
                  checked={props.style.showKeystrokes}
                  onChange={(v) => props.setStyle((s) => ({ ...s, showKeystrokes: v }))}
                />
              </div>
              <div className="pt-1">
                <UiSlider
                  label="光标尺寸"
                  min={0.7}
                  max={1.8}
                  step={0.05}
                  value={props.style.cursorScale}
                  formatValue={(v) => `${v.toFixed(2)}×`}
                  onChange={(v) => props.setStyle((s) => ({ ...s, cursorScale: v }))}
                />
              </div>
            </div>

            <div className="space-y-2.5 border-t cc-border pt-4">
              <div className="flex items-center justify-between text-[11px] cc-text-muted">
                <span>自动缩放</span>
                <span className="font-mono">
                  {props.zoomCount} 段 · {props.clickCount} 点击
                </span>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  onClick={props.onRegenerateZoom}
                  className="cc-btn inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium cursor-pointer"
                >
                  <Wand2 className="w-3.5 h-3.5" style={{ color: "var(--accent)" }} />
                  智能缩放
                </button>
                <button
                  disabled={props.zoomCount === 0}
                  onClick={props.onClearAllZoom}
                  className="cc-btn rounded-lg py-1.5 text-[#e5484d] disabled:opacity-35 cursor-pointer"
                >
                  全部取消
                </button>
              </div>
            </div>
          </>
        )}

        {/* 3. CAMERA PIP */}
        {props.section === "camera" && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <span className="font-medium cc-text-primary">摄像头画中画</span>
              <UiSwitch
                disabled={!props.project.camera_path}
                checked={Boolean(props.project.camera_path && props.style.pipEnabled)}
                onChange={(v) => props.setStyle((s) => ({ ...s, pipEnabled: v }))}
              />
            </div>

            {props.project.camera_path && props.style.pipEnabled && (
              <>
                <div className="space-y-2 border-t cc-border pt-4">
                  <div className="text-[11px] font-medium cc-text-muted">形状</div>
                  <UiSegmented
                    fullWidth
                    size="sm"
                    value={props.style.pipShape}
                    onChange={(shape: PipShape) =>
                      props.setStyle((s) => ({ ...s, pipShape: shape }))
                    }
                    options={[
                      { value: "circle", label: "圆形" },
                      { value: "rounded", label: "圆角" },
                      { value: "rectangle", label: "宽屏" },
                    ]}
                  />
                </div>

                {/* Self-Explaining Visual 2x2 Monitor Corner Picker */}
                <div className="space-y-2">
                  <div className="text-[11px] font-medium cc-text-muted">位置</div>
                  <CornerPicker
                    value={props.style.pipCorner}
                    onChange={(corner) => props.setStyle((s) => ({ ...s, pipCorner: corner }))}
                  />
                </div>

                <UiSlider
                  label="尺寸"
                  min={0.14}
                  max={0.32}
                  step={0.01}
                  value={props.style.pipSizeRatio}
                  formatValue={(v) => `${Math.round(v * 100)}%`}
                  onChange={(v) => props.setStyle((s) => ({ ...s, pipSizeRatio: v }))}
                />

                <div className="space-y-3 border-t cc-border pt-4">
                  <div className="flex items-center justify-between">
                    <span className="cc-text-primary">水平镜像</span>
                    <UiSwitch
                      checked={props.style.pipMirror}
                      onChange={(v) => props.setStyle((s) => ({ ...s, pipMirror: v }))}
                    />
                  </div>
                  <div className="flex items-center justify-between" title="缩放特写时略微缩小画中画以避让画面">
                    <span className="cc-text-primary">缩放时缩小避让</span>
                    <UiSwitch
                      checked={props.style.pipAutoDodge}
                      onChange={(v) => props.setStyle((s) => ({ ...s, pipAutoDodge: v }))}
                    />
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {/* 4. AUDIO & SILENCE CUT */}
        {props.section === "audio" && (
          <>
            {props.hasSeparateAudio ? (
              <>
                <div className="space-y-3.5">
                  <UiSlider
                    label="麦克风"
                    disabled={!props.project.mic_path}
                    min={0}
                    max={1.8}
                    step={0.05}
                    value={props.style.micGain}
                    formatValue={(v) => `${Math.round(v * 100)}%`}
                    onChange={(v) => props.setStyle((s) => ({ ...s, micGain: v }))}
                  />
                  <UiSlider
                    label="系统音频"
                    disabled={!props.project.system_audio_path}
                    min={0}
                    max={1.8}
                    step={0.05}
                    value={props.style.systemGain}
                    formatValue={(v) => `${Math.round(v * 100)}%`}
                    onChange={(v) => props.setStyle((s) => ({ ...s, systemGain: v }))}
                  />
                </div>

                <div className="space-y-3 border-t cc-border pt-4">
                  <div className="flex items-center justify-between">
                    <span className="cc-text-primary">人声闪避 BGM</span>
                    <UiSwitch
                      disabled={!props.project.mic_path || !props.project.system_audio_path}
                      checked={props.style.autoDucking}
                      onChange={(v) => props.setStyle((s) => ({ ...s, autoDucking: v }))}
                    />
                  </div>
                  {props.style.autoDucking &&
                    props.project.mic_path &&
                    props.project.system_audio_path && (
                      <UiSlider
                        label="压低幅度"
                        min={-20}
                        max={-6}
                        step={1}
                        value={props.style.duckingDb}
                        formatValue={(v) => `${v} dB`}
                        onChange={(v) => props.setStyle((s) => ({ ...s, duckingDb: v }))}
                      />
                    )}
                  <div className="flex items-center justify-between">
                    <span className="cc-text-primary">人声响度均衡</span>
                    <UiSwitch
                      disabled={!props.project.mic_path}
                      checked={props.style.loudnessNormalize}
                      onChange={(v) => props.setStyle((s) => ({ ...s, loudnessNormalize: v }))}
                    />
                  </div>
                </div>
              </>
            ) : (
              <div className="text-[11px] cc-text-muted">内置音轨将随原视频保留</div>
            )}

            <div className="space-y-3 border-t cc-border pt-4">
              <div className="flex items-center justify-between">
                <span className="cc-text-primary">
                  跳过静音气口
                  {props.hasAnalyzedAudio && props.silenceCutsCount > 0 && (
                    <span className="ml-1.5 font-mono text-[10px] cc-text-muted">
                      -{props.savedSilenceSec.toFixed(1)}s
                    </span>
                  )}
                </span>
                {props.hasAnalyzedAudio ? (
                  <UiSwitch
                    disabled={props.silenceCutsCount === 0}
                    checked={props.silenceCutEnabled}
                    onChange={props.setSilenceCutEnabled}
                  />
                ) : (
                  <button
                    disabled={props.embeddedAudioBusy}
                    onClick={props.onExtractEmbeddedAudio}
                    className="cc-btn inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] cursor-pointer"
                  >
                    {props.embeddedAudioBusy && <Loader2 className="w-3 h-3 animate-spin" />}
                    分析音轨
                  </button>
                )}
              </div>

              {props.hasAnalyzedAudio && (
                <>
                  <button
                    type="button"
                    onClick={() => setShowSilenceTuning((v) => !v)}
                    className="flex w-full items-center justify-between text-[11px] cc-text-muted hover:cc-text-primary cursor-pointer"
                  >
                    <span>灵敏度</span>
                    {showSilenceTuning ? (
                      <ChevronUp className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" />
                    )}
                  </button>

                  {showSilenceTuning && (
                    <div className="space-y-3">
                      <UiSlider
                        label="阈值"
                        min={-50}
                        max={-20}
                        step={1}
                        value={props.silenceThresholdDb}
                        formatValue={(v) => `${v} dB`}
                        onChange={props.setSilenceThresholdDb}
                      />
                      <UiSlider
                        label="最短停顿"
                        min={350}
                        max={1500}
                        step={50}
                        value={props.minSilenceMs}
                        formatValue={(v) => `${v} ms`}
                        onChange={props.setMinSilenceMs}
                      />
                    </div>
                  )}
                </>
              )}
            </div>
          </>
        )}

        {/* 5. SUBTITLES */}
        {props.section === "subtitles" && (
          <>
            <div className="space-y-2.5">
              <div className="flex items-center justify-between text-[11px] cc-text-muted">
                <span>离线识别</span>
                <span className={props.asrStatus?.sensevoice_ready ? "text-[#30a46c]" : ""}>
                  {props.asrStatus?.sensevoice_ready ? "SenseVoice" : "Zipformer"}
                </span>
              </div>

              {!props.asrStatus?.sensevoice_ready && (
                <button
                  disabled={props.svDownloading}
                  onClick={props.onDownloadSenseVoice}
                  className="cc-btn inline-flex w-full items-center justify-center gap-1.5 rounded-lg py-1.5 text-[11px] cursor-pointer"
                >
                  {props.svDownloading ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Download className="w-3.5 h-3.5" />
                  )}
                  {props.svDownloading
                    ? `下载模型 ${props.svProgress?.percent ?? 0}%`
                    : "下载 SenseVoice 高精度模型"}
                </button>
              )}

              <button
                disabled={props.srtBusy || props.embeddedAudioBusy}
                onClick={props.onExportAsrSrt}
                className="cc-cta inline-flex w-full items-center justify-center gap-1.5 rounded-lg py-2 font-semibold disabled:opacity-50 cursor-pointer"
              >
                {props.srtBusy ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <FileText className="w-3.5 h-3.5" />
                )}
                {props.srtBusy ? props.srtStage || "识别中..." : "识别语音生成字幕"}
              </button>

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  onClick={props.onExportScriptSrt}
                  className="cc-btn rounded-lg py-1.5 text-[11px] cursor-pointer"
                >
                  按提词稿
                </button>
                <button
                  onClick={props.onImportExternalSrt}
                  className="cc-btn rounded-lg py-1.5 text-[11px] cursor-pointer"
                >
                  导入 SRT
                </button>
              </div>

              {props.srtError && (
                <div className="flex items-start gap-1.5 rounded-lg border border-red-500/35 bg-red-500/10 p-2 text-[11px] text-red-400">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span className="break-words">{props.srtError}</span>
                </div>
              )}

              {props.srtResult && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-[#30a46c]/30 bg-[#30a46c]/10 px-2.5 py-1.5 text-[11px] text-[#30a46c]">
                  <span className="truncate">SRT / TXT 已保存</span>
                  <button
                    onClick={() => void invoke("open_file", { path: props.srtResult!.txtPath })}
                    className="inline-flex shrink-0 items-center gap-1 hover:underline cursor-pointer"
                  >
                    <ExternalLink className="w-3 h-3" />
                    TXT
                  </button>
                </div>
              )}
            </div>

            <div className="space-y-3 border-t cc-border pt-4">
              <div className="flex items-center justify-between">
                <span className="cc-text-primary">
                  烧录硬字幕
                  {props.subtitleCues.length > 0 && (
                    <span className="ml-1.5 font-mono text-[10px] cc-text-muted">
                      {props.subtitleCues.length}
                    </span>
                  )}
                </span>
                <UiSwitch
                  disabled={props.subtitleCues.length === 0}
                  checked={props.subtitleConfig.enabled && props.subtitleCues.length > 0}
                  onChange={(v) => props.setSubtitleConfig((c) => ({ ...c, enabled: v }))}
                />
              </div>

              {props.subtitleCues.length > 0 && (
                <>
                  <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                    {(
                      [
                        ["highlight", "黄字描边"],
                        ["classic", "磨砂黑底"],
                        ["cinema", "极简白字"],
                        ["neon", "霓虹胶囊"],
                      ] as [SubtitleStylePreset, string][]
                    ).map(([p, lbl]) => (
                      <button
                        key={p}
                        onClick={() =>
                          props.setSubtitleConfig((c) => ({ ...c, preset: p, enabled: true }))
                        }
                        className={`rounded-lg py-1.5 font-medium cursor-pointer ${
                          props.subtitleConfig.preset === p ? "cc-btn-active" : "cc-btn"
                        }`}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="cc-text-secondary">字号</span>
                    <UiSegmented
                      size="sm"
                      value={props.subtitleConfig.size}
                      onChange={(sz: SubtitleSizePreset) =>
                        props.setSubtitleConfig((c) => ({ ...c, size: sz }))
                      }
                      options={[
                        { value: "small", label: "小" },
                        { value: "medium", label: "中" },
                        { value: "large", label: "大" },
                      ]}
                    />
                  </div>

                  <UiSlider
                    label="距底高度"
                    min={0.04}
                    max={0.24}
                    step={0.01}
                    value={props.subtitleConfig.bottomMarginPct}
                    formatValue={(v) => `${Math.round(v * 100)}%`}
                    onChange={(v) =>
                      props.setSubtitleConfig((c) => ({ ...c, bottomMarginPct: v }))
                    }
                  />

                  <div className="space-y-1.5 pt-1">
                    <div className="flex items-center justify-between text-[11px] cc-text-muted">
                      <span>字幕列表</span>
                      <button
                        onClick={() => {
                          props.setSubtitleCues(() => []);
                          props.setSubtitleConfig((c) => ({ ...c, enabled: false }));
                        }}
                        className="hover:cc-text-primary cursor-pointer"
                      >
                        清空
                      </button>
                    </div>
                    <div className="max-h-48 overflow-y-auto space-y-1.5 pr-1">
                      {props.subtitleCues.slice(0, 80).map((cue) => (
                        <div key={cue.id} className="flex items-center gap-1.5">
                          <button
                            onClick={() => props.onSeekToSec(cue.startMs / 1000)}
                            className="shrink-0 font-mono text-[10px] hover:underline cursor-pointer"
                            style={{ color: "var(--accent-text)" }}
                          >
                            {fmtTime(cue.startMs / 1000)}
                          </button>
                          <input
                            value={cue.text}
                            onChange={(e) => {
                              const nextText = e.target.value;
                              props.setSubtitleCues((prev) =>
                                prev.map((c) => (c.id === cue.id ? { ...c, text: nextText } : c))
                              );
                            }}
                            className="cc-input min-w-0 flex-1 rounded-md px-2 py-1 text-[11px] select-text"
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </aside>
  );
});
