import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  ChevronDown,
  CornerDownLeft,
  CornerUpLeft,
  Download,
  EyeOff,
  FileUp,
  GripHorizontal,
  Loader2,
  Mic,
  MicOff,
  MousePointerClick,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  Scissors,
  Settings,
  Sparkles,
  Type,
  Undo2,
  X,
} from "lucide-react";
import {
  localBreathCut,
  mergeLineWithPrev,
  splitLineAtToken,
  toggleBreathGapAfter,
  tokenizeForManualSplit,
} from "../core/scriptTools";
import type {
  HotkeyConfig,
  PrompterConfig,
  PrompterStatus,
  ResolvedSettingsView,
} from "../types";

const STORAGE_KEY = "cuecast_prompter_script_v1";
const LEGACY_AI_CFG_KEY = "cuecast_ai_breath_cfg_v1";
const MIC_DEV_KEY = "cuecast_mic_device_id";

const DEFAULT_SCRIPT = `欢迎使用 CueCast 隐身提词器。
现在支持可视化点字手动断句、实时行距调节与离线语音跟随。

点击上方「语音跟随」后，
你念到哪一句，提词器就会自动滚到哪一句。
停顿喝水或脱稿发挥时，它会自动停下来等你。

点击「断句」可随时点字切分或一键 AI 断句，
点右上角设置图标即可调整默认排版与 DeepSeek 接口。`;

const DEFAULT_CONFIG: PrompterConfig = {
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
};

type PrompterMode = "read" | "split" | "edit";
type ScrollMode = "auto" | "voice";

type AsrModelStatus = {
  ready: boolean;
  downloading: boolean;
  active: boolean;
  model_dir: string;
  model_name: string;
};

type AsrDownloadProgress = {
  percent: number;
  downloaded_mb: number;
  total_mb: number;
  stage: string;
};

function QuickSlider({
  label,
  value,
  min,
  max,
  step = 1,
  format,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  format: (v: number) => string;
  onChange: (v: number) => void;
}) {
  const pct = Math.max(0, Math.min(100, ((value - min) / Math.max(1e-9, max - min)) * 100));
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-zinc-400">{label}</span>
        <span className="font-mono text-[10px] text-zinc-200 tabular-nums">{format(value)}</span>
      </div>
      <div className="relative flex h-4 items-center">
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
          className="absolute inset-0 z-10 h-full w-full opacity-0 cursor-pointer"
        />
        <div className="h-[3px] w-full overflow-hidden rounded-full bg-white/15">
          <div className="h-full rounded-full bg-[#5e6ad2]" style={{ width: `${pct}%` }} />
        </div>
        <div
          className="pointer-events-none absolute h-2.5 w-2.5 rounded-full bg-white shadow"
          style={{ left: `calc(${pct}% - 5px)` }}
        />
      </div>
    </div>
  );
}

export function PrompterWindow() {
  const [text, setText] = useState<string>(() => localStorage.getItem(STORAGE_KEY) || DEFAULT_SCRIPT);
  const [undoStack, setUndoStack] = useState<string[]>([]);
  const [mode, setMode] = useState<PrompterMode>("read");
  const [showSplitMenu, setShowSplitMenu] = useState(false);
  const [showTypeMenu, setShowTypeMenu] = useState(false);
  const [scrolling, setScrolling] = useState(false);
  const [scrollMode, setScrollMode] = useState<ScrollMode>("auto");
  const [activeLineIdx, setActiveLineIdx] = useState<number>(-1);
  const [clickThrough, setClickThrough] = useState(false);
  const [scrollProgress, setScrollProgress] = useState(0);

  // Unified persisted config (synced with Settings -> Prompter tab!)
  const [cfg, setCfg] = useState<PrompterConfig>(DEFAULT_CONFIG);
  const cfgRef = useRef(cfg);
  cfgRef.current = cfg;

  // Offline ASR Voice-Following state
  const [asrStatus, setAsrStatus] = useState<AsrModelStatus | null>(null);
  const [dlProgress, setDlProgress] = useState<AsrDownloadProgress | null>(null);
  const [voiceActive, setVoiceActive] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const voiceActiveRef = useRef(false);
  voiceActiveRef.current = voiceActive;

  const [lastHeard, setLastHeard] = useState("");
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [hotkeys, setHotkeys] = useState<HotkeyConfig>({
    toggle_recording: "Alt+Shift+R",
    toggle_prompter: "Alt+T",
    toggle_scroll: "Alt+Space",
    toggle_click_through: "Alt+P",
  });

  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollPosRef = useRef<number>(0);
  const lineRefs = useRef<(HTMLDivElement | null)[]>([]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const splitMenuRef = useRef<HTMLDivElement>(null);
  const typeMenuRef = useRef<HTMLDivElement>(null);
  const noticeTimerRef = useRef<number>(0);
  const persistConfigTimerRef = useRef<number>(0);

  const showToast = useCallback((msg: string, durationMs = 2400) => {
    window.clearTimeout(noticeTimerRef.current);
    setStatusNotice(msg);
    if (durationMs > 0) {
      noticeTimerRef.current = window.setTimeout(() => setStatusNotice(null), durationMs);
    }
  }, []);

  const pushUndoAndSetText = useCallback((nextText: string) => {
    setText((prev) => {
      if (prev === nextText) return prev;
      setUndoStack((stk) => [...stk.slice(-19), prev]);
      return nextText;
    });
  }, []);

  const handleUndo = useCallback(() => {
    setUndoStack((stk) => {
      if (stk.length === 0) return stk;
      const last = stk[stk.length - 1];
      setText(last);
      return stk.slice(0, -1);
    });
  }, []);

  // Debounced script persistence & voice matcher update (prevents rebuilding matcher on every keystroke)
  useEffect(() => {
    const id = window.setTimeout(() => {
      localStorage.setItem(STORAGE_KEY, text);
      if (voiceActiveRef.current) {
        void invoke("update_voice_script", { script: text, startLine: null });
      }
    }, 300);
    return () => window.clearTimeout(id);
  }, [text]);

  // Close popovers on outside click / Escape
  useEffect(() => {
    if (!showSplitMenu && !showTypeMenu) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (showSplitMenu && splitMenuRef.current && !splitMenuRef.current.contains(target)) {
        setShowSplitMenu(false);
      }
      if (showTypeMenu && typeMenuRef.current && !typeMenuRef.current.contains(target)) {
        setShowTypeMenu(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setShowSplitMenu(false);
        setShowTypeMenu(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [showSplitMenu, showTypeMenu]);

  const lines = useMemo(() => text.split("\n"), [text]);

  const guideLineHeightPx = Math.round(cfg.font_size * cfg.line_height);
  const guideTopPx = 22;

  const updateScrollProgress = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const maxScroll = Math.max(1, el.scrollHeight - el.clientHeight);
    setScrollProgress(Math.max(0, Math.min(1, el.scrollTop / maxScroll)));
  }, []);

  const advanceToLine = useCallback((lineIndex: number) => {
    setActiveLineIdx(lineIndex);
    const el = lineRefs.current[lineIndex];
    const container = scrollRef.current;
    if (el && container) {
      const targetTop = Math.max(0, el.offsetTop - guideTopPx);
      scrollPosRef.current = targetTop;
      container.scrollTo({ top: targetTop, behavior: "smooth" });
    }
  }, []);

  const refreshAsrStatus = useCallback(async () => {
    try {
      const st = await invoke<AsrModelStatus>("get_asr_model_status");
      setAsrStatus(st);
      setVoiceActive(st.active);
      // Silently pre-warm the 85MB Zipformer OnlineRecognizer off-thread so clicking "语音跟随" starts in <20ms!
      if (st.ready && !st.active) {
        void invoke("prewarm_voice_follow_model").catch(() => {});
      }
    } catch {
      // ignore
    }
  }, []);

  // Patch quick typography adjustments (font_size / line_height / scroll_speed) live & save debounced
  const patchQuickConfig = useCallback((patch: Partial<PrompterConfig>) => {
    setCfg((prev) => {
      const next = { ...prev, ...patch };
      window.clearTimeout(persistConfigTimerRef.current);
      persistConfigTimerRef.current = window.setTimeout(() => {
        void invoke("update_prompter_config", { config: next }).catch(() => {});
      }, 220);
      return next;
    });
  }, []);

  // Mount-once listeners (NEVER torn down when voiceActive toggles!)
  useEffect(() => {
    void refreshAsrStatus();
    void invoke<ResolvedSettingsView>("get_app_settings")
      .then((res) => {
        setHotkeys(res.settings.hotkeys);
        const loaded = { ...DEFAULT_CONFIG, ...(res.settings.prompter ?? {}) };
        // One-time seamless migration of legacy localStorage AI Key into settings.json
        if (!loaded.ai_api_key) {
          try {
            const legacyRaw = localStorage.getItem(LEGACY_AI_CFG_KEY);
            if (legacyRaw) {
              const legacy = JSON.parse(legacyRaw) as {
                baseUrl?: string;
                apiKey?: string;
                model?: string;
              };
              if (legacy.apiKey && legacy.apiKey.trim()) {
                const migrated: PrompterConfig = {
                  ...loaded,
                  ai_base_url:
                    legacy.baseUrl?.trim() === "https://api.deepseek.com/v1"
                      ? "https://api.deepseek.com"
                      : legacy.baseUrl?.trim() || loaded.ai_base_url,
                  ai_api_key: legacy.apiKey.trim(),
                  ai_model: legacy.model?.trim() || loaded.ai_model,
                };
                setCfg(migrated);
                void invoke("update_prompter_config", { config: migrated }).catch(() => {});
                return;
              }
            }
          } catch {
            // ignore legacy migration error
          }
        }
        setCfg(loaded);
      })
      .catch(() => {});

    const unlistenHotkeys = listen<HotkeyConfig>("settings:hotkeys-updated", (ev) => {
      setHotkeys(ev.payload);
    });
    const unlistenPrompterCfg = listen<PrompterConfig>("settings:prompter-updated", (ev) => {
      setCfg({ ...DEFAULT_CONFIG, ...ev.payload });
    });
    const unlistenModels = listen("settings:models-updated", () => {
      void refreshAsrStatus();
    });
    const unlistenPrompterStatus = listen<PrompterStatus>("prompter:status", (ev) => {
      if (!ev.payload.visible) {
        setScrolling(false);
        setShowSplitMenu(false);
        setShowTypeMenu(false);
      } else {
        void invoke("prewarm_voice_follow_model").catch(() => {});
      }
    });
    const unlistenScroll = listen("prompter:toggle-scroll", () => {
      setMode("read");
      setScrolling((v) => !v);
    });
    const unlistenClickThrough = listen<boolean>("prompter:click-through", (ev) => {
      setClickThrough(ev.payload);
    });
    const unlistenVoiceWord = listen<{ line_index: number; heard: string }>(
      "prompter:advance-word",
      (ev) => {
        setScrollMode("voice");
        setLastHeard(ev.payload.heard);
        advanceToLine(ev.payload.line_index);
      }
    );
    const unlistenHeard = listen<string>("asr:heard", (ev) => {
      setLastHeard(ev.payload);
    });
    const unlistenAsrActive = listen<boolean>("asr:active", (ev) => {
      setVoiceActive(ev.payload);
      if (ev.payload) {
        setScrollMode("voice");
        setScrolling(false);
      }
    });
    const unlistenDl = listen<AsrDownloadProgress & { model_kind?: string }>(
      "asr:download-progress",
      (ev) => {
        if (ev.payload.model_kind === "sensevoice") return;
        setDlProgress(ev.payload);
        if (ev.payload.percent >= 100) {
          void refreshAsrStatus();
          window.setTimeout(() => setDlProgress(null), 1500);
        }
      }
    );
    const unlistenAsrErr = listen<string>("asr:error", (ev) => {
      showToast(ev.payload, 4000);
    });
    const unlistenRecState = listen<{ recording: boolean; autoScroll: boolean }>(
      "prompter:recording-state",
      (ev) => {
        if (ev.payload.recording && ev.payload.autoScroll && !voiceActiveRef.current) {
          setMode("read");
          setScrolling(true);
        } else if (!ev.payload.recording) {
          setScrolling(false);
        }
      }
    );

    return () => {
      void unlistenHotkeys.then((fn) => fn());
      void unlistenPrompterCfg.then((fn) => fn());
      void unlistenModels.then((fn) => fn());
      void unlistenPrompterStatus.then((fn) => fn());
      void unlistenScroll.then((fn) => fn());
      void unlistenClickThrough.then((fn) => fn());
      void unlistenVoiceWord.then((fn) => fn());
      void unlistenHeard.then((fn) => fn());
      void unlistenAsrActive.then((fn) => fn());
      void unlistenDl.then((fn) => fn());
      void unlistenAsrErr.then((fn) => fn());
      void unlistenRecState.then((fn) => fn());
    };
  }, [advanceToLine, refreshAsrStatus, showToast]);

  // Smooth 24H-safe auto-scroll with float accumulator, dt clamp (<= 0.1s), and auto-stop at end
  useEffect(() => {
    if (!scrolling || mode !== "read" || voiceActive) return;
    const container = scrollRef.current;
    if (!container) return;

    scrollPosRef.current = container.scrollTop;
    let rafId = 0;
    let last = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
      last = now;
      const el = scrollRef.current;
      if (!el) return;

      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      if (maxScroll <= 1 || scrollPosRef.current >= maxScroll - 0.5) {
        el.scrollTop = maxScroll;
        setScrollProgress(1);
        setScrolling(false);
        return;
      }

      scrollPosRef.current = Math.min(maxScroll, scrollPosRef.current + cfgRef.current.scroll_speed * dt);
      el.scrollTop = scrollPosRef.current;
      setScrollProgress(scrollPosRef.current / maxScroll);
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [scrolling, mode, voiceActive]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (mode === "edit") return;
      if (e.code === "Space" && mode === "read") {
        e.preventDefault();
        setScrolling((v) => !v);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        handleUndo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mode, handleUndo]);

  const handleToggleVoiceFollow = async () => {
    if (voiceBusy) return;
    setStatusNotice(null);
    setVoiceBusy(true);
    try {
      if (voiceActive) {
        await invoke("stop_voice_follow");
        setVoiceActive(false);
        setScrollMode("auto");
        return;
      }

      if (!asrStatus?.ready) {
        showToast("正在下载离线中英双语语音模型...", 0);
        try {
          const updated = await invoke<AsrModelStatus>("download_asr_model");
          setAsrStatus(updated);
          setStatusNotice(null);
        } catch (e) {
          showToast(`模型下载失败: ${e}`, 4000);
          return;
        }
      }

      setMode("read");
      setScrolling(false);
      const savedMicId = localStorage.getItem(MIC_DEV_KEY) || null;
      await invoke("start_voice_follow", {
        script: text,
        startLine: Math.max(0, activeLineIdx),
        micDeviceId: savedMicId,
      });
      setVoiceActive(true);
      setScrollMode("voice");
    } catch (e) {
      showToast(`启动语音跟随失败: ${e}`, 4000);
    } finally {
      setVoiceBusy(false);
    }
  };

  const handleReset = () => {
    setScrolling(false);
    setActiveLineIdx(0);
    scrollPosRef.current = 0;
    setScrollProgress(0);
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
    if (voiceActive) {
      void invoke("jump_voice_cursor", { lineIndex: 0 });
    }
  };

  const handleFileImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setStatusNotice(null);
    try {
      const buf = await file.arrayBuffer();
      const imported = await invoke<string>("import_script_bytes", {
        filename: file.name,
        data: Array.from(new Uint8Array(buf)),
      });
      pushUndoAndSetText(localBreathCut(imported));
      setMode("read");
      showToast(`已导入并自动断句：${file.name}`, 2600);
    } catch (err) {
      showToast(`导入失败: ${err}`, 3500);
    } finally {
      e.target.value = "";
    }
  };

  const handleLocalBreathCut = () => {
    setShowSplitMenu(false);
    pushUndoAndSetText(localBreathCut(text));
    setMode("read");
    showToast("已按自然气口本地断句", 2000);
  };

  const handleAiBreathCut = async () => {
    setShowSplitMenu(false);
    const activeProf = cfg.ai_profiles?.[cfg.ai_provider];
    const baseUrl = (activeProf?.base_url ?? cfg.ai_base_url).trim();
    const apiKey = (activeProf?.api_key ?? cfg.ai_api_key).trim();
    const model = (activeProf?.model ?? cfg.ai_model).trim();

    if (cfg.ai_provider !== "ollama" && !apiKey) {
      showToast("请先在「设置 → 提词器」中填写当前服务商的 API Key（点右上角齿轮直达）", 4000);
      return;
    }
    setAiBusy(true);
    showToast(`正在调用 ${model || "AI"} 气口断句...`, 0);
    try {
      const res = await invoke<string>("ai_breath_cuts", {
        req: {
          base_url: baseUrl,
          api_key: apiKey,
          model,
          text,
        },
      });
      pushUndoAndSetText(res);
      setMode("read");
      showToast("AI 气口断句完成（可按 Ctrl+Z 撤销）", 2600);
    } catch (err) {
      showToast(`AI 断句失败：${err}`, 4500);
    } finally {
      setAiBusy(false);
    }
  };

  const insertAtCursorInEditor = (inserted: string) => {
    const ta = textareaRef.current;
    if (!ta) return;
    const start = ta.selectionStart ?? text.length;
    const end = ta.selectionEnd ?? text.length;
    const next = text.slice(0, start) + inserted + text.slice(end);
    pushUndoAndSetText(next);
    window.requestAnimationFrame(() => {
      ta.focus();
      const pos = start + inserted.length;
      ta.setSelectionRange(pos, pos);
    });
  };

  return (
    <div className="flex h-full flex-col bg-[#0a0a0c] border border-white/[0.1] text-zinc-100">
      <input
        ref={fileInputRef}
        type="file"
        accept=".pptx,.md,.txt"
        onChange={(e) => void handleFileImport(e)}
        className="hidden"
      />

      {/* Top Precision Control Bar (Use-Only, Zero Cluttered Forms!) */}
      <div
        data-tauri-drag-region
        className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-[#111114] border-b border-white/[0.07] cursor-move"
      >
        <div data-tauri-drag-region className="flex items-center gap-1.5 text-xs text-zinc-300 shrink-0">
          <GripHorizontal className="w-3.5 h-3.5 text-zinc-600" />
          <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400 border border-emerald-500/25">
            <EyeOff className="w-3 h-3" />
            隐身
          </span>
          {clickThrough && (
            <span className="inline-flex items-center gap-1 rounded-md bg-amber-500/12 px-1.5 py-0.5 text-[10px] text-amber-300 border border-amber-500/25">
              <MousePointerClick className="w-3 h-3" />
              穿透
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          {/* Voice-Following Toggle */}
          <button
            disabled={Boolean(dlProgress) || voiceBusy}
            onClick={() => void handleToggleVoiceFollow()}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-65 cursor-pointer ${
              voiceActive
                ? "bg-[#30a46c] hover:bg-[#38b679] text-white"
                : asrStatus?.ready
                ? "bg-white/[0.06] hover:bg-white/[0.12] text-emerald-300 border border-emerald-500/25"
                : "bg-white/[0.06] hover:bg-white/[0.12] text-amber-300 border border-amber-500/25"
            }`}
            title={asrStatus?.ready ? "离线语音跟随" : "下载离线语音跟随模型 (~85MB)"}
          >
            {dlProgress || voiceBusy ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : voiceActive ? (
              <Mic className="w-3 h-3 animate-pulse" />
            ) : asrStatus?.ready ? (
              <MicOff className="w-3 h-3" />
            ) : (
              <Download className="w-3 h-3" />
            )}
            {dlProgress
              ? `${dlProgress.percent}%`
              : voiceBusy
              ? voiceActive
                ? "停止中"
                : "启动中"
              : voiceActive
              ? "跟随中"
              : asrStatus?.ready
              ? "语音跟随"
              : "下模型"}
          </button>

          {/* Uniform Auto-Scroll */}
          <button
            onClick={() => {
              if (voiceActive) void invoke("stop_voice_follow");
              setMode("read");
              setScrollMode("auto");
              setScrolling((v) => !v);
            }}
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-semibold bg-[#f4f4f5] hover:bg-white text-[#09090b] transition-colors cursor-pointer"
            title={`${hotkeys.toggle_scroll} / Space 滚动`}
          >
            {scrolling ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3 fill-current" />}
            {scrolling ? "暂停" : "滚动"}
          </button>

          {/* Breath-Cut Menu (Manual Click-to-Split / AI Cut / Local Cut / Import) */}
          <div ref={splitMenuRef} className="relative">
            <button
              disabled={aiBusy}
              onClick={() => {
                setShowTypeMenu(false);
                setShowSplitMenu((v) => !v);
              }}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition-colors cursor-pointer ${
                mode === "split" || showSplitMenu
                  ? "bg-[#5e6ad2] text-white"
                  : "bg-white/[0.07] hover:bg-white/[0.14] text-zinc-200"
              }`}
              title="手动点字断句 / AI 断句 / 本地断句"
            >
              {aiBusy ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Scissors className="w-3 h-3" />
              )}
              断句
              <ChevronDown className="w-2.5 h-2.5 opacity-75" />
            </button>

            {showSplitMenu && (
              <div className="absolute right-0 top-full mt-1.5 z-40 w-44 rounded-xl border border-white/12 bg-[#16161b]/95 p-1 text-xs shadow-2xl backdrop-blur-xl space-y-0.5">
                <button
                  onClick={() => {
                    setShowSplitMenu(false);
                    setScrolling(false);
                    setMode((m) => (m === "split" ? "read" : "split"));
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-100 hover:bg-white/10 cursor-pointer"
                >
                  <Scissors className="w-3.5 h-3.5 text-indigo-300" />
                  {mode === "split" ? "退出手动断句" : "手动点字断句"}
                </button>
                <button
                  onClick={() => void handleAiBreathCut()}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-100 hover:bg-white/10 cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5 text-indigo-300" />
                  AI 一键断句
                </button>
                <button
                  onClick={handleLocalBreathCut}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 hover:bg-white/10 cursor-pointer"
                >
                  <CornerDownLeft className="w-3.5 h-3.5 text-zinc-400" />
                  本地规则断句
                </button>
                <div className="my-1 border-t border-white/10" />
                <button
                  onClick={() => {
                    setShowSplitMenu(false);
                    fileInputRef.current?.click();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-200 hover:bg-white/10 cursor-pointer"
                >
                  <FileUp className="w-3.5 h-3.5 text-zinc-400" />
                  导入 PPTX / TXT
                </button>
                {undoStack.length > 0 && (
                  <button
                    onClick={() => {
                      setShowSplitMenu(false);
                      handleUndo();
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-amber-300 hover:bg-amber-500/15 cursor-pointer"
                  >
                    <Undo2 className="w-3.5 h-3.5" />
                    撤销上次断句
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Edit Script Toggle */}
          <button
            onClick={() => {
              setShowSplitMenu(false);
              setShowTypeMenu(false);
              setScrolling(false);
              setMode((m) => (m === "edit" ? "read" : "edit"));
            }}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition-colors cursor-pointer ${
              mode === "edit"
                ? "bg-white/20 text-white font-medium"
                : "bg-white/[0.07] hover:bg-white/[0.14] text-zinc-200"
            }`}
          >
            <Pencil className="w-3 h-3" />
            {mode === "edit" ? "完成" : "改稿"}
          </button>

          {/* Quick Typography Popover (Font Size / Line Height / Speed) */}
          <div ref={typeMenuRef} className="relative">
            <button
              onClick={() => {
                setShowSplitMenu(false);
                setShowTypeMenu((v) => !v);
              }}
              className={`rounded-md p-1 transition-colors cursor-pointer ${
                showTypeMenu
                  ? "bg-white/15 text-white"
                  : "text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100"
              }`}
              title="快速调节字号、行间距与语速"
            >
              <Type className="w-3.5 h-3.5" />
            </button>

            {showTypeMenu && (
              <div className="absolute right-0 top-full mt-1.5 z-40 w-52 rounded-xl border border-white/12 bg-[#16161b]/95 p-3 shadow-2xl backdrop-blur-xl space-y-2.5">
                <QuickSlider
                  label="字号"
                  min={14}
                  max={44}
                  step={1}
                  value={cfg.font_size}
                  format={(v) => `${v}px`}
                  onChange={(v) => patchQuickConfig({ font_size: v })}
                />
                <QuickSlider
                  label="行间距"
                  min={1.15}
                  max={2.2}
                  step={0.05}
                  value={cfg.line_height}
                  format={(v) => `${v.toFixed(2)}×`}
                  onChange={(v) => patchQuickConfig({ line_height: v })}
                />
                {!voiceActive && (
                  <QuickSlider
                    label="语速"
                    min={12}
                    max={120}
                    step={2}
                    value={cfg.scroll_speed}
                    format={(v) => `${v} px/s`}
                    onChange={(v) => patchQuickConfig({ scroll_speed: v })}
                  />
                )}
                <div className="flex items-center justify-between border-t border-white/10 pt-2">
                  <button
                    onClick={handleReset}
                    className="inline-flex items-center gap-1 rounded-md bg-white/[0.07] px-2 py-1 text-[10px] text-zinc-200 hover:bg-white/[0.14] cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    回到开头
                  </button>
                  <button
                    onClick={() => {
                      setShowTypeMenu(false);
                      void invoke("open_prompter_settings");
                    }}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[10px] text-indigo-300 hover:bg-white/[0.08] cursor-pointer"
                  >
                    更多设置 →
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Direct Jump to Main Settings -> Prompter Tab */}
          <button
            onClick={() => void invoke("open_prompter_settings")}
            className="rounded-md p-1 text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100 transition-colors cursor-pointer"
            title="打开提词器完整设置（行距、透明度、DeepSeek AI 接口）"
          >
            <Settings className="w-3.5 h-3.5" />
          </button>

          {/* Hide Prompter */}
          <button
            onClick={() => void invoke("hide_prompter")}
            className="rounded-md p-1 text-zinc-400 hover:bg-red-500/20 hover:text-red-300 transition-colors cursor-pointer"
            title={`${hotkeys.toggle_prompter} 隐藏`}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* 2px Precision Reading Progress Line */}
      {mode === "read" && (
        <div className="h-[2px] w-full bg-white/[0.04]">
          <div
            className="h-full transition-[width] duration-100"
            style={{
              width: `${Math.round(scrollProgress * 100)}%`,
              backgroundColor: voiceActive ? "#30a46c" : "#5e6ad2",
            }}
          />
        </div>
      )}

      {/* Download Progress / Notice Banner */}
      {(dlProgress || statusNotice) && (
        <div className="flex items-center justify-between gap-2 border-b border-white/[0.07] bg-[#16161a] px-3 py-1 text-[11px] text-indigo-200">
          <span className="truncate">
            {dlProgress
              ? `${dlProgress.stage} (${dlProgress.downloaded_mb.toFixed(1)} MB · ${dlProgress.percent}%)`
              : statusNotice}
          </span>
          {statusNotice && statusNotice.includes("API Key") && (
            <button
              onClick={() => void invoke("open_prompter_settings")}
              className="shrink-0 rounded bg-white/10 px-2 py-0.5 text-[10px] text-white hover:bg-white/20 cursor-pointer"
            >
              去配置
            </button>
          )}
        </div>
      )}

      {/* MODE 1: VISUAL CLICK-TO-SPLIT MANUAL BREATH-CUTTING */}
      {mode === "split" && (
        <div className="flex flex-1 flex-col overflow-hidden bg-[#0a0a0c]">
          <div className="flex items-center justify-between border-b border-white/[0.07] bg-[#111114] px-3 py-1 text-[11px] text-zinc-400">
            <span>点击任意两字之间即可断开换行 · 点左侧图标合并上行</span>
            <div className="flex items-center gap-1.5">
              {undoStack.length > 0 && (
                <button
                  onClick={handleUndo}
                  className="inline-flex items-center gap-1 rounded-md bg-white/[0.07] px-2 py-0.5 text-[10px] text-zinc-200 hover:bg-white/[0.14] cursor-pointer"
                >
                  <Undo2 className="w-3 h-3" />
                  撤销
                </button>
              )}
              <button
                onClick={() => setMode("read")}
                className="rounded-md bg-[#f4f4f5] px-2.5 py-0.5 text-[10px] font-semibold text-[#09090b] hover:bg-white cursor-pointer"
              >
                完成断句
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto px-3 py-2.5 space-y-1">
            {lines.map((line, lineIdx) => {
              const isBlank = line.trim().length === 0;
              if (isBlank) {
                return (
                  <div
                    key={lineIdx}
                    onClick={() => pushUndoAndSetText(mergeLineWithPrev(lines, lineIdx).join("\n"))}
                    className="group flex items-center justify-center gap-2 rounded-md py-0.5 text-[10px] text-zinc-600 hover:bg-white/[0.04] hover:text-zinc-300 cursor-pointer"
                    title="点击移除此气口空行"
                  >
                    <span className="h-px flex-1 bg-white/[0.06]" />
                    <span>气口停顿（点击移除）</span>
                    <span className="h-px flex-1 bg-white/[0.06]" />
                  </div>
                );
              }
              const tokens = tokenizeForManualSplit(line);
              return (
                <div
                  key={lineIdx}
                  className="group flex items-center gap-1.5 rounded-lg border border-white/[0.05] bg-white/[0.02] px-2 py-1 hover:border-white/[0.12]"
                >
                  <button
                    disabled={lineIdx === 0}
                    onClick={() => pushUndoAndSetText(mergeLineWithPrev(lines, lineIdx).join("\n"))}
                    className="shrink-0 rounded p-0.5 text-zinc-500 hover:bg-white/10 hover:text-zinc-200 disabled:opacity-20 cursor-pointer"
                    title="合并到上一行"
                  >
                    <CornerUpLeft className="w-3 h-3" />
                  </button>

                  <div
                    className="flex flex-1 flex-wrap items-center leading-snug text-zinc-100"
                    style={{ fontSize: `${Math.min(20, Math.max(14, cfg.font_size - 4))}px` }}
                  >
                    {tokens.map((tok, tokIdx) => (
                      <span key={tokIdx} className="inline-flex items-center">
                        <span>{tok}</span>
                        {tokIdx < tokens.length - 1 && (
                          <button
                            type="button"
                            onClick={() =>
                              pushUndoAndSetText(splitLineAtToken(lines, lineIdx, tokIdx).join("\n"))
                            }
                            className="group/cut mx-[0.5px] inline-flex h-5 w-1.5 items-center justify-center rounded transition-all hover:w-3 hover:bg-indigo-500/35 cursor-col-resize"
                            title="点击此处断句"
                          >
                            <span className="h-3.5 w-[1.5px] rounded-full bg-transparent group-hover/cut:bg-indigo-300" />
                          </button>
                        )}
                      </span>
                    ))}
                  </div>

                  <button
                    onClick={() => pushUndoAndSetText(toggleBreathGapAfter(lines, lineIdx).join("\n"))}
                    className="shrink-0 rounded p-0.5 text-zinc-500 opacity-0 group-hover:opacity-100 hover:bg-white/10 hover:text-zinc-200 transition-opacity cursor-pointer"
                    title="在本行下方插入/移除气口空行"
                  >
                    <CornerDownLeft className="w-3 h-3" />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* MODE 2: SCRIPT TEXT EDITOR WITH CURSOR BREATH-CUT HELPERS */}
      {mode === "edit" && (
        <div className="flex flex-1 flex-col overflow-hidden bg-[#0a0a0c]">
          <div className="flex items-center justify-between border-b border-white/[0.07] bg-[#111114] px-3 py-1 text-[11px]">
            <div className="flex items-center gap-1.5">
              <button
                onClick={() => insertAtCursorInEditor("\n")}
                className="inline-flex items-center gap-1 rounded-md bg-white/[0.07] px-2 py-0.5 text-zinc-200 hover:bg-white/[0.14] cursor-pointer"
                title="在光标位置断开换行"
              >
                <Scissors className="w-3 h-3" />
                光标处断句
              </button>
              <button
                onClick={() => insertAtCursorInEditor("\n\n")}
                className="inline-flex items-center gap-1 rounded-md bg-white/[0.07] px-2 py-0.5 text-zinc-200 hover:bg-white/[0.14] cursor-pointer"
                title="在光标位置插入换气空行"
              >
                <CornerDownLeft className="w-3 h-3" />
                插气口空行
              </button>
              <button
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1 rounded-md bg-white/[0.07] px-2 py-0.5 text-zinc-200 hover:bg-white/[0.14] cursor-pointer"
              >
                <FileUp className="w-3 h-3" />
                导入
              </button>
            </div>
            {undoStack.length > 0 && (
              <button
                onClick={handleUndo}
                className="inline-flex items-center gap-1 rounded-md bg-white/[0.07] px-2 py-0.5 text-zinc-200 hover:bg-white/[0.14] cursor-pointer"
              >
                <Undo2 className="w-3 h-3" />
                撤销
              </button>
            )}
          </div>
          <textarea
            ref={textareaRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="粘贴你的口播稿件，或点上方导入 PPTX 演讲备注..."
            className="flex-1 w-full resize-none bg-[#0a0a0c] p-3 text-sm leading-relaxed text-zinc-100 focus:outline-none select-text"
          />
        </div>
      )}

      {/* MODE 3: CLEAN STEALTH READING STAGE */}
      {mode === "read" && (
        <div className="relative flex-1 overflow-hidden">
          {/* Dynamic Reading Focus Guide (matches current fontSize & lineHeight exactly!) */}
          {cfg.show_guide_line && (
            <div
              className="pointer-events-none absolute inset-x-0 border-y border-white/[0.08] bg-white/[0.03]"
              style={{ top: `${guideTopPx}px`, height: `${guideLineHeightPx}px` }}
            >
              <span
                className="absolute left-1.5 top-1/2 -translate-y-1/2 h-0 w-0 border-y-[4px] border-l-[5px] border-y-transparent"
                style={{ borderLeftColor: voiceActive ? "#30a46c" : "#5e6ad2" }}
              />
            </div>
          )}

          <div
            ref={scrollRef}
            onScroll={() => {
              if (scrollRef.current) {
                scrollPosRef.current = scrollRef.current.scrollTop;
                updateScrollProgress();
              }
            }}
            className="cc-prompter-mask h-full overflow-y-auto px-6"
            style={{
              paddingTop: `${guideTopPx}px`,
              fontSize: `${cfg.font_size}px`,
              lineHeight: cfg.line_height,
              textAlign: cfg.text_align,
              transform: cfg.mirror_horizontal ? "scaleX(-1)" : undefined,
            }}
          >
            <div className="pb-32 font-medium tracking-wide text-zinc-100">
              {lines.map((line, lineIdx) => {
                const isBlank = line.trim().length === 0;
                if (isBlank) {
                  return (
                    <div
                      key={lineIdx}
                      ref={(el) => {
                        lineRefs.current[lineIdx] = el;
                      }}
                      style={{ height: `${Math.max(8, Math.round(cfg.font_size * 0.45))}px` }}
                    />
                  );
                }
                const isActive = lineIdx === activeLineIdx;
                const isPast = activeLineIdx >= 0 && lineIdx < activeLineIdx;
                return (
                  <div
                    key={lineIdx}
                    ref={(el) => {
                      lineRefs.current[lineIdx] = el;
                    }}
                    onClick={() => {
                      advanceToLine(lineIdx);
                      if (voiceActive) {
                        void invoke("jump_voice_cursor", { lineIndex: lineIdx });
                      }
                    }}
                    className={`cursor-pointer rounded px-1 transition-colors ${
                      isActive
                        ? "text-emerald-300 font-semibold"
                        : isPast
                        ? "text-zinc-500"
                        : "text-zinc-100 hover:text-indigo-200"
                    }`}
                  >
                    {line}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Clean Vector-Icon Footer (Zero Emoji!) */}
      <div className="flex items-center justify-between border-t border-white/[0.07] bg-[#111114] px-3 py-1 text-[10px] text-zinc-500">
        <span className="inline-flex items-center gap-1.5 truncate max-w-[70%]">
          {voiceActive ? (
            <>
              <Mic className="w-3 h-3 shrink-0 text-emerald-400" />
              <span className="truncate text-zinc-300">
                {lastHeard ? `识别中：${lastHeard}` : "语音跟随就绪 · 点击任意行跳转"}
              </span>
            </>
          ) : (
            <span className="truncate font-mono">
              {hotkeys.toggle_prompter} 显隐 · {hotkeys.toggle_scroll} 滚动 ·{" "}
              {hotkeys.toggle_click_through} 穿透 · {hotkeys.toggle_recording} 录屏
            </span>
          )}
        </span>
        <span className={voiceActive ? "text-emerald-400 font-medium shrink-0" : "text-zinc-500 shrink-0"}>
          {scrollMode === "voice" && voiceActive
            ? "离线语音跟随"
            : `${cfg.font_size}px · ${cfg.line_height.toFixed(2)}×`}
        </span>
      </div>
    </div>
  );
}
