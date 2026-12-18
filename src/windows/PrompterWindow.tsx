import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  Download,
  EyeOff,
  FileUp,
  GripHorizontal,
  Loader2,
  Mic,
  MicOff,
  MousePointerClick,
  Pause,
  Play,
  RotateCcw,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import { localBreathCut } from "../core/scriptTools";
import type { HotkeyConfig, ResolvedSettingsView } from "../types";

const STORAGE_KEY = "cuecast_prompter_script_v1";
const AI_CFG_KEY = "cuecast_ai_breath_cfg_v1";
const MIC_DEV_KEY = "cuecast_mic_device_id";

const DEFAULT_SCRIPT = `欢迎使用 CueCast 隐身提词器。
现在已经接入本地离线中英双语语音跟随。

点击上方「语音跟随」后，
你念到哪一句，提词器就会自动滚到哪一句。
停顿喝水或者脱稿发挥时，它会自动停下来等你。

按 Alt+Shift+R 随时开始或停止录屏，
按 Alt+T 快速显隐，按 Alt+P 切换鼠标穿透。`;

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

type AiCfg = {
  baseUrl: string;
  apiKey: string;
  model: string;
};

export function PrompterWindow() {
  const [text, setText] = useState<string>(() => {
    return localStorage.getItem(STORAGE_KEY) || DEFAULT_SCRIPT;
  });
  const [editing, setEditing] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [showAiPanel, setShowAiPanel] = useState(false);
  const [scrolling, setScrolling] = useState(false);
  const [scrollMode, setScrollMode] = useState<ScrollMode>("auto");
  const [activeLineIdx, setActiveLineIdx] = useState<number>(-1);
  const [speed, setSpeed] = useState(38);
  const [fontSize, setFontSize] = useState(22);
  const [clickThrough, setClickThrough] = useState(false);

  // Offline ASR Voice-Following state
  const [asrStatus, setAsrStatus] = useState<AsrModelStatus | null>(null);
  const [dlProgress, setDlProgress] = useState<AsrDownloadProgress | null>(null);
  const [voiceActive, setVoiceActive] = useState(false);
  const [lastHeard, setLastHeard] = useState("");
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [hotkeys, setHotkeys] = useState<HotkeyConfig>({
    toggle_recording: "Alt+Shift+R",
    toggle_prompter: "Alt+T",
    toggle_scroll: "Alt+Space",
    toggle_click_through: "Alt+P",
  });

  // AI Breath Cut settings
  const [aiCfg, setAiCfg] = useState<AiCfg>(() => {
    try {
      const saved = localStorage.getItem(AI_CFG_KEY);
      if (saved) return JSON.parse(saved) as AiCfg;
    } catch {
      // ignore
    }
    return {
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "",
      model: "deepseek-chat",
    };
  });
  const [aiBusy, setAiBusy] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const lineRefs = useRef<(HTMLDivElement | null)[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, text);
    if (voiceActive) {
      void invoke("update_voice_script", { script: text, startLine: null });
    }
  }, [text, voiceActive]);

  useEffect(() => {
    localStorage.setItem(AI_CFG_KEY, JSON.stringify(aiCfg));
  }, [aiCfg]);

  const lines = useMemo(() => text.split("\n"), [text]);

  const advanceToLine = useCallback((lineIndex: number) => {
    setActiveLineIdx(lineIndex);
    const el = lineRefs.current[lineIndex];
    if (el && scrollRef.current) {
      const targetTop = el.offsetTop - 28;
      scrollRef.current.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
    }
  }, []);

  const refreshAsrStatus = useCallback(async () => {
    try {
      const st = await invoke<AsrModelStatus>("get_asr_model_status");
      setAsrStatus(st);
      setVoiceActive(st.active);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void refreshAsrStatus();
    void invoke<ResolvedSettingsView>("get_app_settings")
      .then((res) => setHotkeys(res.settings.hotkeys))
      .catch(() => {});

    const unlistenHotkeys = listen<HotkeyConfig>("settings:hotkeys-updated", (ev) => {
      setHotkeys(ev.payload);
    });
    const unlistenModels = listen("settings:models-updated", () => {
      void refreshAsrStatus();
    });

    const unlistenScroll = listen("prompter:toggle-scroll", () => {
      setEditing(false);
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
        setTimeout(() => setDlProgress(null), 1500);
      }
    });
    const unlistenAsrErr = listen<string>("asr:error", (ev) => {
      setStatusNotice(ev.payload);
    });
    const unlistenRecState = listen<{ recording: boolean; autoScroll: boolean }>(
      "prompter:recording-state",
      (ev) => {
        if (ev.payload.recording && ev.payload.autoScroll && !voiceActive) {
          setEditing(false);
          setScrolling(true);
        } else if (!ev.payload.recording) {
          setScrolling(false);
        }
      }
    );

    return () => {
      void unlistenHotkeys.then((fn) => fn());
      void unlistenModels.then((fn) => fn());
      void unlistenScroll.then((fn) => fn());
      void unlistenClickThrough.then((fn) => fn());
      void unlistenVoiceWord.then((fn) => fn());
      void unlistenHeard.then((fn) => fn());
      void unlistenAsrActive.then((fn) => fn());
      void unlistenDl.then((fn) => fn());
      void unlistenAsrErr.then((fn) => fn());
      void unlistenRecState.then((fn) => fn());
    };
  }, [advanceToLine, refreshAsrStatus, voiceActive]);

  // Smooth auto-scroll animation loop (when in uniform auto mode)
  useEffect(() => {
    if (!scrolling || editing || voiceActive) return;
    let rafId = 0;
    let last = performance.now();

    const tick = (now: number) => {
      const dt = (now - last) / 1000;
      last = now;
      if (scrollRef.current) {
        scrollRef.current.scrollTop += speed * dt;
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [scrolling, editing, speed, voiceActive]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (editing || showAiPanel) return;
      if (e.code === "Space") {
        e.preventDefault();
        setScrolling((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editing, showAiPanel]);

  const handleToggleVoiceFollow = async () => {
    setStatusNotice(null);
    if (voiceActive) {
      await invoke("stop_voice_follow");
      setVoiceActive(false);
      setScrollMode("auto");
      return;
    }

    if (!asrStatus?.ready) {
      setStatusNotice("正在下载离线中英双语语音模型...");
      try {
        const updated = await invoke<AsrModelStatus>("download_asr_model");
        setAsrStatus(updated);
        setStatusNotice(null);
      } catch (e) {
        setStatusNotice(`模型下载失败: ${e}`);
        return;
      }
    }

    try {
      setEditing(false);
      setShowAiPanel(false);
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
      setStatusNotice(`启动语音跟随失败: ${e}`);
    }
  };

  const handleReset = () => {
    setScrolling(false);
    setActiveLineIdx(0);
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
      setText(localBreathCut(imported));
      setEditing(false);
      setStatusNotice(`已导入并自动断句：${file.name}`);
      setTimeout(() => setStatusNotice(null), 2600);
    } catch (err) {
      setStatusNotice(`导入失败: ${err}`);
    } finally {
      e.target.value = "";
    }
  };

  const handleLocalBreathCut = () => {
    setText((prev) => localBreathCut(prev));
    setStatusNotice("已按自然气口本地断句");
    setTimeout(() => setStatusNotice(null), 2000);
  };

  const handleAiBreathCut = async () => {
    setAiBusy(true);
    setStatusNotice(null);
    try {
      const res = await invoke<string>("ai_breath_cuts", {
        req: {
          base_url: aiCfg.baseUrl,
          api_key: aiCfg.apiKey,
          model: aiCfg.model,
          text,
        },
      });
      setText(res);
      setShowAiPanel(false);
      setEditing(false);
      setStatusNotice("AI 气口断句完成");
      setTimeout(() => setStatusNotice(null), 2200);
    } catch (err) {
      setStatusNotice(`AI 断句失败: ${err}`);
    } finally {
      setAiBusy(false);
    }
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

      {/* Top Drag & Control Bar */}
      <div
        data-tauri-drag-region
        className="flex items-center justify-between px-2.5 py-1.5 bg-[#111114] border-b border-white/[0.07] cursor-move"
      >
        <div data-tauri-drag-region className="flex items-center gap-1.5 text-xs text-zinc-300">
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
          {/* Offline Voice-Following Toggle */}
          <button
            disabled={Boolean(dlProgress)}
            onClick={() => void handleToggleVoiceFollow()}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
              voiceActive
                ? "bg-[#30a46c] hover:bg-[#38b679] text-white"
                : asrStatus?.ready
                ? "bg-white/[0.06] hover:bg-white/[0.12] text-emerald-300 border border-emerald-500/25"
                : "bg-white/[0.06] hover:bg-white/[0.12] text-amber-300 border border-amber-500/25"
            }`}
            title={
              asrStatus?.ready
                ? "开启本地离线中英双语语音跟随"
                : "首次使用需一键下载离线双语模型 (~85MB)"
            }
          >
            {dlProgress ? (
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
              : voiceActive
              ? "语音跟随中"
              : asrStatus?.ready
              ? "语音跟随"
              : "下语音模型"}
          </button>

          {/* Uniform Auto-Scroll */}
          <button
            onClick={() => {
              if (voiceActive) void invoke("stop_voice_follow");
              setScrollMode("auto");
              setScrolling((v) => !v);
            }}
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium bg-[#f4f4f5] hover:bg-white text-[#09090b] cursor-pointer"
            title="Alt+Space 切换匀速滚动"
          >
            {scrolling ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3 fill-current" />}
            {scrolling ? "暂停" : "滚动"}
          </button>

          <button
            onClick={() => {
              setShowAiPanel(false);
              setEditing((v) => !v);
            }}
            className="rounded-md px-2 py-0.5 text-[11px] bg-white/[0.08] hover:bg-white/[0.14] text-zinc-200 cursor-pointer"
          >
            {editing ? "完成" : "改稿"}
          </button>

          <button
            onClick={() => setShowTools((v) => !v)}
            className={`rounded-md p-1 cursor-pointer ${
              showTools || showAiPanel
                ? "bg-white/15 text-white"
                : "text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100"
            }`}
            title="工具"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
          </button>

          <button
            onClick={() => void invoke("hide_prompter")}
            className="rounded p-1 text-zinc-400 hover:bg-red-500/20 hover:text-red-300 cursor-pointer"
            title="Alt+T 隐藏"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Collapsible Secondary Tools Bar (zero native <input type="range">!) */}
      {showTools && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.07] bg-[#111114] px-3 py-1.5 text-[11px] text-zinc-300">
          <div className="flex items-center gap-1.5">
            <button
              onClick={handleReset}
              className="inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-2 py-0.5 hover:bg-white/[0.12] transition-colors cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              回顶
            </button>
            <button
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-2 py-0.5 hover:bg-white/[0.12] transition-colors cursor-pointer"
            >
              <FileUp className="w-3 h-3" />
              导入稿件
            </button>
            <button
              onClick={handleLocalBreathCut}
              className="inline-flex items-center gap-1 rounded-md bg-white/[0.06] px-2 py-0.5 hover:bg-white/[0.12] transition-colors cursor-pointer"
            >
              <Scissors className="w-3 h-3" />
              本地断句
            </button>
            <button
              onClick={() => setShowAiPanel((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 transition-colors cursor-pointer ${
                showAiPanel
                  ? "bg-[#5e6ad2] text-white"
                  : "bg-white/[0.06] text-indigo-300 hover:bg-white/[0.12]"
              }`}
            >
              <Sparkles className="w-3 h-3" />
              AI 断句
            </button>
          </div>
          <div className="flex items-center gap-3.5">
            {/* Custom Precision Hairline Slider: Font Size */}
            <div className="flex items-center gap-2 text-zinc-400">
              <span className="text-[10px]">字号</span>
              <div className="relative flex h-4 w-16 items-center">
                <input
                  type="range"
                  min={15}
                  max={36}
                  value={fontSize}
                  onChange={(e) => setFontSize(Number(e.target.value))}
                  className="absolute inset-0 z-10 h-full w-full opacity-0 cursor-pointer"
                />
                <div className="h-[3px] w-full overflow-hidden rounded-full bg-white/15">
                  <div
                    className="h-full rounded-full bg-[#5e6ad2]"
                    style={{ width: `${((fontSize - 15) / (36 - 15)) * 100}%` }}
                  />
                </div>
                <div
                  className="pointer-events-none absolute h-2.5 w-2.5 rounded-full bg-white shadow"
                  style={{ left: `calc(${((fontSize - 15) / (36 - 15)) * 100}% - 5px)` }}
                />
              </div>
              <span className="w-5 font-mono text-[10px] text-zinc-300 tabular-nums">
                {fontSize}
              </span>
            </div>

            {/* Custom Precision Hairline Slider: Scroll Speed */}
            {!voiceActive && (
              <div className="flex items-center gap-2 text-zinc-400">
                <span className="text-[10px]">语速</span>
                <div className="relative flex h-4 w-16 items-center">
                  <input
                    type="range"
                    min={12}
                    max={100}
                    value={speed}
                    onChange={(e) => setSpeed(Number(e.target.value))}
                    className="absolute inset-0 z-10 h-full w-full opacity-0 cursor-pointer"
                  />
                  <div className="h-[3px] w-full overflow-hidden rounded-full bg-white/15">
                    <div
                      className="h-full rounded-full bg-[#5e6ad2]"
                      style={{ width: `${((speed - 12) / (100 - 12)) * 100}%` }}
                    />
                  </div>
                  <div
                    className="pointer-events-none absolute h-2.5 w-2.5 rounded-full bg-white shadow"
                    style={{ left: `calc(${((speed - 12) / (100 - 12)) * 100}% - 5px)` }}
                  />
                </div>
                <span className="w-5 font-mono text-[10px] text-zinc-300 tabular-nums">
                  {speed}
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Download Progress / Notice Banner */}
      {(dlProgress || statusNotice) && (
        <div className="flex items-center justify-between border-b border-white/[0.07] bg-[#16161a] px-3 py-1 text-[11px] text-indigo-200">
          <span className="truncate">
            {dlProgress
              ? `${dlProgress.stage} (${dlProgress.downloaded_mb.toFixed(1)} MB · ${dlProgress.percent}%)`
              : statusNotice}
          </span>
        </div>
      )}

      {/* Optional AI Breath Cuts Config Drawer */}
      {showAiPanel ? (
        <div className="flex-1 overflow-y-auto bg-[#0a0a0c] p-3 space-y-2.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-medium text-zinc-200">
              AI 气口断句（DeepSeek / OpenAI / Ollama）
            </span>
            <button
              onClick={() => setShowAiPanel(false)}
              className="text-zinc-400 hover:text-zinc-100 cursor-pointer"
            >
              返回提词
            </button>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <input
              value={aiCfg.baseUrl}
              onChange={(e) => setAiCfg((c) => ({ ...c, baseUrl: e.target.value }))}
              placeholder="Base URL"
              className="rounded-lg border border-white/12 bg-[#111114] px-2.5 py-1.5 text-[11px] text-zinc-100 focus:border-[#5e6ad2] focus:outline-none select-text"
            />
            <input
              type="password"
              value={aiCfg.apiKey}
              onChange={(e) => setAiCfg((c) => ({ ...c, apiKey: e.target.value }))}
              placeholder="API Key (Ollama 可空)"
              className="rounded-lg border border-white/12 bg-[#111114] px-2.5 py-1.5 text-[11px] text-zinc-100 focus:border-[#5e6ad2] focus:outline-none select-text"
            />
            <input
              value={aiCfg.model}
              onChange={(e) => setAiCfg((c) => ({ ...c, model: e.target.value }))}
              placeholder="模型名 (如 deepseek-chat)"
              className="rounded-lg border border-white/12 bg-[#111114] px-2.5 py-1.5 text-[11px] text-zinc-100 focus:border-[#5e6ad2] focus:outline-none select-text"
            />
          </div>
          <div className="flex items-center gap-2">
            <button
              disabled={aiBusy}
              onClick={() => void handleAiBreathCut()}
              className="inline-flex items-center gap-1 rounded-lg bg-[#f4f4f5] px-3 py-1 text-xs font-semibold text-[#09090b] hover:bg-white disabled:opacity-50 cursor-pointer"
            >
              {aiBusy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
              {aiBusy ? "AI 断句中..." : "开始断句"}
            </button>
            <button
              onClick={handleLocalBreathCut}
              className="rounded-lg border border-white/12 bg-white/[0.05] px-2.5 py-1 text-xs text-zinc-200 hover:bg-white/[0.1] cursor-pointer"
            >
              零 API 本地断句
            </button>
          </div>
        </div>
      ) : (
        /* Main Script Reading / Editing Area */
        <div className="relative flex-1 overflow-hidden">
          {!editing && (
            <div className="pointer-events-none absolute inset-x-0 top-5 h-9 border-y border-white/[0.08] bg-white/[0.03]" />
          )}

          {editing ? (
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="粘贴你的口播稿件，或点上方导入 PPTX 演讲备注..."
              className="h-full w-full resize-none bg-[#0a0a0c] p-3 text-sm text-zinc-100 focus:outline-none select-text"
            />
          ) : (
            <div
              ref={scrollRef}
              className="cc-prompter-mask h-full overflow-y-auto px-5 py-5 text-center leading-relaxed"
              style={{ fontSize: `${fontSize}px` }}
            >
              <div className="pb-28 font-medium tracking-wide text-zinc-100 space-y-1">
                {lines.map((line, lineIdx) => {
                  const isActive = lineIdx === activeLineIdx;
                  const isPast = activeLineIdx >= 0 && lineIdx < activeLineIdx;
                  return (
                    <div
                      key={lineIdx}
                      ref={(el) => {
                        lineRefs.current[lineIdx] = el;
                      }}
                      onClick={() => {
                        setActiveLineIdx(lineIdx);
                        if (voiceActive) {
                          void invoke("jump_voice_cursor", { lineIndex: lineIdx });
                        }
                      }}
                      className={`min-h-[1.2em] cursor-pointer rounded px-1 transition-colors ${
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
          )}
        </div>
      )}

      {/* Footer: live ASR heard preview + shortcuts */}
      <div className="flex items-center justify-between border-t border-zinc-800/80 bg-zinc-900/70 px-3 py-1 text-[10px] text-zinc-400">
        <span className="truncate max-w-[68%]">
          {voiceActive
            ? lastHeard
              ? `🎙 识别中：${lastHeard}`
              : "🎙 本地离线语音跟随已就绪（点击任意行可手动定位）"
            : `${hotkeys.toggle_prompter} 显隐 · ${hotkeys.toggle_scroll} 滚动 · ${hotkeys.toggle_click_through} 穿透 · ${hotkeys.toggle_recording} 录屏`}
        </span>
        <span className={voiceActive ? "text-emerald-400 font-medium" : "text-zinc-500"}>
          {scrollMode === "voice" && voiceActive ? "离线语音跟随" : "匀速模式"}
        </span>
      </div>
    </div>
  );
}
