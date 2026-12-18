import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  CheckCircle2,
  Cpu,
  Download,
  FolderOpen,
  Keyboard,
  Loader2,
  Settings,
  X,
} from "lucide-react";
import { UiSegmented } from "./ui/UiControls";
import type {
  AsrDownloadProgress,
  AsrModelStatus,
  CloseBehavior,
  HotkeyConfig,
  ResolvedSettingsView,
} from "../types";

type SettingsTab = "storage" | "models" | "hotkeys";

export type SettingsModalProps = {
  open: boolean;
  onClose: () => void;
  settingsView: ResolvedSettingsView | null;
  projectsDirDraft: string;
  setProjectsDirDraft: (v: string) => void;
  modelsDirDraft: string;
  setModelsDirDraft: (v: string) => void;
  pathBusy: boolean;
  hotkeyDraft: HotkeyConfig;
  setHotkeyDraft: (updater: (d: HotkeyConfig) => HotkeyConfig) => void;
  settingsNotice: string | null;
  onApplyStoragePaths: (p: string, m: string) => void;
  onPickProjectsDir: () => void;
  onPickModelsDir: () => void;
  onSaveHotkeys: () => void;
  onRefreshSettings: () => void;
  onChangeCloseBehavior: (behavior: CloseBehavior) => void;
  onChangeAutoSegmentMinutes: (minutes: number) => void;
};

function keyEventToShortcut(e: React.KeyboardEvent): string | null {
  const modOnly = ["Control", "Alt", "Shift", "Meta"].includes(e.key);
  if (modOnly) return null;

  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");

  let keyPart = "";
  if (e.code === "Space") {
    keyPart = "Space";
  } else if (/^Key[A-Z]$/.test(e.code)) {
    keyPart = e.code.slice(3);
  } else if (/^Digit[0-9]$/.test(e.code)) {
    keyPart = e.code.slice(5);
  } else if (/^F([1-9]|1[0-2])$/.test(e.code)) {
    keyPart = e.code;
  } else {
    return null;
  }

  if (parts.length === 0 && !keyPart.startsWith("F")) {
    return null;
  }
  parts.push(keyPart);
  return parts.join("+");
}

export function SettingsModal(props: SettingsModalProps) {
  const [tab, setTab] = useState<SettingsTab>("storage");
  const [capturingField, setCapturingField] = useState<keyof HotkeyConfig | null>(null);
  const [asrStatus, setAsrStatus] = useState<AsrModelStatus | null>(null);
  const [dlZip, setDlZip] = useState<AsrDownloadProgress | null>(null);
  const [dlSv, setDlSv] = useState<AsrDownloadProgress | null>(null);
  const [modelErr, setModelErr] = useState<string | null>(null);
  const [customHoursDraft, setCustomHoursDraft] = useState("");

  useEffect(() => {
    if (!props.open) return;
    void invoke<AsrModelStatus>("get_asr_model_status")
      .then((s) => setAsrStatus(s))
      .catch(() => {});

    const unlisten = listen<AsrDownloadProgress>("asr:download-progress", (ev) => {
      if (ev.payload.model_kind === "sensevoice") {
        setDlSv(ev.payload.percent >= 100 ? null : ev.payload);
      } else {
        setDlZip(ev.payload.percent >= 100 ? null : ev.payload);
      }
      if (ev.payload.percent >= 100) {
        void invoke<AsrModelStatus>("get_asr_model_status").then(setAsrStatus).catch(() => {});
        props.onRefreshSettings();
      }
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [props.open, props.onRefreshSettings]);

  if (!props.open) return null;

  const handleDownloadZipformer = async () => {
    setModelErr(null);
    setDlZip({
      percent: 1,
      downloaded_mb: 0,
      total_mb: 85,
      stage: "连接下载实时提词模型...",
      model_kind: "zipformer",
    });
    try {
      const updated = await invoke<AsrModelStatus>("download_asr_model");
      setAsrStatus(updated);
      props.onRefreshSettings();
    } catch (e) {
      setModelErr(String(e));
    } finally {
      setDlZip(null);
    }
  };

  const handleDownloadSenseVoice = async () => {
    setModelErr(null);
    setDlSv({
      percent: 1,
      downloaded_mb: 0,
      total_mb: 228,
      stage: "连接下载 SenseVoice 高精度带标点字幕模型...",
      model_kind: "sensevoice",
    });
    try {
      const updated = await invoke<AsrModelStatus>("download_sensevoice_model");
      setAsrStatus(updated);
      props.onRefreshSettings();
    } catch (e) {
      setModelErr(String(e));
    } finally {
      setDlSv(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={props.onClose}
    >
      <div
        className="cc-popover w-full max-w-lg rounded-2xl p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between">
          <h2 className="flex items-center gap-2 text-sm font-semibold cc-text-primary">
            <Settings className="w-4 h-4 cc-text-secondary" />
            偏好设置
          </h2>
          <button
            onClick={() => {
              setCapturingField(null);
              props.onClose();
            }}
            className="cc-btn-ghost rounded-lg p-1 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 3 Clean Tabs */}
        <UiSegmented
          fullWidth
          value={tab}
          onChange={setTab}
          options={[
            {
              value: "storage",
              label: (
                <>
                  <FolderOpen className="w-3.5 h-3.5" />
                  常规与存储
                </>
              ),
            },
            {
              value: "models",
              label: (
                <>
                  <Cpu className="w-3.5 h-3.5" />
                  语音模型
                </>
              ),
            },
            {
              value: "hotkeys",
              label: (
                <>
                  <Keyboard className="w-3.5 h-3.5" />
                  快捷键
                </>
              ),
            },
          ]}
        />

        {props.settingsNotice && (
          <div className="rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-3 py-2 text-xs text-indigo-400">
            {props.settingsNotice}
          </div>
        )}

        {/* Tab 1: Storage Paths */}
        {tab === "storage" && (
          <div className="space-y-4 text-xs">
            <div className="space-y-1.5">
              <div className="cc-text-secondary">项目保存目录</div>
              <div className="flex gap-2">
                <input
                  value={props.projectsDirDraft}
                  onChange={(e) => props.setProjectsDirDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      props.onApplyStoragePaths(props.projectsDirDraft, props.modelsDirDraft);
                    }
                  }}
                  placeholder="E:\CueCast\Projects"
                  className="cc-input min-w-0 flex-1 rounded-lg px-3 py-1.5 text-xs select-text"
                />
                <button
                  disabled={props.pathBusy}
                  onClick={props.onPickProjectsDir}
                  className="cc-btn shrink-0 rounded-lg px-3 py-1.5 cursor-pointer"
                >
                  浏览
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="cc-text-secondary">语音模型目录</div>
              <div className="flex gap-2">
                <input
                  value={props.modelsDirDraft}
                  onChange={(e) => props.setModelsDirDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      props.onApplyStoragePaths(props.projectsDirDraft, props.modelsDirDraft);
                    }
                  }}
                  placeholder="E:\CueCast\Models"
                  className="cc-input min-w-0 flex-1 rounded-lg px-3 py-1.5 text-xs select-text"
                />
                <button
                  disabled={props.pathBusy}
                  onClick={props.onPickModelsDir}
                  className="cc-btn shrink-0 rounded-lg px-3 py-1.5 cursor-pointer"
                >
                  浏览
                </button>
              </div>
            </div>

            <button
              disabled={props.pathBusy}
              onClick={() =>
                props.onApplyStoragePaths(props.projectsDirDraft, props.modelsDirDraft)
              }
              className="cc-cta flex w-full items-center justify-center gap-1.5 rounded-xl py-2 font-semibold disabled:opacity-50 cursor-pointer"
            >
              {props.pathBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {props.pathBusy ? "应用中..." : "应用路径"}
            </button>

            <div className="flex items-center justify-between gap-3 border-t cc-border pt-3.5">
              <span className="cc-text-secondary">关闭窗口</span>
              <UiSegmented
                size="sm"
                value={(props.settingsView?.settings.close_behavior ?? "ask") as CloseBehavior}
                onChange={props.onChangeCloseBehavior}
                options={[
                  { value: "ask", label: "询问" },
                  { value: "minimize", label: "托盘" },
                  { value: "exit", label: "退出" },
                ]}
              />
            </div>

            {/* Rolling Auto-Segment */}
            <div className="space-y-2 border-t cc-border pt-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="cc-text-secondary">长录自动分片</span>
                <span className="font-mono text-[11px] cc-text-muted">
                  {(() => {
                    const m = props.settingsView?.settings.auto_segment_minutes ?? 0;
                    if (m <= 0) return "关闭";
                    const hrs = m / 60;
                    return Number.isInteger(hrs) ? `${hrs}H` : `${hrs.toFixed(1)}H`;
                  })()}
                </span>
              </div>
              <UiSegmented
                fullWidth
                size="sm"
                value={props.settingsView?.settings.auto_segment_minutes ?? 0}
                onChange={props.onChangeAutoSegmentMinutes}
                options={[
                  { value: 0, label: "关闭" },
                  { value: 60, label: "1H" },
                  { value: 120, label: "2H" },
                  { value: 180, label: "3H" },
                  { value: 300, label: "5H" },
                ]}
              />
              <div className="flex items-center gap-2">
                <div className="relative flex-1 min-w-0">
                  <input
                    type="text"
                    inputMode="decimal"
                    value={customHoursDraft}
                    onChange={(e) => {
                      const next = e.target.value.replace(/[^0-9.]/g, "");
                      setCustomHoursDraft(next);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        const val = parseFloat(customHoursDraft);
                        if (Number.isFinite(val) && val > 0) {
                          props.onChangeAutoSegmentMinutes(Math.max(1, Math.round(val * 60)));
                          setCustomHoursDraft("");
                        }
                      }
                    }}
                    placeholder="自定义时长（如 4 / 12）"
                    className="cc-input w-full rounded-lg pl-2.5 pr-11 py-1.5 font-mono text-xs select-text"
                  />
                  <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] cc-text-muted">
                    小时
                  </span>
                </div>
                <button
                  onClick={() => {
                    const val = parseFloat(customHoursDraft);
                    if (Number.isFinite(val) && val > 0) {
                      props.onChangeAutoSegmentMinutes(Math.max(1, Math.round(val * 60)));
                      setCustomHoursDraft("");
                    }
                  }}
                  className="cc-btn shrink-0 rounded-lg px-3 py-1.5 text-xs cursor-pointer"
                >
                  应用
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Tab 2: Local Offline ASR Models */}
        {tab === "models" && (
          <div className="space-y-3 text-xs">
            {modelErr && (
              <div className="rounded-xl border border-red-500/40 bg-red-500/10 px-3 py-2 text-red-400">
                {modelErr}
              </div>
            )}

            {/* SenseVoice High-Accuracy Subtitle Model */}
            <div className="cc-card rounded-xl p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="font-semibold cc-text-primary">
                    SenseVoice-Small（高精度带标点字幕引擎）
                  </div>
                  <div className="text-[11px] cc-text-muted mt-0.5">
                    约 228 MB · 专用于离线生成字幕，支持中英科技词与自动标点，速度快 5–10 倍
                  </div>
                </div>
                {asrStatus?.sensevoice_ready ? (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-500">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    已就绪
                  </span>
                ) : (
                  <button
                    disabled={Boolean(dlSv)}
                    onClick={() => void handleDownloadSenseVoice()}
                    className="cc-cta inline-flex shrink-0 items-center gap-1 rounded-lg px-3 py-1.5 text-[11px] font-medium disabled:opacity-50 cursor-pointer"
                  >
                    {dlSv ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    {dlSv ? `${dlSv.percent}%` : "下载"}
                  </button>
                )}
              </div>
              {dlSv && (
                <div className="space-y-1">
                  <div className="h-1.5 w-full overflow-hidden rounded-full cc-elevated">
                    <div
                      className="h-full transition-all"
                      style={{ width: `${dlSv.percent}%`, backgroundColor: "var(--accent)" }}
                    />
                  </div>
                  <div className="text-[10px] cc-text-muted">{dlSv.stage}</div>
                </div>
              )}
            </div>

            {/* Zipformer Real-Time Prompter Model */}
            <div className="cc-card rounded-xl p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="font-semibold cc-text-primary">
                    Zipformer Bilingual（实时提词语音跟随）
                  </div>
                  <div className="text-[11px] cc-text-muted mt-0.5">
                    约 85 MB · 专用于隐身提词器毫秒级实时听声翻页
                  </div>
                </div>
                {asrStatus?.ready ? (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-500">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    已就绪
                  </span>
                ) : (
                  <button
                    disabled={Boolean(dlZip)}
                    onClick={() => void handleDownloadZipformer()}
                    className="cc-btn inline-flex shrink-0 items-center gap-1 rounded-xl px-3 py-1.5 text-[11px] font-medium cursor-pointer"
                  >
                    {dlZip ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    {dlZip ? `${dlZip.percent}%` : "一键下载"}
                  </button>
                )}
              </div>
              {dlZip && (
                <div className="space-y-1">
                  <div className="h-1.5 w-full overflow-hidden rounded-full cc-elevated">
                    <div
                      className="h-full transition-all"
                      style={{ width: `${dlZip.percent}%`, backgroundColor: "var(--accent)" }}
                    />
                  </div>
                  <div className="text-[10px] cc-text-muted">{dlZip.stage}</div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Tab 3: Global Hotkeys */}
        {tab === "hotkeys" && (
          <div className="space-y-4 text-xs">
            <p className="cc-text-muted">
              点击输入框后直接按下目标组合键（如 F9、Ctrl+Shift+R），保存后全局生效。
            </p>
            <div className="grid grid-cols-2 gap-3">
              {(
                [
                  ["toggle_recording", "开始 / 停止录屏"],
                  ["toggle_prompter", "显隐隐身提词器"],
                  ["toggle_scroll", "提词滚动暂停/继续"],
                  ["toggle_click_through", "提词器鼠标穿透"],
                ] as [keyof HotkeyConfig, string][]
              ).map(([field, label]) => {
                const capturing = capturingField === field;
                return (
                  <div key={field} className="space-y-1.5">
                    <div className="cc-text-secondary">{label}</div>
                    <input
                      readOnly
                      value={capturing ? "请按下组合键..." : props.hotkeyDraft[field]}
                      onFocus={() => setCapturingField(field)}
                      onBlur={() => setCapturingField(null)}
                      onKeyDown={(e) => {
                        e.preventDefault();
                        const combo = keyEventToShortcut(e);
                        if (combo) {
                          props.setHotkeyDraft((d) => ({ ...d, [field]: combo }));
                          setCapturingField(null);
                        }
                      }}
                      className={`w-full cursor-pointer rounded-xl px-3 py-2 text-center font-mono text-xs ${
                        capturing ? "cc-btn-active" : "cc-input"
                      }`}
                    />
                  </div>
                );
              })}
            </div>
            <button
              onClick={props.onSaveHotkeys}
              className="cc-cta w-full rounded-xl py-2 font-semibold cursor-pointer"
            >
              保存快捷键
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
