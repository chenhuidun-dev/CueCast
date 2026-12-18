import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowLeft,
  Download,
  FolderOpen,
  Layers,
  Loader2,
  Moon,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Scissors,
  SkipBack,
  SkipForward,
  Sun,
  Trash2,
  Wand2,
  X,
  ZoomIn,
} from "lucide-react";
import { AspectIcon, UiSegmented, UiSlider, WindowControls } from "./ui/UiControls";
import { EditorInspector, type InspectorSection } from "./EditorInspector";
import {
  ExportModal,
  type ExportFps,
  type ExportRes,
  type ExportSummaryInfo,
} from "./ExportModal";
import { RawTracksModal } from "./RawTracksModal";
import {
  evaluateCameraAtTime,
  generateAutoZoomSegments,
  type ZoomSegment,
} from "../core/autoZoom";
import {
  CompositorCache,
  DEFAULT_EDITOR_STYLE,
  renderCompositeFrame,
  type DrawableMedia,
  type EditorStyleConfig,
  type FrameOverlays,
} from "../core/compositor";
import { extractEmbeddedAudioMono16k } from "../core/embeddedAudio";
import { DualTrackPreviewAudio } from "../core/previewAudio";
import { requestProjectThumbnail } from "../core/thumbnailQueue";
import {
  buildKeptSegments,
  detectSilenceCuts,
  generateSrtFromScript,
  mapSourceToEditedMs,
  mergeTimeRanges,
  totalCutDurationMs,
  type TimeRange,
} from "../core/silenceCut";
import {
  DEFAULT_SUBTITLE_BURN_CONFIG,
  findActiveKeystroke,
  findActiveSubtitleCue,
  parseSrt,
  type SubtitleBurnConfig,
  type SubtitleCue,
} from "../core/subtitles";
import type { ThemeMode } from "../core/theme";
import { parsePcm16Wav, type DecodedPcmWav } from "../core/wavMix";
import type {
  AspectRatioPreset,
  AsrDownloadProgress,
  AsrModelStatus,
  KeystrokeEvent,
  MouseEventItem,
  ProjectManifest,
  TranscribeSrtResult,
  WavMetadata,
} from "../types";
import type {
  StudioExportInbound,
  StudioExportMessage,
  StudioExportRequest,
} from "../workers/studioExportWorker";

type EditorViewProps = {
  project: ProjectManifest;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onBack: () => void;
  onProjectUpdated: (updated: ProjectManifest) => void;
};

function fmtTime(sec: number): string {
  const safe = Math.max(0, sec);
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60)
    .toString()
    .padStart(2, "0");
  const s = Math.floor(safe % 60)
    .toString()
    .padStart(2, "0");
  const d = Math.floor((safe % 1) * 10);
  return h > 0 ? `${h}:${m}:${s}` : `${m}:${s}.${d}`;
}

async function fetchLocalBinary(path: string): Promise<ArrayBuffer> {
  const resp = await fetch(convertFileSrc(path));
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} loading ${path}`);
  }
  return resp.arrayBuffer();
}

export function EditorView({
  project,
  theme,
  onToggleTheme,
  onBack,
  onProjectUpdated,
}: EditorViewProps) {
  const [mouseEvents, setMouseEvents] = useState<MouseEventItem[]>([]);
  const [keystrokes, setKeystrokes] = useState<KeystrokeEvent[]>([]);
  const [zoomSegments, setZoomSegments] = useState<ZoomSegment[]>([]);
  const [selectedSegId, setSelectedSegId] = useState<string | null>(null);
  const [style, setStyle] = useState<EditorStyleConfig>(DEFAULT_EDITOR_STYLE);
  const [inspectorSection, setInspectorSection] = useState<InspectorSection>("canvas");
  const [showExportModal, setShowExportModal] = useState(false);
  const [showRawTracksModal, setShowRawTracksModal] = useState(false);

  // Free Clip Trimming, Mouse-Drag Cut Selection, Click-to-Cancel Cuts & Burn-in Subtitles
  const [trimStartMs, setTrimStartMs] = useState<number>(0);
  const [trimEndMs, setTrimEndMs] = useState<number | null>(null);
  const [manualCuts, setManualCuts] = useState<TimeRange[]>([]);
  const [excludedSilenceKeys, setExcludedSilenceKeys] = useState<string[]>([]);
  const [cutSelectMode, setCutSelectMode] = useState(false);
  const [dragCutRange, setDragCutRange] = useState<TimeRange | null>(null);
  const dragCutAnchorRef = useRef<number | null>(null);
  const [subtitleCues, setSubtitleCues] = useState<SubtitleCue[]>([]);
  const [subtitleConfig, setSubtitleConfig] = useState<SubtitleBurnConfig>(
    DEFAULT_SUBTITLE_BURN_CONFIG
  );
  const [bgImageEl, setBgImageEl] = useState<HTMLImageElement | null>(null);
  const dragZoomRef = useRef<{
    id: string;
    mode: "move" | "resize-left" | "resize-right";
    startClientX: number;
    origStartMs: number;
    origEndMs: number;
  } | null>(null);
  const ignoreTimelineClickRef = useRef(false);

  // Playback state
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  const [durationSec, setDurationSec] = useState(Math.max(0.5, project.duration_ms / 1000));
  const [sourceDims, setSourceDims] = useState({
    width: project.crop_rect?.width ?? project.bounds.width,
    height: project.crop_rect?.height ?? project.bounds.height,
  });
  const [liveZoom, setLiveZoom] = useState(1.0);
  const [audioLoading, setAudioLoading] = useState(
    Boolean(project.mic_path || project.system_audio_path)
  );

  // Silence Cut & Offline ASR Subtitles
  const [silenceCuts, setSilenceCuts] = useState<TimeRange[]>([]);
  const [silenceCutEnabled, setSilenceCutEnabled] = useState(false);
  const [silenceThresholdDb, setSilenceThresholdDb] = useState(-36);
  const [minSilenceMs, setMinSilenceMs] = useState(650);
  const [srtBusy, setSrtBusy] = useState(false);
  const [srtStage, setSrtStage] = useState("");
  const [srtResult, setSrtResult] = useState<{
    srtPath: string;
    txtPath: string;
    info: string;
  } | null>(null);
  const [srtError, setSrtError] = useState<string | null>(null);
  const [asrStatus, setAsrStatus] = useState<AsrModelStatus | null>(null);
  const [svDownloading, setSvDownloading] = useState(false);
  const [svProgress, setSvProgress] = useState<AsrDownloadProgress | null>(null);
  const micWavCacheRef = useRef<DecodedPcmWav | null>(null);
  const embeddedPcm16Ref = useRef<Uint8Array | null>(null);
  const [embeddedAudioBusy, setEmbeddedAudioBusy] = useState(false);
  const [hasAnalyzedAudio, setHasAnalyzedAudio] = useState(Boolean(project.mic_path));
  const metadataSyncedRef = useRef<string>("");
  const previewAudioRef = useRef<DualTrackPreviewAudio | null>(null);
  const skipLockUntilRef = useRef<number>(0);

  // Export state
  const [exportRes, setExportRes] = useState<ExportRes>("1080p");
  const [exportFps, setExportFps] = useState<ExportFps>(30);
  const [exportQuality, setExportQuality] = useState<"high" | "very-high">("high");
  const [exporting, setExporting] = useState(false);
  const [exportPercent, setExportPercent] = useState(0);
  const [exportStage, setExportStage] = useState("");
  const [exportError, setExportError] = useState<string | null>(null);
  const [cleanupNotice, setCleanupNotice] = useState<string | null>(null);
  const [exportSummary, setExportSummary] = useState<ExportSummaryInfo | null>(null);

  // Media & clock refs
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const screenVideoRef = useRef<HTMLVideoElement>(null);
  const cameraVideoRef = useRef<HTMLVideoElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const playheadNeedleRef = useRef<HTMLDivElement>(null);
  const compositorCacheRef = useRef<CompositorCache>(new CompositorCache());
  const lastScreenFrameRef = useRef<HTMLCanvasElement | null>(null);
  const lastScreenCaptureMsRef = useRef<number>(0);
  const svSeekCooldownUntilRef = useRef<number>(0);
  const thumbSavedRef = useRef<boolean>(Boolean(project.thumbnail_path));
  const rafIdRef = useRef<number>(0);
  const lastUiSyncRef = useRef<number>(0);
  const lastZoomUiRef = useRef<number>(1.0);
  const drawFrameRef = useRef<(now: number) => void>(() => {});

  const requestRedraw = useCallback(() => {
    if (rafIdRef.current === 0) {
      rafIdRef.current = requestAnimationFrame((now) => {
        rafIdRef.current = 0;
        drawFrameRef.current(now);
      });
    }
  }, []);

  const isPlayingRef = useRef(false);
  const playheadSecRef = useRef(0);
  const playAnchorPerfRef = useRef(0);
  const playAnchorMediaRef = useRef(0);
  const durationSecRef = useRef(durationSec);
  durationSecRef.current = durationSec;

  const styleRef = useRef(style);
  styleRef.current = style;
  const zoomSegsRef = useRef(zoomSegments);
  zoomSegsRef.current = zoomSegments;
  const mouseEventsRef = useRef(mouseEvents);
  mouseEventsRef.current = mouseEvents;
  const keystrokesRef = useRef(keystrokes);
  keystrokesRef.current = keystrokes;
  const subtitleCuesRef = useRef(subtitleCues);
  subtitleCuesRef.current = subtitleCues;
  const subtitleConfigRef = useRef(subtitleConfig);
  subtitleConfigRef.current = subtitleConfig;
  const bgImageRef = useRef<HTMLImageElement | null>(bgImageEl);
  bgImageRef.current = bgImageEl;

  const activeSilenceCuts = useMemo(
    () =>
      silenceCuts.filter(
        (c) => !excludedSilenceKeys.includes(`${Math.round(c.startMs)}_${Math.round(c.endMs)}`)
      ),
    [silenceCuts, excludedSilenceKeys]
  );

  const effectiveCuts = useMemo(() => {
    const totalMs = Math.round(durationSec * 1000);
    const all: TimeRange[] = [];
    for (const p of project.paused_ranges ?? []) {
      all.push({ startMs: p.start_ms, endMs: p.end_ms });
    }
    if (trimStartMs > 20) {
      all.push({ startMs: 0, endMs: trimStartMs });
    }
    if (trimEndMs !== null && trimEndMs < totalMs - 20) {
      all.push({ startMs: trimEndMs, endMs: totalMs });
    }
    if (silenceCutEnabled) {
      all.push(...activeSilenceCuts);
    }
    all.push(...manualCuts);
    return mergeTimeRanges(all, totalMs);
  }, [
    durationSec,
    project.paused_ranges,
    trimStartMs,
    trimEndMs,
    silenceCutEnabled,
    activeSilenceCuts,
    manualCuts,
  ]);

  const activeCutsRef = useRef<TimeRange[]>([]);
  activeCutsRef.current = effectiveCuts;
  const cropRectRef = useRef(project.crop_rect ?? null);
  cropRectRef.current = project.crop_rect ?? null;

  const previewDims = useMemo(() => {
    if (style.aspectRatio === "9:16") return { width: 720, height: 1280 };
    if (style.aspectRatio === "1:1") return { width: 900, height: 900 };
    return { width: 1280, height: 720 };
  }, [style.aspectRatio]);

  const hasSeparateAudio = Boolean(project.mic_path || project.system_audio_path);
  const screenSrc = useMemo(() => convertFileSrc(project.screen_path), [project.screen_path]);
  const cameraSrc = useMemo(
    () => (project.camera_path ? convertFileSrc(project.camera_path) : null),
    [project.camera_path]
  );

  const snapshotCurrentScreenFrame = useCallback((sv: HTMLVideoElement) => {
    if (sv.readyState < 2 || sv.videoWidth <= 0 || sv.videoHeight <= 0) return;
    let buf = lastScreenFrameRef.current;
    if (!buf) {
      buf = document.createElement("canvas");
      lastScreenFrameRef.current = buf;
    }
    if (buf.width !== sv.videoWidth || buf.height !== sv.videoHeight) {
      buf.width = sv.videoWidth;
      buf.height = sv.videoHeight;
    }
    const bctx = buf.getContext("2d", { alpha: false });
    if (bctx) bctx.drawImage(sv, 0, 0);
  }, []);

  useEffect(() => {
    lastScreenFrameRef.current = null;
    embeddedPcm16Ref.current = null;
    setHasAnalyzedAudio(Boolean(project.mic_path));
    setTrimStartMs(0);
    setTrimEndMs(null);
    setManualCuts([]);
    setExcludedSilenceKeys([]);
    setCutSelectMode(false);
    setDragCutRange(null);
    dragCutAnchorRef.current = null;
    playheadSecRef.current = 0;
    setCurrentTimeSec(0);

    const loadExistingSrt = async () => {
      const sep = project.project_dir.includes("\\") ? "\\" : "/";
      for (const fname of ["subtitles_asr.srt", "subtitles_script.srt"]) {
        try {
          const text = await invoke<string | null>("read_text_file_if_exists", {
            path: `${project.project_dir}${sep}${fname}`,
          });
          if (text && text.trim()) {
            const parsed = parseSrt(text);
            if (parsed.length > 0) {
              setSubtitleCues(parsed);
              return;
            }
          }
        } catch {
          // ignore
        }
      }
      setSubtitleCues([]);
    };
    void loadExistingSrt();
  }, [project.screen_path, project.mic_path, project.project_dir]);

  useEffect(() => {
    if (!style.bgImagePath) {
      setBgImageEl(null);
      return;
    }
    let cancelled = false;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (!cancelled) setBgImageEl(img);
    };
    img.onerror = () => {
      if (!cancelled) setBgImageEl(null);
    };
    img.src = convertFileSrc(style.bgImagePath);
    return () => {
      cancelled = true;
    };
  }, [style.bgImagePath]);

  useEffect(() => {
    const clientXToMs = (clientX: number): number | null => {
      const tl = timelineRef.current;
      if (!tl) return null;
      const rect = tl.getBoundingClientRect();
      if (rect.width <= 0) return null;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return Math.round(ratio * Math.max(500, durationSecRef.current * 1000));
    };

    const onMove = (e: MouseEvent) => {
      // 1. Mouse-drag range selection for deleting a clip segment (A -> B)
      if (dragCutAnchorRef.current !== null) {
        const curMs = clientXToMs(e.clientX);
        if (curMs !== null) {
          const a = dragCutAnchorRef.current;
          if (Math.abs(curMs - a) > 40) {
            ignoreTimelineClickRef.current = true;
          }
          setDragCutRange({ startMs: Math.min(a, curMs), endMs: Math.max(a, curMs) });
        }
        return;
      }

      // 2. Dragging / edge-resizing purple zoom blocks
      const drag = dragZoomRef.current;
      const tl = timelineRef.current;
      if (!drag || !tl) return;
      const rect = tl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const totalMs = Math.max(500, Math.round(durationSecRef.current * 1000));
      const deltaMs = Math.round(((e.clientX - drag.startClientX) / rect.width) * totalMs);
      if (Math.abs(e.clientX - drag.startClientX) > 3) {
        ignoreTimelineClickRef.current = true;
      }

      setZoomSegments((prev) =>
        prev.map((seg) => {
          if (seg.id !== drag.id) return seg;
          const minDur = 500;
          if (drag.mode === "move") {
            const dur = drag.origEndMs - drag.origStartMs;
            const nextStart = Math.max(0, Math.min(totalMs - dur, drag.origStartMs + deltaMs));
            return { ...seg, startMs: nextStart, endMs: nextStart + dur };
          }
          if (drag.mode === "resize-left") {
            const nextStart = Math.max(
              0,
              Math.min(drag.origEndMs - minDur, drag.origStartMs + deltaMs)
            );
            return { ...seg, startMs: nextStart };
          }
          const nextEnd = Math.min(
            totalMs,
            Math.max(drag.origStartMs + minDur, drag.origEndMs + deltaMs)
          );
          return { ...seg, endMs: nextEnd };
        })
      );
    };
    const onUp = (e: MouseEvent) => {
      if (dragCutAnchorRef.current !== null) {
        const a = dragCutAnchorRef.current;
        const b = clientXToMs(e.clientX) ?? a;
        dragCutAnchorRef.current = null;
        setDragCutRange(null);
        const s = Math.min(a, b);
        const end = Math.max(a, b);
        if (end - s >= 120) {
          setManualCuts((prev) => mergeTimeRanges([...prev, { startMs: s, endMs: end }]));
        }
        setTimeout(() => {
          ignoreTimelineClickRef.current = false;
        }, 40);
      }

      if (dragZoomRef.current) {
        dragZoomRef.current = null;
        setZoomSegments((prev) => [...prev].sort((a, b) => a.startMs - b.startMs));
        setTimeout(() => {
          ignoreTimelineClickRef.current = false;
        }, 40);
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  useEffect(() => {
    void invoke<AsrModelStatus>("get_asr_model_status")
      .then((st) => {
        setAsrStatus(st);
        setSvDownloading(st.sensevoice_downloading);
      })
      .catch(() => {});

    const unlisten = listen<AsrDownloadProgress>("asr:download-progress", (ev) => {
      if (ev.payload.model_kind === "sensevoice") {
        setSvProgress(ev.payload);
      }
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  const handleDownloadSenseVoice = async () => {
    if (svDownloading) return;
    setSrtError(null);
    setSvDownloading(true);
    setSvProgress({
      percent: 1,
      downloaded_mb: 0,
      total_mb: 228,
      stage: "准备下载 SenseVoice-Small 高精度带标点字幕模型...",
      model_kind: "sensevoice",
    });
    try {
      const updated = await invoke<AsrModelStatus>("download_sensevoice_model");
      setAsrStatus(updated);
      setSvProgress(null);
    } catch (e) {
      setSrtError(`下载 SenseVoice 模型失败：${e}`);
    } finally {
      setSvDownloading(false);
    }
  };

  const ensureEmbeddedAudioExtracted = useCallback(async (): Promise<Uint8Array | null> => {
    if (embeddedPcm16Ref.current && micWavCacheRef.current) {
      return embeddedPcm16Ref.current;
    }
    setEmbeddedAudioBusy(true);
    try {
      const extracted = await extractEmbeddedAudioMono16k(screenSrc);
      if (!extracted) return null;
      micWavCacheRef.current = extracted.pcmWav;
      embeddedPcm16Ref.current = extracted.pcm16Bytes;
      setHasAnalyzedAudio(true);
      setSilenceCuts(
        detectSilenceCuts(extracted.pcmWav, {
          thresholdDb: silenceThresholdDb,
          minSilenceMs,
        })
      );
      return extracted.pcm16Bytes;
    } finally {
      setEmbeddedAudioBusy(false);
    }
  }, [screenSrc, silenceThresholdDb, minSilenceMs]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const resp = await fetch(convertFileSrc(project.mouse_events_path));
        if (!resp.ok) throw new Error("fetch mouse_events failed");
        const text = await resp.text();
        let evs: MouseEventItem[] = [];
        let keys: KeystrokeEvent[] = [];

        const trimmed = text.trim();
        if (project.mouse_events_path.endsWith(".ndjson") || (trimmed.includes("\n") && !trimmed.startsWith('{"bounds"') && !trimmed.startsWith('{"events"'))) {
          // Streaming NDJSON format (24h+ recordings)
          const lines = trimmed.split("\n");
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const obj = JSON.parse(line);
              if (obj.type === "meta") continue;
              if (obj.type === "key") {
                keys.push({ t_ms: obj.t_ms, label: obj.label, keys: obj.keys ?? [] });
              } else if (typeof obj.t_ms === "number" && typeof obj.kind === "string") {
                evs.push(obj as MouseEventItem);
              }
            } catch {
              // ignore partial trailing line on abrupt power loss
            }
          }
        } else {
          // Legacy single JSON format (backward compatible)
          const parsed = JSON.parse(trimmed) as {
            events?: MouseEventItem[];
            keystrokes?: KeystrokeEvent[];
          };
          evs = parsed.events ?? [];
          keys = parsed.keystrokes ?? [];
        }

        if (!cancelled) {
          setMouseEvents(evs);
          setKeystrokes(keys);
          const autoSegs = generateAutoZoomSegments(
            evs,
            Math.max(project.duration_ms, Math.round(durationSecRef.current * 1000))
          );
          setZoomSegments(autoSegs);
        }
      } catch {
        if (!cancelled) {
          setMouseEvents([]);
          setKeystrokes([]);
          setZoomSegments([]);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [project.mouse_events_path, project.duration_ms]);

  useEffect(() => {
    const audioEngine = new DualTrackPreviewAudio();
    previewAudioRef.current = audioEngine;
    let cancelled = false;

    const loadAudio = async () => {
      if (!project.mic_path && !project.system_audio_path) {
        setAudioLoading(false);
        return;
      }
      setAudioLoading(true);

      const inspectOpt = async (path: string | null): Promise<WavMetadata | null> => {
        if (!path) return null;
        try {
          return await invoke<WavMetadata>("inspect_wav_info", { path });
        } catch {
          return null;
        }
      };

      const [micMeta, sysMeta] = await Promise.all([
        inspectOpt(project.mic_path),
        inspectOpt(project.system_audio_path),
      ]);
      if (cancelled) return;

      const totalWavBytes = (micMeta?.file_size_bytes ?? 0) + (sysMeta?.file_size_bytes ?? 0);
      const anyRf64 = Boolean(micMeta?.is_rf64 || sysMeta?.is_rf64);
      // Threshold = 150 MB (~15 minutes): short tracks use instant in-memory AudioBuffer,
      // multi-hour/24h+ tracks automatically stream via MediaElementAudioSourceNode (< 20 MB RAM)!
      const useStreamingPreview = totalWavBytes >= 150 * 1024 * 1024 || anyRf64;

      if (useStreamingPreview) {
        micWavCacheRef.current = null;
        audioEngine.loadStreaming(
          project.mic_path ? convertFileSrc(project.mic_path) : null,
          project.system_audio_path ? convertFileSrc(project.system_audio_path) : null
        );
      } else {
        const readWav = async (path: string | null): Promise<DecodedPcmWav | null> => {
          if (!path) return null;
          try {
            const buf = await fetchLocalBinary(path);
            return parsePcm16Wav(buf);
          } catch {
            return null;
          }
        };
        const [micWav, sysWav] = await Promise.all([
          readWav(project.mic_path),
          readWav(project.system_audio_path),
        ]);
        if (cancelled) return;
        micWavCacheRef.current = micWav;
        audioEngine.load(micWav, sysWav);
      }

      audioEngine.setGains(styleRef.current.micGain, styleRef.current.systemGain);
      setAudioLoading(false);

      const audioDur = Math.max(micMeta?.duration_sec ?? 0, sysMeta?.duration_sec ?? 0);
      if (audioDur > 0) setDurationSec((prev) => Math.max(prev, audioDur));

      // Streaming Rust silence detection (handles 24h+ / RF64 WAVs in < 2 MB RAM!)
      if (project.mic_path) {
        try {
          const rustCuts = await invoke<TimeRange[]>("detect_silence_wav", {
            path: project.mic_path,
            thresholdDb: silenceThresholdDb,
            minSilenceMs,
            paddingMs: 140,
          });
          if (!cancelled) setSilenceCuts(rustCuts);
        } catch {
          if (!cancelled) setSilenceCuts([]);
        }
      } else {
        setSilenceCuts([]);
      }
    };

    void loadAudio();
    return () => {
      cancelled = true;
      audioEngine.dispose();
      previewAudioRef.current = null;
    };
  }, [project.mic_path, project.system_audio_path]);

  useEffect(() => {
    let cancelled = false;
    if (project.mic_path) {
      void invoke<TimeRange[]>("detect_silence_wav", {
        path: project.mic_path,
        thresholdDb: silenceThresholdDb,
        minSilenceMs,
        paddingMs: 140,
      })
        .then((cuts) => {
          if (!cancelled) setSilenceCuts(cuts);
        })
        .catch(() => {});
    } else if (micWavCacheRef.current) {
      setSilenceCuts(
        detectSilenceCuts(micWavCacheRef.current, {
          thresholdDb: silenceThresholdDb,
          minSilenceMs,
        })
      );
    }
    return () => {
      cancelled = true;
    };
  }, [project.mic_path, silenceThresholdDb, minSilenceMs]);

  useEffect(() => {
    previewAudioRef.current?.setGains(style.micGain, style.systemGain);
  }, [style.micGain, style.systemGain]);

  const syncScreenVideo = useCallback(
    (tSec: number, playState?: boolean, forceSeek = false) => {
      const sv = screenVideoRef.current;
      if (!sv || sv.readyState < 1) return;
      const svDur = Number.isFinite(sv.duration) && sv.duration > 0 ? sv.duration : 0;
      const withinScreen = svDur > 0 && tSec < svDur - 0.04;
      const target = svDur > 0 ? Math.min(Math.max(0, tSec), Math.max(0, svDur - 0.02)) : 0;

      const now = performance.now();
      const drift = Math.abs(sv.currentTime - target);
      if (forceSeek || (!sv.seeking && now >= svSeekCooldownUntilRef.current && drift > 0.55)) {
        snapshotCurrentScreenFrame(sv);
        svSeekCooldownUntilRef.current = now + 850;
        sv.currentTime = target;
      }

      if (playState === true) {
        if (withinScreen) {
          if (sv.paused) void sv.play().catch(() => {});
        } else if (!sv.paused) {
          snapshotCurrentScreenFrame(sv);
          sv.pause();
        }
      } else if (playState === false && !sv.paused) {
        snapshotCurrentScreenFrame(sv);
        sv.pause();
      }
    },
    [snapshotCurrentScreenFrame]
  );

  const syncCameraVideo = useCallback(
    (tSec: number, playState?: boolean, forceSeek = false) => {
      const cv = cameraVideoRef.current;
      if (!cv || cv.readyState < 1) return;
      const targetTime = Math.max(0, tSec - project.camera_offset_ms / 1000);
      const cvDur = Number.isFinite(cv.duration) && cv.duration > 0 ? cv.duration : 0;
      const withinCam = cvDur > 0 && targetTime < cvDur - 0.04;
      const clamped = cvDur > 0 ? Math.max(0, Math.min(cvDur - 0.02, targetTime)) : targetTime;
      if (forceSeek || (!cv.seeking && Math.abs(cv.currentTime - clamped) > 0.35)) {
        cv.currentTime = clamped;
      }
      if (playState === true) {
        if (withinCam) {
          if (cv.paused) void cv.play().catch(() => {});
        } else if (!cv.paused) {
          cv.pause();
        }
      } else if (playState === false && !cv.paused) {
        cv.pause();
      }
    },
    [project.camera_offset_ms]
  );

  const stopPlayback = useCallback(() => {
    isPlayingRef.current = false;
    setIsPlaying(false);
    screenVideoRef.current?.pause();
    cameraVideoRef.current?.pause();
    previewAudioRef.current?.stop();
    setCurrentTimeSec(playheadSecRef.current);
    requestRedraw();
  }, [requestRedraw]);

  const startPlaybackFrom = useCallback(
    (rawStartSec: number) => {
      let startSec = rawStartSec;
      const maxDur = durationSecRef.current;
      if (startSec >= maxDur - 0.05) startSec = 0;
      if (activeCutsRef.current.length > 0) {
        const startMs = startSec * 1000;
        for (const cut of activeCutsRef.current) {
          if (startMs >= cut.startMs && startMs < cut.endMs) {
            startSec = Math.min(maxDur, cut.endMs / 1000);
            break;
          }
        }
      }
      playheadSecRef.current = startSec;
      playAnchorMediaRef.current = startSec;
      playAnchorPerfRef.current = performance.now();
      skipLockUntilRef.current = performance.now() + 260;
      isPlayingRef.current = true;
      setIsPlaying(true);
      setCurrentTimeSec(startSec);

      syncScreenVideo(startSec, true, true);
      syncCameraVideo(startSec, true, true);
      if (hasSeparateAudio) previewAudioRef.current?.playFrom(startSec);
      requestRedraw();
    },
    [hasSeparateAudio, syncScreenVideo, syncCameraVideo, requestRedraw]
  );

  const togglePlay = useCallback(() => {
    if (isPlayingRef.current) {
      stopPlayback();
    } else {
      startPlaybackFrom(playheadSecRef.current);
    }
  }, [stopPlayback, startPlaybackFrom]);

  const seekTo = useCallback(
    (sec: number) => {
      const clamped = Math.max(0, Math.min(durationSecRef.current, sec));
      playheadSecRef.current = clamped;
      playAnchorMediaRef.current = clamped;
      playAnchorPerfRef.current = performance.now();
      skipLockUntilRef.current = performance.now() + 260;

      if (playheadNeedleRef.current) {
        const pct = Math.min(100, Math.max(0, (clamped / Math.max(0.01, durationSecRef.current)) * 100));
        playheadNeedleRef.current.style.left = `${pct}%`;
      }

      const playing = isPlayingRef.current;
      syncScreenVideo(clamped, playing, true);
      syncCameraVideo(clamped, playing, true);
      if (playing && hasSeparateAudio) previewAudioRef.current?.playFrom(clamped);
      setCurrentTimeSec(clamped);
      requestRedraw();
    },
    [hasSeparateAudio, syncScreenVideo, syncCameraVideo, requestRedraw]
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }
      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePlay]);

  // Dirty-driven canvas render loop: 60fps when playing, 0fps (0% CPU/GPU) when paused & idle!
  useEffect(() => {
    drawFrameRef.current = (now: number) => {
      const canvas = canvasRef.current;
      const sv = screenVideoRef.current;
      const cv = cameraVideoRef.current;
      const playing = isPlayingRef.current;

      if (playing) {
        let tSec = playAnchorMediaRef.current + (now - playAnchorPerfRef.current) / 1000;

        if (activeCutsRef.current.length > 0 && now >= skipLockUntilRef.current) {
          const curMs = tSec * 1000;
          for (const cut of activeCutsRef.current) {
            if (curMs >= cut.startMs && curMs < cut.endMs - 30) {
              const nextSec = Math.min(durationSecRef.current, cut.endMs / 1000);
              tSec = nextSec;
              playAnchorMediaRef.current = nextSec;
              playAnchorPerfRef.current = now;
              skipLockUntilRef.current = now + 320;
              syncScreenVideo(nextSec, true, true);
              syncCameraVideo(nextSec, true, true);
              if (hasSeparateAudio) previewAudioRef.current?.playFrom(nextSec);
              break;
            }
          }
        }

        if (tSec >= durationSecRef.current) {
          playheadSecRef.current = durationSecRef.current;
          setCurrentTimeSec(durationSecRef.current);
          stopPlayback();
        } else {
          playheadSecRef.current = tSec;
        }
      }

      const tSec = playheadSecRef.current;

      // Update playhead needle at 60fps directly in DOM (zero React re-renders!)
      if (playheadNeedleRef.current) {
        const pct = Math.min(100, Math.max(0, (tSec / Math.max(0.01, durationSecRef.current)) * 100));
        playheadNeedleRef.current.style.left = `${pct}%`;
      }

      if (canvas && sv) {
        const ctx = canvas.getContext("2d", { alpha: false });
        if (ctx) {
          const camState = evaluateCameraAtTime(
            tSec * 1000,
            zoomSegsRef.current,
            mouseEventsRef.current
          );

          let screenDrawable: DrawableMedia | null = null;
          if (sv.readyState >= 2 && !sv.seeking && sv.videoWidth > 0 && sv.videoHeight > 0) {
            screenDrawable = {
              source: sv,
              width: sv.videoWidth,
              height: sv.videoHeight,
              crop: cropRectRef.current,
            };
            if (playing && now - lastScreenCaptureMsRef.current > 160) {
              lastScreenCaptureMsRef.current = now;
              snapshotCurrentScreenFrame(sv);
            }
          } else if (lastScreenFrameRef.current && lastScreenFrameRef.current.width > 0) {
            screenDrawable = {
              source: lastScreenFrameRef.current,
              width: lastScreenFrameRef.current.width,
              height: lastScreenFrameRef.current.height,
              crop: cropRectRef.current,
            };
          }

          const cameraDrawable: DrawableMedia | null =
            cv && cv.readyState >= 2 && cv.videoWidth > 0
              ? { source: cv, width: cv.videoWidth, height: cv.videoHeight }
              : null;

          const subCfg = subtitleConfigRef.current;
          const editedMs = mapSourceToEditedMs(tSec * 1000, activeCutsRef.current);
          const subLookupMs = subCfg.isEditedTimeline ? editedMs ?? tSec * 1000 : tSec * 1000;
          const activeSubtitle =
            subCfg.enabled && subtitleCuesRef.current.length > 0
              ? findActiveSubtitleCue(subtitleCuesRef.current, subLookupMs)
              : null;
          const activeKeystroke =
            styleRef.current.showKeystrokes && keystrokesRef.current.length > 0
              ? findActiveKeystroke(keystrokesRef.current, tSec * 1000)
              : null;
          const bgEl = bgImageRef.current;
          const overlays: FrameOverlays = {
            bgImage:
              bgEl && bgEl.naturalWidth > 0 && styleRef.current.bgImagePath
                ? {
                    source: bgEl,
                    width: bgEl.naturalWidth,
                    height: bgEl.naturalHeight,
                    key: styleRef.current.bgImagePath,
                  }
                : null,
            activeSubtitle,
            subtitleConfig: subCfg,
            activeKeystroke,
          };

          renderCompositeFrame(
            ctx,
            canvas.width,
            canvas.height,
            screenDrawable,
            cameraDrawable,
            camState,
            styleRef.current,
            compositorCacheRef.current,
            overlays
          );

          const roundedZoom = Math.round(camState.zoom * 100) / 100;
          if (!playing) {
            if (Math.abs(roundedZoom - lastZoomUiRef.current) >= 0.01) {
              lastZoomUiRef.current = roundedZoom;
              setLiveZoom(roundedZoom);
            }
          } else if (now - lastUiSyncRef.current >= 150) {
            lastUiSyncRef.current = now;
            setCurrentTimeSec(tSec);
            if (Math.abs(roundedZoom - lastZoomUiRef.current) >= 0.01) {
              lastZoomUiRef.current = roundedZoom;
              setLiveZoom(roundedZoom);
            }
            if (now >= skipLockUntilRef.current) {
              syncScreenVideo(tSec, true, false);
              syncCameraVideo(tSec, true, false);
            }
          }
        }
      }

      // Only continue animating while playing; paused idle = 0fps / 0% CPU!
      if (isPlayingRef.current) {
        requestRedraw();
      }
    };
  }, [hasSeparateAudio, stopPlayback, syncScreenVideo, syncCameraVideo, snapshotCurrentScreenFrame, requestRedraw]);

  // Redraw exactly 1 dirty frame whenever visual state changes while paused
  useEffect(() => {
    requestRedraw();
  }, [
    style,
    zoomSegments,
    mouseEvents,
    keystrokes,
    subtitleCues,
    subtitleConfig,
    bgImageEl,
    effectiveCuts,
    previewDims,
    durationSec,
    requestRedraw,
  ]);

  useEffect(() => {
    return () => {
      if (rafIdRef.current) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
    };
  }, []);

  const handleAddZoomAtPlayhead = () => {
    const durMs = Math.round(durationSec * 1000);
    const startMs = Math.max(0, Math.round(currentTimeSec * 1000) - 250);
    const endMs = Math.min(durMs, startMs + 2400);
    const evalNow = evaluateCameraAtTime(currentTimeSec * 1000, [], mouseEvents);

    const seg: ZoomSegment = {
      id: `zoom_custom_${Date.now()}`,
      startMs,
      endMs: Math.max(startMs + 600, endMs),
      targetX: evalNow.cursorVisible ? evalNow.cursorX : 0.5,
      targetY: evalNow.cursorVisible ? evalNow.cursorY : 0.5,
      scale: 1.7,
    };
    setZoomSegments((prev) => [...prev, seg].sort((a, b) => a.startMs - b.startMs));
    setSelectedSegId(seg.id);
  };

  const handleRegenerateZoom = () => {
    const segs = generateAutoZoomSegments(mouseEvents, Math.round(durationSec * 1000));
    setZoomSegments(segs);
    setSelectedSegId(segs[0]?.id ?? null);
  };

  const handleClearAllZoom = () => {
    setZoomSegments([]);
    setSelectedSegId(null);
  };

  const selectedSeg = zoomSegments.find((s) => s.id === selectedSegId) ?? null;

  const updateSelectedSeg = (patch: Partial<ZoomSegment>) => {
    if (!selectedSegId) return;
    setZoomSegments((prev) =>
      prev.map((s) => (s.id === selectedSegId ? { ...s, ...patch } : s))
    );
  };

  const deleteSelectedSeg = () => {
    if (!selectedSegId) return;
    setZoomSegments((prev) => prev.filter((s) => s.id !== selectedSegId));
    setSelectedSegId(null);
  };

  const handleTimelineMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (!cutSelectMode && !e.shiftKey) return;
    if (!timelineRef.current) return;
    const rect = timelineRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const startMs = Math.round(ratio * durationSec * 1000);
    dragCutAnchorRef.current = startMs;
    setDragCutRange({ startMs, endMs: startMs });
  };

  const handleTimelineClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (ignoreTimelineClickRef.current) return;
    if (!timelineRef.current) return;
    const rect = timelineRef.current.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seekTo(ratio * durationSec);
  };

  const handlePickWallpaper = async () => {
    try {
      const chosen = await invoke<string | null>("pick_image_file", {
        title: "选择自定义画布背景壁纸图 (PNG / JPG / WebP)",
      });
      if (chosen) setStyle((s) => ({ ...s, bgImagePath: chosen }));
    } catch {
      // ignore
    }
  };

  const handleImportExternalSrt = async () => {
    try {
      const chosen = await invoke<string | null>("pick_srt_file", {
        title: "选择要烧录的外部 .srt 字幕文件",
      });
      if (!chosen) return;
      const content = await invoke<string | null>("read_text_file_if_exists", { path: chosen });
      if (content) {
        const cues = parseSrt(content);
        setSubtitleCues(cues);
        if (cues.length > 0) setSubtitleConfig((c) => ({ ...c, enabled: true }));
      }
    } catch (e) {
      setSrtError(`导入外部 SRT 失败：${e}`);
    }
  };

  const handleExportMp4 = async () => {
    if (exporting) return;
    if (isPlayingRef.current) stopPlayback();

    setShowExportModal(true);
    setExporting(true);
    setExportError(null);
    setExportSummary(null);
    setCleanupNotice(null);
    setExportPercent(1);
    setExportStage("正在初始化硬件加速流式导出...");

    let streamId: number | null = null;
    try {
      const inspectOpt = async (path: string | null): Promise<WavMetadata | null> => {
        if (!path) return null;
        try {
          return await invoke<WavMetadata>("inspect_wav_info", { path });
        } catch {
          return null;
        }
      };

      const [micMeta, sysMeta] = await Promise.all([
        style.micGain > 0.01 ? inspectOpt(project.mic_path) : Promise.resolve(null),
        style.systemGain > 0.01 ? inspectOpt(project.system_audio_path) : Promise.resolve(null),
      ]);

      let outWidth = 1920;
      let outHeight = 1080;
      if (exportRes === "source") {
        outWidth = Math.max(2, Math.floor(sourceDims.width / 2) * 2);
        outHeight = Math.max(2, Math.floor(sourceDims.height / 2) * 2);
      } else {
        const shortSide = exportRes === "4k" ? 2160 : exportRes === "2k" ? 1440 : 1080;
        const longSide = exportRes === "4k" ? 3840 : exportRes === "2k" ? 2560 : 1920;
        if (style.aspectRatio === "9:16") {
          outWidth = shortSide;
          outHeight = longSide;
        } else if (style.aspectRatio === "1:1") {
          outWidth = shortSide;
          outHeight = shortSide;
        } else {
          outWidth = longSide;
          outHeight = shortSide;
        }
      }

      const ratioSlug = style.aspectRatio.replace(":", "x");
      const outFilename = `cuecast_${exportRes}_${ratioSlug}_${exportFps}fps.mp4`;
      streamId = await invoke<number>("export_stream_open", {
        projectDir: project.project_dir,
        filename: outFilename,
      });

      const worker = new Worker(
        new URL("../workers/studioExportWorker.ts", import.meta.url),
        { type: "module" }
      );

      const activeStreamId = streamId;
      const result = await new Promise<{
        frames: number;
        elapsedMs: number;
        hardwareMode: string;
        rendererMode: string;
        audioCodec: string | null;
        skippedRedraws: number;
        pipPartialRedraws: number;
      }>((resolve, reject) => {
        worker.onmessage = (ev: MessageEvent<StudioExportMessage>) => {
          const msg = ev.data;
          if (msg.type === "progress") {
            setExportPercent(msg.percent);
            setExportStage(msg.stage);
          } else if (msg.type === "chunk") {
            void invoke("export_stream_write", new Uint8Array(msg.buffer), {
              headers: {
                "x-stream-id": String(activeStreamId),
                "x-position": String(msg.position),
              },
            })
              .then(() => {
                worker.postMessage({
                  type: "chunk-ack",
                  chunkId: msg.chunkId,
                } satisfies StudioExportInbound);
              })
              .catch((err) => {
                worker.postMessage({
                  type: "chunk-ack",
                  chunkId: msg.chunkId,
                  error: String(err),
                } satisfies StudioExportInbound);
              });
          } else if (msg.type === "audio-chunk-req") {
            const wavPath = msg.track === "mic" ? project.mic_path : project.system_audio_path;
            if (!wavPath) {
              worker.postMessage({
                type: "audio-chunk-res",
                reqId: msg.reqId,
                buffer: null,
              } satisfies StudioExportInbound);
              return;
            }
            void invoke<ArrayBuffer>("read_wav_range", {
              path: wavPath,
              startFrame: msg.startFrame,
              frameCount: msg.frameCount,
            })
              .then((raw) => {
                const ab =
                  raw instanceof ArrayBuffer
                    ? raw
                    : new Uint8Array(raw as unknown as ArrayLike<number>).buffer;
                worker.postMessage(
                  {
                    type: "audio-chunk-res",
                    reqId: msg.reqId,
                    buffer: ab,
                  } satisfies StudioExportInbound,
                  [ab]
                );
              })
              .catch((err) => {
                worker.postMessage({
                  type: "audio-chunk-res",
                  reqId: msg.reqId,
                  buffer: null,
                  error: String(err),
                } satisfies StudioExportInbound);
              });
          } else if (msg.type === "done") {
            worker.terminate();
            resolve(msg);
          } else if (msg.type === "error") {
            worker.terminate();
            reject(new Error(msg.message));
          }
        };
        worker.onerror = (err) => {
          worker.terminate();
          reject(new Error(err.message || "导出 Worker 异常中止"));
        };

        const payload: StudioExportRequest = {
          type: "start",
          screenUrl: screenSrc,
          cameraUrl: style.pipEnabled ? cameraSrc : null,
          bgImageUrl: style.bgImagePath ? convertFileSrc(style.bgImagePath) : null,
          cameraOffsetMs: project.camera_offset_ms,
          targetDurationMs: Math.round(durationSec * 1000),
          cropRect: project.crop_rect ?? null,
          micWavMeta: micMeta,
          systemWavMeta: sysMeta,
          mouseEvents,
          keystrokes,
          subtitles: subtitleConfig.enabled ? subtitleCues : [],
          subtitleConfig,
          zoomSegments,
          silenceCuts: effectiveCuts,
          style,
          outWidth,
          outHeight,
          fps: exportFps,
          quality: exportQuality,
          useStreamingOutput: true,
        };

        worker.postMessage(payload);
      });

      setExportPercent(99);
      setExportStage("正在同步落盘...");
      const updatedManifest = await invoke<ProjectManifest>("export_stream_finish", {
        streamId: activeStreamId,
      });
      streamId = null;

      onProjectUpdated(updatedManifest);
      setExportPercent(100);
      setExportStage("导出完成！");
      setExportSummary({
        path: updatedManifest.export_path ?? project.project_dir,
        elapsedSec: result.elapsedMs / 1000,
        frames: result.frames,
        hardwareMode: result.hardwareMode,
        rendererMode: result.rendererMode,
        audioCodec: result.audioCodec,
        skippedRedraws: result.skippedRedraws,
        pipPartialRedraws: result.pipPartialRedraws,
      });
    } catch (e) {
      if (streamId !== null) {
        void invoke("export_stream_abort", { streamId }).catch(() => {});
      }
      setExportError(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(false);
    }
  };

  const handleCleanupRaw = async () => {
    setCleanupNotice(null);
    try {
      const updated = await invoke<ProjectManifest>("cleanup_project_raw_data", {
        projectDir: project.project_dir,
      });
      onProjectUpdated(updated);
      setCleanupNotice("已安全清理 raw_data 原始分轨，保留成片与字幕文件！");
    } catch (e) {
      setCleanupNotice(`清理失败：${e}`);
    }
  };

  const clickTicks = useMemo(
    () => mouseEvents.filter((e) => e.kind === "down" && e.inside),
    [mouseEvents]
  );
  const visibleClickTicks = useMemo(() => {
    if (clickTicks.length <= 140) return clickTicks;
    const step = Math.ceil(clickTicks.length / 140);
    return clickTicks.filter((_, idx) => idx % step === 0);
  }, [clickTicks]);

  const visibleSilenceCuts = useMemo(() => {
    if (activeSilenceCuts.length <= 240) return activeSilenceCuts;
    const step = Math.ceil(activeSilenceCuts.length / 240);
    return activeSilenceCuts.filter((_, idx) => idx % step === 0);
  }, [activeSilenceCuts]);

  const savedSilenceSec = useMemo(
    () => totalCutDurationMs(activeSilenceCuts) / 1000,
    [activeSilenceCuts]
  );

  const handleExportAsrSrt = async () => {
    setSrtError(null);
    setSrtResult(null);
    setSrtBusy(true);
    try {
      const cuts = effectiveCuts.map((c) => ({
        start_ms: Math.round(c.startMs),
        end_ms: Math.round(c.endMs),
      }));

      let res: TranscribeSrtResult;
      if (project.mic_path) {
        setSrtStage(
          asrStatus?.sensevoice_ready
            ? "SenseVoice 高精度识别中..."
            : "离线语音识别中..."
        );
        res = await invoke<TranscribeSrtResult>("transcribe_mic_to_srt", {
          projectDir: project.project_dir,
          micWavPath: project.mic_path,
          silenceCuts: cuts,
        });
      } else {
        setSrtStage("提取导入视频音轨中...");
        const pcm16Bytes = await ensureEmbeddedAudioExtracted();
        if (!pcm16Bytes || pcm16Bytes.byteLength < 3200) {
          setSrtError("未能在该导入视频中检测到有效音轨。");
          return;
        }
        setSrtStage("离线语音识别中...");
        res = await invoke<TranscribeSrtResult>("transcribe_pcm16k_to_srt", pcm16Bytes, {
          headers: {
            "x-project-dir": encodeURIComponent(project.project_dir),
            "x-silence-cuts": encodeURIComponent(JSON.stringify(cuts)),
          },
        });
      }

      setSrtResult({
        srtPath: res.srt_path,
        txtPath: res.txt_path,
        info: `已生成 ${res.segment_count} 条字幕`,
      });
      const srtText = await invoke<string | null>("read_text_file_if_exists", {
        path: res.srt_path,
      }).catch(() => null);
      if (srtText) {
        const parsed = parseSrt(srtText);
        if (parsed.length > 0) {
          setSubtitleCues(parsed);
          setSubtitleConfig((c) => ({ ...c, enabled: true, isEditedTimeline: true }));
        }
      }
    } catch (e) {
      setSrtError(`离线语音转字幕失败：${e}`);
    } finally {
      setSrtBusy(false);
      setSrtStage("");
    }
  };

  const handleExportScriptSrt = async () => {
    setSrtError(null);
    setSrtResult(null);
    try {
      const script = localStorage.getItem("cuecast_prompter_script_v1") || "";
      if (!script.trim()) {
        setSrtError("提词器里还没有稿件，请先在提词器中贴入稿件。");
        return;
      }
      const kept = buildKeptSegments(Math.round(durationSec * 1000), effectiveCuts);
      const srt = generateSrtFromScript(script, kept, true);
      if (!srt) {
        setSrtError("未能生成有效字幕，请检查稿件内容。");
        return;
      }
      const [savedSrt, savedTxt] = await Promise.all([
        invoke<string>("save_text_file", {
          projectDir: project.project_dir,
          filename: "subtitles_script.srt",
          content: srt,
        }),
        invoke<string>("save_text_file", {
          projectDir: project.project_dir,
          filename: "subtitles_script.txt",
          content: script.trim() + "\n",
        }),
      ]);
      const parsed = parseSrt(srt);
      if (parsed.length > 0) {
        setSubtitleCues(parsed);
        setSubtitleConfig((c) => ({ ...c, enabled: true, isEditedTimeline: true }));
      }
      setSrtResult({
        srtPath: savedSrt,
        txtPath: savedTxt,
        info: "已按提词稿生成 SRT 与 TXT",
      });
    } catch (e) {
      setSrtError(`导出字幕失败：${e}`);
    }
  };

  // Stable ref-backed callbacks so React.memo(EditorInspector) & React.memo(ExportModal) NEVER re-render on playback ticks!
  const handlersRef = useRef({
    ensureEmbeddedAudioExtracted,
    handlePickWallpaper,
    handleRegenerateZoom,
    handleClearAllZoom,
    handleDownloadSenseVoice,
    handleExportAsrSrt,
    handleExportScriptSrt,
    handleImportExternalSrt,
    handleExportMp4,
    handleCleanupRaw,
  });
  handlersRef.current = {
    ensureEmbeddedAudioExtracted,
    handlePickWallpaper,
    handleRegenerateZoom,
    handleClearAllZoom,
    handleDownloadSenseVoice,
    handleExportAsrSrt,
    handleExportScriptSrt,
    handleImportExternalSrt,
    handleExportMp4,
    handleCleanupRaw,
  };

  const stableExtractEmbeddedAudio = useCallback(
    () => void handlersRef.current.ensureEmbeddedAudioExtracted(),
    []
  );
  const stablePickWallpaper = useCallback(
    () => void handlersRef.current.handlePickWallpaper(),
    []
  );
  const stableRegenerateZoom = useCallback(() => handlersRef.current.handleRegenerateZoom(), []);
  const stableClearAllZoom = useCallback(() => handlersRef.current.handleClearAllZoom(), []);
  const stableDownloadSenseVoice = useCallback(
    () => void handlersRef.current.handleDownloadSenseVoice(),
    []
  );
  const stableExportAsrSrt = useCallback(() => void handlersRef.current.handleExportAsrSrt(), []);
  const stableExportScriptSrt = useCallback(
    () => void handlersRef.current.handleExportScriptSrt(),
    []
  );
  const stableImportExternalSrt = useCallback(
    () => void handlersRef.current.handleImportExternalSrt(),
    []
  );
  const stableCloseExportModal = useCallback(() => setShowExportModal(false), []);
  const stableCloseRawTracksModal = useCallback(() => setShowRawTracksModal(false), []);
  const stableSetAspectRatio = useCallback(
    (ar: AspectRatioPreset) => setStyle((s) => ({ ...s, aspectRatio: ar })),
    []
  );
  const stableSetPipEnabled = useCallback(
    (v: boolean) => setStyle((s) => ({ ...s, pipEnabled: v })),
    []
  );
  const stableStartExport = useCallback(() => void handlersRef.current.handleExportMp4(), []);
  const stableCleanupRaw = useCallback(() => void handlersRef.current.handleCleanupRaw(), []);

  return (
    <div className="cc-app flex h-full flex-col">
      {/* Hidden backing media sources */}
      <video
        ref={screenVideoRef}
        src={screenSrc}
        preload="auto"
        playsInline
        muted={hasSeparateAudio}
        onLoadedMetadata={(e) => {
          const v = e.currentTarget;
          const realDurSec = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
          if (realDurSec > 0) setDurationSec((prev) => Math.max(prev, realDurSec));
          if (!project.crop_rect && v.videoWidth > 0 && v.videoHeight > 0) {
            setSourceDims({ width: v.videoWidth, height: v.videoHeight });
          }
          if (
            project.target_kind === "import" &&
            realDurSec > 0 &&
            v.videoWidth > 0 &&
            v.videoHeight > 0 &&
            metadataSyncedRef.current !== project.id &&
            (project.duration_ms === 0 ||
              project.bounds.width !== v.videoWidth ||
              project.bounds.height !== v.videoHeight)
          ) {
            metadataSyncedRef.current = project.id;
            void invoke<ProjectManifest>("update_project_metadata", {
              projectDir: project.project_dir,
              durationMs: Math.round(realDurSec * 1000),
              width: v.videoWidth,
              height: v.videoHeight,
            })
              .then((updated) => onProjectUpdated(updated))
              .catch(() => {});
          }
        }}
        onLoadedData={(e) => {
          const v = e.currentTarget;
          snapshotCurrentScreenFrame(v);
          requestRedraw();
          if (!thumbSavedRef.current && !project.thumbnail_path) {
            thumbSavedRef.current = true;
            void requestProjectThumbnail(
              project.project_dir,
              project.screen_path,
              project.crop_rect,
              project.export_path
            );
          }
        }}
        onSeeked={(e) => {
          snapshotCurrentScreenFrame(e.currentTarget);
          requestRedraw();
        }}
        className="hidden"
      />
      {cameraSrc && (
        <video
          ref={cameraVideoRef}
          src={cameraSrc}
          preload="auto"
          playsInline
          muted
          onLoadedMetadata={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d) && d > 0) setDurationSec((prev) => Math.max(prev, d));
          }}
          onLoadedData={() => requestRedraw()}
          onSeeked={() => requestRedraw()}
          className="hidden"
        />
      )}

      {/* Frameless Integrated 44px Editor Titlebar */}
      <header
        data-tauri-drag-region
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          void getCurrentWindow().toggleMaximize();
        }}
        className="cc-panel flex h-11 shrink-0 items-center justify-between gap-3 border-b px-3.5"
      >
        <div data-tauri-drag-region className="flex min-w-0 items-center gap-2.5">
          <button
            onClick={() => {
              stopPlayback();
              onBack();
            }}
            className="cc-btn-ghost inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            返回
          </button>
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-xs font-semibold cc-text-primary max-w-xs">
              {project.name}
            </span>
            <span className="shrink-0 font-mono text-[11px] cc-text-muted">
              {sourceDims.width}×{sourceDims.height}
            </span>
            {liveZoom > 1.02 && (
              <span className="cc-btn-active inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10px]">
                <ZoomIn className="w-3 h-3" />
                {liveZoom.toFixed(2)}×
              </span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {/* Graphical Aspect Ratio Pills (zero native <select>!) */}
          <UiSegmented
            size="sm"
            value={style.aspectRatio}
            onChange={(ar: AspectRatioPreset) => setStyle((s) => ({ ...s, aspectRatio: ar }))}
            options={[
              { value: "16:9", label: <AspectIcon ratio="16:9" />, title: "16:9 横屏" },
              { value: "9:16", label: <AspectIcon ratio="9:16" />, title: "9:16 竖屏" },
              { value: "1:1", label: <AspectIcon ratio="1:1" />, title: "1:1 方形" },
            ]}
          />

          <button
            onClick={onToggleTheme}
            className="cc-btn-ghost rounded-lg p-1.5 cursor-pointer"
            title={theme === "dark" ? "浅色模式" : "深色模式"}
          >
            {theme === "dark" ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          </button>

          <button
            onClick={() => {
              if (isPlayingRef.current) stopPlayback();
              setShowRawTracksModal(true);
            }}
            className="cc-btn-ghost inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium cursor-pointer"
            title="独立查看原始画面轨、摄像头轨、麦克风与系统音轨"
          >
            <Layers className="w-3.5 h-3.5" />
            分轨
          </button>

          <button
            onClick={() => void invoke("open_folder", { path: project.project_dir })}
            className="cc-btn-ghost rounded-lg p-1.5 cursor-pointer"
            title="打开项目文件夹"
          >
            <FolderOpen className="w-3.5 h-3.5" />
          </button>

          <button
            onClick={() => setShowExportModal(true)}
            className="cc-cta inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold cursor-pointer"
          >
            {exporting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Download className="w-3.5 h-3.5" />
            )}
            {exporting ? `${exportPercent}%` : "导出"}
          </button>

          <WindowControls />
        </div>
      </header>

      {/* Main Split Workspace: Studio Dot-Grid Canvas + 52px Icon Rail Inspector */}
      <div className="flex flex-1 overflow-hidden">
        <div className="cc-stage-grid flex flex-1 min-w-0 flex-col p-4 gap-3 overflow-hidden">
          <div className="relative flex flex-1 min-h-0 items-center justify-center overflow-hidden rounded-2xl p-2">
            <canvas
              ref={canvasRef}
              width={previewDims.width}
              height={previewDims.height}
              onClick={togglePlay}
              className="max-h-full max-w-full rounded-xl shadow-[0_20px_60px_rgba(0,0,0,0.55)] cursor-pointer"
            />
          </div>

          {/* Precision NLE Timeline Card */}
          <div className="cc-card rounded-2xl p-3 space-y-2.5">
            {/* Compact Vector-Icon Control Row (Zero Emoji!) */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <button
                  disabled={audioLoading}
                  onClick={togglePlay}
                  className="cc-cta inline-flex h-8 w-8 items-center justify-center rounded-lg disabled:opacity-45 cursor-pointer"
                  title={isPlaying ? "暂停 (Space)" : "播放 (Space)"}
                >
                  {audioLoading ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : isPlaying ? (
                    <Pause className="w-3.5 h-3.5 fill-current" />
                  ) : (
                    <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
                  )}
                </button>
                <button
                  onClick={() => seekTo(0)}
                  className="cc-btn-ghost rounded-lg p-1.5 cursor-pointer"
                  title="回到开头"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
                <span className="font-mono text-xs cc-text-primary tabular-nums">
                  {fmtTime(currentTimeSec)}
                  <span className="cc-text-muted"> / {fmtTime(durationSec)}</span>
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1 text-[11px]">
                <button
                  onClick={() => {
                    const ms = Math.round(currentTimeSec * 1000);
                    const limit = trimEndMs ?? Math.round(durationSec * 1000);
                    if (ms < limit - 200) setTrimStartMs(ms);
                  }}
                  className="cc-btn-ghost inline-flex items-center gap-1 rounded-md px-2 py-1 cursor-pointer"
                  title="裁掉指针之前的片头"
                >
                  <SkipBack className="w-3 h-3" />
                  片头
                </button>
                <button
                  onClick={() => {
                    const ms = Math.round(currentTimeSec * 1000);
                    if (ms > trimStartMs + 200) setTrimEndMs(ms);
                  }}
                  className="cc-btn-ghost inline-flex items-center gap-1 rounded-md px-2 py-1 cursor-pointer"
                  title="裁掉指针之后的片尾"
                >
                  <SkipForward className="w-3 h-3" />
                  片尾
                </button>
                <button
                  onClick={() => setCutSelectMode((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium cursor-pointer transition-colors ${
                    cutSelectMode
                      ? "bg-[#f5a623] text-black"
                      : "cc-btn-ghost hover:text-[#f5a623]"
                  }`}
                  title="在时间轴按住左键拖选删除区间（平时按住 Shift+拖动亦可）"
                >
                  <Scissors className="w-3 h-3" />
                  删段
                </button>
                {(trimStartMs > 0 ||
                  trimEndMs !== null ||
                  manualCuts.length > 0 ||
                  excludedSilenceKeys.length > 0) && (
                  <button
                    onClick={() => {
                      setTrimStartMs(0);
                      setTrimEndMs(null);
                      setManualCuts([]);
                      setExcludedSilenceKeys([]);
                    }}
                    className="cc-btn-ghost rounded-md px-2 py-1 cc-text-muted cursor-pointer"
                    title="撤销全部裁切与删除"
                  >
                    撤销
                  </button>
                )}

                <span className="h-3.5 w-px cc-elevated mx-1" />

                <button
                  onClick={handleAddZoomAtPlayhead}
                  className="cc-btn-ghost inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium cursor-pointer"
                  title="在当前位置添加缩放片段"
                >
                  <Plus className="w-3 h-3" />
                  缩放
                </button>
                <button
                  onClick={handleRegenerateZoom}
                  className="cc-btn-ghost inline-flex items-center gap-1 rounded-md px-2 py-1 cursor-pointer"
                  title="按鼠标点击自动生成智能缩放"
                >
                  <Wand2 className="w-3 h-3" style={{ color: "var(--accent)" }} />
                  智能
                </button>
                {zoomSegments.length > 0 && (
                  <button
                    onClick={handleClearAllZoom}
                    className="cc-btn-ghost rounded-md px-2 py-1 text-[#e5484d] cursor-pointer"
                    title="一键取消所有缩放"
                  >
                    清除 ({zoomSegments.length})
                  </button>
                )}
              </div>
            </div>

            {/* Precision Ruler Ticks */}
            <div className="flex items-center justify-between px-0.5 font-mono text-[9px] cc-text-muted tabular-nums select-none">
              {[0, 0.25, 0.5, 0.75, 1].map((r) => (
                <span key={r}>{fmtTime(durationSec * r)}</span>
              ))}
            </div>

            {/* Interactive Visual Timeline Track */}
            <div
              ref={timelineRef}
              onMouseDown={handleTimelineMouseDown}
              onClick={handleTimelineClick}
              style={{ backgroundColor: "var(--bg-timeline)" }}
              className={`relative h-12 w-full overflow-hidden rounded-xl border cc-border select-none ${
                cutSelectMode ? "cursor-crosshair ring-1 ring-[#f5a623]" : "cursor-pointer"
              }`}
            >
              {trimStartMs > 0 && (
                <div
                  onClick={(e) => {
                    e.stopPropagation();
                    setTrimStartMs(0);
                  }}
                  style={{
                    left: "0%",
                    width: `${Math.min(100, (trimStartMs / Math.max(1, durationSec * 1000)) * 100)}%`,
                  }}
                  className="absolute inset-y-0 bg-zinc-700/75 border-r-2 border-cyan-400 hover:bg-zinc-600/80 cursor-pointer"
                  title="点击取消片头裁切"
                />
              )}
              {trimEndMs !== null && trimEndMs < durationSec * 1000 && (
                <div
                  onClick={(e) => {
                    e.stopPropagation();
                    setTrimEndMs(null);
                  }}
                  style={{
                    left: `${Math.min(100, (trimEndMs / Math.max(1, durationSec * 1000)) * 100)}%`,
                    right: "0%",
                  }}
                  className="absolute inset-y-0 bg-zinc-700/75 border-l-2 border-cyan-400 hover:bg-zinc-600/80 cursor-pointer"
                  title="点击取消片尾裁切"
                />
              )}

              {(project.paused_ranges ?? []).map((pr, idx) => {
                const totalMs = Math.max(1, durationSec * 1000);
                return (
                  <div
                    key={`pause_${idx}`}
                    style={{
                      left: `${(pr.start_ms / totalMs) * 100}%`,
                      width: `${Math.max(0.5, ((pr.end_ms - pr.start_ms) / totalMs) * 100)}%`,
                    }}
                    className="pointer-events-none absolute inset-y-0 bg-zinc-600/40 border-x border-zinc-400/50"
                    title="录制暂停段（自动跳过）"
                  />
                );
              })}

              {/* Clickable Manual Cut Blocks (click directly on timeline to cancel delete!) */}
              {manualCuts.map((cut, idx) => {
                const totalMs = Math.max(1, durationSec * 1000);
                return (
                  <div
                    key={`mcut_${idx}`}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      setManualCuts((prev) => prev.filter((_, i) => i !== idx));
                    }}
                    style={{
                      left: `${(cut.startMs / totalMs) * 100}%`,
                      width: `${Math.max(0.8, ((cut.endMs - cut.startMs) / totalMs) * 100)}%`,
                    }}
                    className="group absolute inset-y-0 z-10 bg-amber-500/35 border-x border-amber-400/80 hover:bg-amber-500/55 cursor-pointer flex items-start justify-center"
                    title={`已删除 ${fmtTime(cut.startMs / 1000)}–${fmtTime(cut.endMs / 1000)}（点击取消删除）`}
                  >
                    <span className="mt-0.5 rounded bg-black/70 px-1 text-[9px] text-amber-200 opacity-0 group-hover:opacity-100 transition-opacity">
                      ×
                    </span>
                  </div>
                );
              })}

              {/* Live Mouse-Drag Cut Selection Preview */}
              {dragCutRange && dragCutRange.endMs > dragCutRange.startMs + 40 && (
                <div
                  style={{
                    left: `${(dragCutRange.startMs / Math.max(1, durationSec * 1000)) * 100}%`,
                    width: `${
                      ((dragCutRange.endMs - dragCutRange.startMs) /
                        Math.max(1, durationSec * 1000)) *
                      100
                    }%`,
                  }}
                  className="pointer-events-none absolute inset-y-0 z-20 bg-amber-400/40 border-x-2 border-amber-300 flex items-center justify-center"
                >
                  <span className="rounded bg-black/80 px-1.5 py-0.5 font-mono text-[10px] text-amber-200 whitespace-nowrap">
                    删除 {((dragCutRange.endMs - dragCutRange.startMs) / 1000).toFixed(1)}s
                  </span>
                </div>
              )}

              {visibleClickTicks.map((ev, idx) => (
                <div
                  key={idx}
                  style={{ left: `${Math.min(100, (ev.t_ms / (durationSec * 1000)) * 100)}%` }}
                  className="pointer-events-none absolute top-1 h-2 w-0.5 rounded-full bg-amber-400/80"
                />
              ))}

              {/* Clickable Silence Cut Blocks (click any bar to cancel/restore that specific silence!) */}
              {silenceCutEnabled &&
                visibleSilenceCuts.map((cut, idx) => {
                  const totalMs = Math.max(1, durationSec * 1000);
                  const cutKey = `${Math.round(cut.startMs)}_${Math.round(cut.endMs)}`;
                  return (
                    <div
                      key={`cut_${idx}`}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        setExcludedSilenceKeys((prev) =>
                          prev.includes(cutKey) ? prev : [...prev, cutKey]
                        );
                      }}
                      style={{
                        left: `${(cut.startMs / totalMs) * 100}%`,
                        width: `${Math.max(0.5, ((cut.endMs - cut.startMs) / totalMs) * 100)}%`,
                      }}
                      className="absolute inset-y-0 bg-rose-500/25 border-x border-rose-500/40 hover:bg-rose-500/45 cursor-pointer"
                      title={`跳过静音 ${fmtTime(cut.startMs / 1000)}–${fmtTime(cut.endMs / 1000)}（点击取消删除此段）`}
                    />
                  );
                })}

              {zoomSegments.map((seg) => {
                const totalMs = Math.max(1, durationSec * 1000);
                const leftPct = (seg.startMs / totalMs) * 100;
                const widthPct = Math.max(1.8, ((seg.endMs - seg.startMs) / totalMs) * 100);
                const isSel = seg.id === selectedSegId;
                return (
                  <div
                    key={seg.id}
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      setSelectedSegId(seg.id);
                      dragZoomRef.current = {
                        id: seg.id,
                        mode: "move",
                        startClientX: e.clientX,
                        origStartMs: seg.startMs,
                        origEndMs: seg.endMs,
                      };
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!ignoreTimelineClickRef.current) {
                        setSelectedSegId(seg.id);
                        seekTo((seg.startMs + seg.endMs) / 2000);
                      }
                    }}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                    className={`group absolute bottom-1.5 top-4 flex items-center justify-center rounded-md border px-1.5 text-[10px] font-medium overflow-hidden ${
                      cutSelectMode
                        ? "pointer-events-none opacity-65"
                        : "cursor-grab active:cursor-grabbing"
                    } ${
                      isSel
                        ? "border-indigo-300 bg-indigo-500/55 text-white ring-1 ring-indigo-400"
                        : "border-indigo-500/45 bg-indigo-500/25 text-indigo-200 hover:bg-indigo-500/35"
                    }`}
                  >
                    <div
                      onMouseDown={(e) => {
                        e.stopPropagation();
                        setSelectedSegId(seg.id);
                        dragZoomRef.current = {
                          id: seg.id,
                          mode: "resize-left",
                          startClientX: e.clientX,
                          origStartMs: seg.startMs,
                          origEndMs: seg.endMs,
                        };
                      }}
                      className="absolute inset-y-0 left-0 w-1.5 cursor-ew-resize hover:bg-indigo-300/75"
                    />
                    <span className="pointer-events-none truncate">{seg.scale.toFixed(2)}×</span>
                    <div
                      onMouseDown={(e) => {
                        e.stopPropagation();
                        setSelectedSegId(seg.id);
                        dragZoomRef.current = {
                          id: seg.id,
                          mode: "resize-right",
                          startClientX: e.clientX,
                          origStartMs: seg.startMs,
                          origEndMs: seg.endMs,
                        };
                      }}
                      className="absolute inset-y-0 right-0 w-1.5 cursor-ew-resize hover:bg-indigo-300/75"
                    />
                  </div>
                );
              })}

              {/* Precision Playhead Needle + Top Chevron (60fps DOM-driven via ref, theme-aware) */}
              <div
                ref={playheadNeedleRef}
                style={{
                  left: `${Math.min(100, (currentTimeSec / durationSec) * 100)}%`,
                  backgroundColor: "var(--playhead-color)",
                }}
                className="pointer-events-none absolute inset-y-0 z-30 w-[1.5px] shadow-[0_0_8px_rgba(94,106,210,0.45)]"
              >
                <span
                  style={{ borderTopColor: "var(--playhead-color)" }}
                  className="absolute -top-0.5 -left-[4px] h-0 w-0 border-l-[4.5px] border-r-[4.5px] border-t-[5px] border-l-transparent border-r-transparent"
                />
              </div>
            </div>

            {/* Contextual Bar: ONLY appears when a zoom segment or manual cut exists! */}
            {(selectedSeg || manualCuts.length > 0) && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl cc-elevated px-3 py-2 text-xs">
                {selectedSeg ? (
                  <div className="flex flex-1 flex-wrap items-center gap-4 min-w-[260px]">
                    <div className="w-28">
                      <UiSlider
                        label="倍率"
                        min={1.15}
                        max={2.6}
                        step={0.05}
                        value={selectedSeg.scale}
                        formatValue={(v) => `${v.toFixed(2)}×`}
                        onChange={(v) => updateSelectedSeg({ scale: v })}
                      />
                    </div>
                    <div className="w-24">
                      <UiSlider
                        label="X"
                        min={0}
                        max={1}
                        step={0.02}
                        value={selectedSeg.targetX}
                        formatValue={(v) => `${Math.round(v * 100)}%`}
                        onChange={(v) => updateSelectedSeg({ targetX: v })}
                      />
                    </div>
                    <div className="w-24">
                      <UiSlider
                        label="Y"
                        min={0}
                        max={1}
                        step={0.02}
                        value={selectedSeg.targetY}
                        formatValue={(v) => `${Math.round(v * 100)}%`}
                        onChange={(v) => updateSelectedSeg({ targetY: v })}
                      />
                    </div>
                    <button
                      onClick={deleteSelectedSeg}
                      className="cc-btn-ghost inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[#e5484d] cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                      删除
                    </button>
                  </div>
                ) : (
                  <div />
                )}

                {manualCuts.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1 text-[10px]">
                    {manualCuts.map((c, i) => (
                      <span
                        key={i}
                        className="inline-flex items-center gap-1 rounded-md bg-amber-500/15 px-1.5 py-0.5 font-mono text-amber-400"
                      >
                        {fmtTime(c.startMs / 1000)}–{fmtTime(c.endMs / 1000)}
                        <button
                          onClick={() =>
                            setManualCuts((prev) => prev.filter((_, idx) => idx !== i))
                          }
                          className="cursor-pointer hover:text-white"
                          title="取消删除"
                        >
                          <X className="w-2.5 h-2.5" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right: Focused 5-Tab Precision Inspector (336px) */}
        <div className="w-[336px] shrink-0 h-full">
          <EditorInspector
            section={inspectorSection}
            setSection={setInspectorSection}
            project={project}
            style={style}
            setStyle={setStyle}
            keystrokeCount={keystrokes.length}
            clickCount={clickTicks.length}
            hasSeparateAudio={hasSeparateAudio}
            hasAnalyzedAudio={hasAnalyzedAudio}
            embeddedAudioBusy={embeddedAudioBusy}
            silenceCutsCount={activeSilenceCuts.length}
            savedSilenceSec={savedSilenceSec}
            silenceCutEnabled={silenceCutEnabled}
            setSilenceCutEnabled={setSilenceCutEnabled}
            silenceThresholdDb={silenceThresholdDb}
            setSilenceThresholdDb={setSilenceThresholdDb}
            minSilenceMs={minSilenceMs}
            setMinSilenceMs={setMinSilenceMs}
            onExtractEmbeddedAudio={stableExtractEmbeddedAudio}
            onPickWallpaper={stablePickWallpaper}
            zoomCount={zoomSegments.length}
            onRegenerateZoom={stableRegenerateZoom}
            onClearAllZoom={stableClearAllZoom}
            asrStatus={asrStatus}
            svDownloading={svDownloading}
            svProgress={svProgress}
            onDownloadSenseVoice={stableDownloadSenseVoice}
            srtBusy={srtBusy}
            srtStage={srtStage}
            srtError={srtError}
            srtResult={srtResult}
            onExportAsrSrt={stableExportAsrSrt}
            onExportScriptSrt={stableExportScriptSrt}
            onImportExternalSrt={stableImportExternalSrt}
            subtitleCues={subtitleCues}
            setSubtitleCues={setSubtitleCues}
            subtitleConfig={subtitleConfig}
            setSubtitleConfig={setSubtitleConfig}
            onSeekToSec={seekTo}
          />
        </div>
      </div>

      {/* Centered Export Modal */}
      <ExportModal
        open={showExportModal}
        onClose={stableCloseExportModal}
        project={project}
        aspectRatio={style.aspectRatio}
        setAspectRatio={stableSetAspectRatio}
        exportRes={exportRes}
        setExportRes={setExportRes}
        exportFps={exportFps}
        setExportFps={setExportFps}
        exportQuality={exportQuality}
        setExportQuality={setExportQuality}
        pipEnabled={style.pipEnabled}
        setPipEnabled={stableSetPipEnabled}
        subtitlesBurnEnabled={subtitleConfig.enabled}
        subtitleCount={subtitleCues.length}
        cutCount={effectiveCuts.length}
        exporting={exporting}
        exportPercent={exportPercent}
        exportStage={exportStage}
        exportError={exportError}
        exportSummary={exportSummary}
        cleanupNotice={cleanupNotice}
        onStartExport={stableStartExport}
        onCleanupRaw={stableCleanupRaw}
      />

      {/* One-Click Raw Multi-Track Inspector Modal */}
      <RawTracksModal
        project={showRawTracksModal ? project : null}
        onClose={stableCloseRawTracksModal}
      />
    </div>
  );
}
