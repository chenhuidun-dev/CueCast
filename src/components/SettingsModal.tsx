import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  Keyboard,
  Loader2,
  RefreshCw,
  ScrollText,
  Settings,
  Sparkles,
  Wifi,
  X,
} from "lucide-react";
import { UiSegmented, UiSlider, UiSwitch } from "./ui/UiControls";
import type {
  AiConnectionTestResult,
  AiProviderProfile,
  AsrDownloadProgress,
  AsrModelStatus,
  CloseBehavior,
  HotkeyConfig,
  PrompterAiProvider,
  PrompterConfig,
  ResolvedSettingsView,
} from "../types";

export type SettingsTab = "storage" | "prompter" | "models" | "hotkeys";

const DEFAULT_AI_PROFILES: Record<PrompterAiProvider, AiProviderProfile> = {
  deepseek: {
    base_url: "https://api.deepseek.com",
    api_key: "",
    model: "deepseek-chat",
  },
  openai: {
    base_url: "https://api.openai.com/v1",
    api_key: "",
    model: "gpt-4o-mini",
  },
  ollama: {
    base_url: "http://localhost:11434/v1",
    api_key: "",
    model: "qwen2.5:7b",
  },
  custom: {
    base_url: "",
    api_key: "",
    model: "",
  },
};

export const DEFAULT_PROMPTER_CONFIG: PrompterConfig = {
  font_size: 22,
  line_height: 1.35,
  opacity: 0.9,
  scroll_speed: 38,
  text_align: "center",
  mirror_horizontal: false,
  show_guide_line: true,
  auto_show_on_record: false,
  auto_scroll_on_record: true,
  auto_hide_on_stop: true,
  ai_provider: "deepseek",
  ai_base_url: "https://api.deepseek.com",
  ai_api_key: "",
  ai_model: "deepseek-chat",
  ai_profiles: DEFAULT_AI_PROFILES,
};

const AI_PRESETS: Record<
  Exclude<PrompterAiProvider, "custom">,
  { label: string; baseUrl: string; defaultModel: string; models: string[] }
> = {
  deepseek: {
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
  },
  openai: {
    label: "ChatGPT",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    models: ["gpt-4o-mini", "gpt-4o"],
  },
  ollama: {
    label: "Ollama",
    baseUrl: "http://localhost:11434/v1",
    defaultModel: "qwen2.5:7b",
    models: ["qwen2.5:7b", "deepseek-r1:7b"],
  },
};

function normalizePrompterConfig(raw?: PrompterConfig | null): PrompterConfig {
  const base = { ...DEFAULT_PROMPTER_CONFIG, ...(raw ?? {}) };
  const mergedProfiles: Record<PrompterAiProvider, AiProviderProfile> = {
    deepseek: { ...DEFAULT_AI_PROFILES.deepseek, ...(raw?.ai_profiles?.deepseek ?? {}) },
    openai: { ...DEFAULT_AI_PROFILES.openai, ...(raw?.ai_profiles?.openai ?? {}) },
    ollama: { ...DEFAULT_AI_PROFILES.ollama, ...(raw?.ai_profiles?.ollama ?? {}) },
    custom: { ...DEFAULT_AI_PROFILES.custom, ...(raw?.ai_profiles?.custom ?? {}) },
  };
  const prov = (["deepseek", "openai", "ollama", "custom"].includes(base.ai_provider)
    ? base.ai_provider
    : "deepseek") as PrompterAiProvider;
  const active = mergedProfiles[prov];
  return {
    ...base,
    ai_provider: prov,
    ai_profiles: mergedProfiles,
    ai_base_url: active.base_url,
    ai_api_key: active.api_key,
    ai_model: active.model,
  };
}

export type SettingsModalProps = {
  open: boolean;
  initialTab?: SettingsTab;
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
  onSavePrompterConfig: (cfg: PrompterConfig, silent?: boolean) => Promise<void>;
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
  const [tab, setTab] = useState<SettingsTab>(props.initialTab ?? "storage");
  const [capturingField, setCapturingField] = useState<keyof HotkeyConfig | null>(null);
  const [asrStatus, setAsrStatus] = useState<AsrModelStatus | null>(null);
  const [dlZip, setDlZip] = useState<AsrDownloadProgress | null>(null);
  const [dlSv, setDlSv] = useState<AsrDownloadProgress | null>(null);
  const [modelErr, setModelErr] = useState<string | null>(null);
  const [customHoursDraft, setCustomHoursDraft] = useState("");
  const [prompterDraft, setPrompterDraft] = useState<PrompterConfig>(() =>
    normalizePrompterConfig(props.settingsView?.settings.prompter)
  );
  const [showApiKey, setShowApiKey] = useState(false);
  const [aiTesting, setAiTesting] = useState(false);
  const [aiTestRes, setAiTestRes] = useState<AiConnectionTestResult | null>(null);
  const [fetchedModels, setFetchedModels] = useState<Partial<Record<PrompterAiProvider, string[]>>>({});
  const [fetchingModels, setFetchingModels] = useState(false);
  const [prompterSaving, setPrompterSaving] = useState(false);

  useEffect(() => {
    if (props.open && props.initialTab) {
      setTab(props.initialTab);
    }
  }, [props.open, props.initialTab]);

  useEffect(() => {
    if (props.settingsView?.settings.prompter) {
      setPrompterDraft(normalizePrompterConfig(props.settingsView.settings.prompter));
    }
  }, [props.settingsView?.settings.prompter]);

  const activeProfile: AiProviderProfile =
    prompterDraft.ai_profiles?.[prompterDraft.ai_provider] ??
    DEFAULT_AI_PROFILES[prompterDraft.ai_provider];

  const patchPrompterImmediate = (patch: Partial<PrompterConfig>) => {
    const next: PrompterConfig = normalizePrompterConfig({ ...prompterDraft, ...patch });
    setPrompterDraft(next);
    void props.onSavePrompterConfig(next, true);
  };

  const patchActiveAiProfile = (patch: Partial<AiProviderProfile>) => {
    setAiTestRes(null);
    setPrompterDraft((prev) => {
      const norm = normalizePrompterConfig(prev);
      const prov = norm.ai_provider;
      const updatedProfile: AiProviderProfile = {
        ...(norm.ai_profiles?.[prov] ?? DEFAULT_AI_PROFILES[prov]),
        ...patch,
      };
      return {
        ...norm,
        ai_base_url: updatedProfile.base_url,
        ai_api_key: updatedProfile.api_key,
        ai_model: updatedProfile.model,
        ai_profiles: {
          ...norm.ai_profiles,
          [prov]: updatedProfile,
        },
      };
    });
  };

  const handleSwitchProvider = (prov: PrompterAiProvider) => {
    setAiTestRes(null);
    setShowApiKey(false);
    setPrompterDraft((prev) => {
      const norm = normalizePrompterConfig(prev);
      const targetProf = norm.ai_profiles?.[prov] ?? DEFAULT_AI_PROFILES[prov];
      return {
        ...norm,
        ai_provider: prov,
        ai_base_url: targetProf.base_url,
        ai_api_key: targetProf.api_key,
        ai_model: targetProf.model,
      };
    });
  };

  const handleFetchModels = async () => {
    if (fetchingModels) return;
    setFetchingModels(true);
    setAiTestRes(null);
    try {
      const list = await invoke<string[]>("fetch_ai_models", {
        req: {
          base_url: activeProfile.base_url,
          api_key: activeProfile.api_key,
          model: activeProfile.model,
        },
      });
      if (list.length > 0) {
        setFetchedModels((prev) => ({ ...prev, [prompterDraft.ai_provider]: list }));
        if (!activeProfile.model.trim()) {
          patchActiveAiProfile({ model: list[0] });
        }
        setAiTestRes({
          ok: true,
          latency_ms: 0,
          model_used: list[0],
          message: `已拉取 ${list.length} 个当前账号可用模型，点击下方标签即可选用`,
        });
      } else {
        setAiTestRes({
          ok: false,
          latency_ms: 0,
          model_used: activeProfile.model,
          message: "接口未返回可用模型列表，请手动填写模型名",
        });
      }
    } catch (e) {
      setAiTestRes({
        ok: false,
        latency_ms: 0,
        model_used: activeProfile.model,
        message: String(e),
      });
    } finally {
      setFetchingModels(false);
    }
  };

  const handleTestAi = async () => {
    if (aiTesting) return;
    setAiTesting(true);
    setAiTestRes(null);
    try {
      const res = await invoke<AiConnectionTestResult>("test_ai_connection", {
        req: {
          base_url: activeProfile.base_url,
          api_key: activeProfile.api_key,
          model: activeProfile.model,
        },
      });
      setAiTestRes(res);
    } catch (e) {
      setAiTestRes({
        ok: false,
        latency_ms: 0,
        model_used: activeProfile.model,
        message: String(e),
      });
    } finally {
      setAiTesting(false);
    }
  };

  const handleSavePrompterForm = async () => {
    setPrompterSaving(true);
    try {
      await props.onSavePrompterConfig(normalizePrompterConfig(prompterDraft), false);
    } finally {
      setPrompterSaving(false);
    }
  };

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
        className="cc-popover w-full max-w-xl max-h-[88vh] overflow-y-auto rounded-2xl p-5 space-y-4"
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

        {/* 4 Clean Tabs */}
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
                  常规
                </>
              ),
            },
            {
              value: "prompter",
              label: (
                <>
                  <ScrollText className="w-3.5 h-3.5" />
                  提词器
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

        {/* Tab 2: Prompter Appearance, Linkage & AI Breath-Cut Service */}
        {tab === "prompter" && (
          <div className="space-y-4 text-xs">
            {/* Live Compact Typography Preview */}
            <div className="relative overflow-hidden rounded-xl border border-white/10 bg-[#0a0a0c] px-4 py-3 text-zinc-100">
              {prompterDraft.show_guide_line && (
                <div
                  className="pointer-events-none absolute inset-x-0 top-3 border-y border-white/10 bg-white/[0.04]"
                  style={{
                    height: `${Math.round(
                      Math.min(20, Math.max(12, prompterDraft.font_size * 0.65)) *
                        prompterDraft.line_height
                    )}px`,
                  }}
                />
              )}
              <div
                style={{
                  fontSize: `${Math.round(Math.min(20, Math.max(12, prompterDraft.font_size * 0.65)))}px`,
                  lineHeight: prompterDraft.line_height,
                  textAlign: prompterDraft.text_align,
                  transform: prompterDraft.mirror_horizontal ? "scaleX(-1)" : undefined,
                  opacity: prompterDraft.opacity,
                }}
                className="relative font-medium transition-all"
              >
                <div className="text-emerald-300">实时预览：拖动下方滑块即时观察行距与字号</div>
                <div className="text-zinc-200">CueCast 隐身提词器 · 100% 不入画</div>
                <div className="text-zinc-500">支持本地语音跟随与可视化点字手动断句</div>
              </div>
            </div>

            {/* Display & Typography Controls */}
            <div className="cc-card rounded-xl p-3.5 space-y-3">
              <div className="grid grid-cols-2 gap-x-4 gap-y-3">
                <UiSlider
                  label="字体大小"
                  min={14}
                  max={44}
                  step={1}
                  value={prompterDraft.font_size}
                  formatValue={(v) => `${v}px`}
                  onChange={(v) => patchPrompterImmediate({ font_size: v })}
                />
                <UiSlider
                  label="行间距"
                  min={1.15}
                  max={2.2}
                  step={0.05}
                  value={prompterDraft.line_height}
                  formatValue={(v) => `${v.toFixed(2)}×`}
                  onChange={(v) => patchPrompterImmediate({ line_height: v })}
                />
                <UiSlider
                  label="窗体不透明度"
                  min={0.3}
                  max={1}
                  step={0.05}
                  value={prompterDraft.opacity}
                  formatValue={(v) => `${Math.round(v * 100)}%`}
                  onChange={(v) => patchPrompterImmediate({ opacity: v })}
                />
                <UiSlider
                  label="默认滚动语速"
                  min={12}
                  max={120}
                  step={2}
                  value={prompterDraft.scroll_speed}
                  formatValue={(v) => `${v} px/s`}
                  onChange={(v) => patchPrompterImmediate({ scroll_speed: v })}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t cc-border pt-3">
                <div className="flex items-center gap-2">
                  <span className="cc-text-secondary">对齐</span>
                  <UiSegmented
                    size="sm"
                    value={prompterDraft.text_align}
                    onChange={(v) => patchPrompterImmediate({ text_align: v })}
                    options={[
                      { value: "center", label: "居中" },
                      { value: "left", label: "左对齐" },
                    ]}
                  />
                </div>
                <div className="flex items-center gap-4">
                  <div className="flex items-center gap-1.5">
                    <span className="cc-text-secondary">引导线</span>
                    <UiSwitch
                      size="sm"
                      checked={prompterDraft.show_guide_line}
                      onChange={(v) => patchPrompterImmediate({ show_guide_line: v })}
                    />
                  </div>
                  <div className="flex items-center gap-1.5" title="适配实体分光镜提词器">
                    <span className="cc-text-secondary">水平镜像</span>
                    <UiSwitch
                      size="sm"
                      checked={prompterDraft.mirror_horizontal}
                      onChange={(v) => patchPrompterImmediate({ mirror_horizontal: v })}
                    />
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2 border-t cc-border pt-3">
                <div className="flex items-center justify-between rounded-lg cc-elevated px-2.5 py-1.5">
                  <span className="text-[11px] cc-text-secondary">开录自动打开</span>
                  <UiSwitch
                    size="sm"
                    checked={prompterDraft.auto_show_on_record}
                    onChange={(v) => patchPrompterImmediate({ auto_show_on_record: v })}
                  />
                </div>
                <div className="flex items-center justify-between rounded-lg cc-elevated px-2.5 py-1.5">
                  <span className="text-[11px] cc-text-secondary">开录自动滚动</span>
                  <UiSwitch
                    size="sm"
                    checked={prompterDraft.auto_scroll_on_record}
                    onChange={(v) => patchPrompterImmediate({ auto_scroll_on_record: v })}
                  />
                </div>
                <div className="flex items-center justify-between rounded-lg cc-elevated px-2.5 py-1.5">
                  <span className="text-[11px] cc-text-secondary">停录自动隐藏</span>
                  <UiSwitch
                    size="sm"
                    checked={prompterDraft.auto_hide_on_stop}
                    onChange={(v) => patchPrompterImmediate({ auto_hide_on_stop: v })}
                  />
                </div>
              </div>
            </div>

            {/* AI Breath-Cut Provider Configuration (Strictly Isolated Per-Provider Profiles!) */}
            <div className="cc-card rounded-xl p-3.5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold cc-text-primary">
                  <Sparkles className="w-3.5 h-3.5" style={{ color: "var(--accent)" }} />
                  AI 气口断句接口
                </span>
                <UiSegmented
                  size="sm"
                  value={prompterDraft.ai_provider}
                  onChange={handleSwitchProvider}
                  options={(
                    [
                      ["deepseek", "DeepSeek"],
                      ["openai", "ChatGPT"],
                      ["ollama", "Ollama"],
                      ["custom", "自定义"],
                    ] as [PrompterAiProvider, string][]
                  ).map(([id, label]) => {
                    const hasKey = Boolean(prompterDraft.ai_profiles?.[id]?.api_key?.trim());
                    return {
                      value: id,
                      label: (
                        <span className="inline-flex items-center gap-1">
                          {label}
                          {hasKey && (
                            <span
                              className="h-1.5 w-1.5 rounded-full bg-emerald-400"
                              title="已配置独立 API Key"
                            />
                          )}
                        </span>
                      ),
                    };
                  })}
                />
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <div className="text-[11px] cc-text-muted">Base URL</div>
                  <input
                    value={activeProfile.base_url}
                    onChange={(e) => patchActiveAiProfile({ base_url: e.target.value })}
                    placeholder={
                      prompterDraft.ai_provider === "custom"
                        ? "https://your-api.example.com/v1"
                        : DEFAULT_AI_PROFILES[prompterDraft.ai_provider].base_url
                    }
                    className="cc-input w-full rounded-lg px-2.5 py-1.5 font-mono text-[11px] select-text"
                  />
                </div>
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px] cc-text-muted">
                    <span>模型名称</span>
                    <button
                      type="button"
                      disabled={fetchingModels}
                      onClick={() => void handleFetchModels()}
                      className="inline-flex items-center gap-1 text-[10px] text-indigo-400 hover:text-indigo-300 disabled:opacity-50 cursor-pointer"
                      title="从当前接口实时拉取此账号可用模型列表"
                    >
                      <RefreshCw className={`w-2.5 h-2.5 ${fetchingModels ? "animate-spin" : ""}`} />
                      拉取模型
                    </button>
                  </div>
                  <input
                    value={activeProfile.model}
                    onChange={(e) => patchActiveAiProfile({ model: e.target.value })}
                    placeholder={
                      prompterDraft.ai_provider === "custom"
                        ? "如 qwen-plus / moonshot-v1-8k"
                        : DEFAULT_AI_PROFILES[prompterDraft.ai_provider].model
                    }
                    className="cc-input w-full rounded-lg px-2.5 py-1.5 font-mono text-[11px] select-text"
                  />
                </div>
              </div>

              {(() => {
                const liveList = fetchedModels[prompterDraft.ai_provider];
                const presetList =
                  prompterDraft.ai_provider !== "custom"
                    ? AI_PRESETS[prompterDraft.ai_provider].models
                    : [];
                const displayModels = liveList && liveList.length > 0 ? liveList : presetList;
                if (displayModels.length === 0) return null;
                return (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[10px] cc-text-muted">
                      {liveList && liveList.length > 0 ? "实测可用：" : "推荐模型："}
                    </span>
                    {displayModels.slice(0, 8).map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => patchActiveAiProfile({ model: m })}
                        className={`rounded-md px-2 py-0.5 font-mono text-[10px] transition-colors cursor-pointer ${
                          activeProfile.model === m ? "cc-btn-active" : "cc-btn"
                        }`}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                );
              })()}

              <div className="space-y-1">
                <div className="text-[11px] cc-text-muted">
                  {prompterDraft.ai_provider === "deepseek"
                    ? "DeepSeek API Key（独立保存，与其他服务商隔离）"
                    : prompterDraft.ai_provider === "openai"
                    ? "ChatGPT / OpenAI API Key（独立保存，与其他服务商隔离）"
                    : prompterDraft.ai_provider === "ollama"
                    ? "Ollama API Key（本地模型可留空）"
                    : "自定义接口 API Key（独立保存）"}
                </div>
                <div className="relative">
                  <input
                    type={showApiKey ? "text" : "password"}
                    value={activeProfile.api_key}
                    onChange={(e) => patchActiveAiProfile({ api_key: e.target.value })}
                    placeholder={
                      prompterDraft.ai_provider === "ollama"
                        ? "本地模型无需填写"
                        : "sk-..."
                    }
                    className="cc-input w-full rounded-lg pl-2.5 pr-9 py-1.5 font-mono text-[11px] select-text"
                  />
                  <button
                    type="button"
                    onClick={() => setShowApiKey((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 cc-text-muted hover:cc-text-primary cursor-pointer"
                    title={showApiKey ? "隐藏 Key" : "显示 Key"}
                  >
                    {showApiKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              {aiTestRes && (
                <div
                  className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-[11px] ${
                    aiTestRes.ok
                      ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-400"
                      : "border-red-500/35 bg-red-500/10 text-red-400"
                  }`}
                >
                  {aiTestRes.ok ? (
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span className="break-all">{aiTestRes.message}</span>
                </div>
              )}

              <div className="flex items-center gap-2 pt-0.5">
                <button
                  type="button"
                  disabled={aiTesting}
                  onClick={() => void handleTestAi()}
                  className="cc-btn inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-50 cursor-pointer"
                >
                  {aiTesting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Wifi className="w-3.5 h-3.5" />
                  )}
                  {aiTesting ? "测试中..." : "测试连通性"}
                </button>
                <button
                  type="button"
                  disabled={prompterSaving}
                  onClick={() => void handleSavePrompterForm()}
                  className="cc-cta flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold disabled:opacity-50 cursor-pointer"
                >
                  {prompterSaving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  保存 AI 配置
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Tab 3: Local Offline ASR Models */}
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
