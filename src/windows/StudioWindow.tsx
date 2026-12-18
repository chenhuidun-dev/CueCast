import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  AlertTriangle,
  Eye,
  EyeOff,
  FileVideo,
  FolderKanban,
  Loader2,
  LogOut,
  Minimize2,
  Moon,
  Radio,
  Settings,
  Sparkles,
  Sun,
  X,
} from "lucide-react";
import { RecorderView } from "../components/RecorderView";
import { UiSegmented, UiSwitch, WindowControls } from "../components/ui/UiControls";
import { CameraTrackRecorder, prewarmCameraCodec } from "../core/cameraRecorder";
import { forgetThumbnailUrl } from "../core/thumbnailQueue";
import { applyTheme, loadSavedTheme, type ThemeMode } from "../core/theme";
import type {
  ActiveRecordingInfo,
  AudioDeviceLists,
  CaptureBounds,
  CloseBehavior,
  HotkeyConfig,
  MonitorInfo,
  ProjectManifest,
  PrompterConfig,
  PrompterStatus,
  ResolvedSettingsView,
  WindowInfo,
} from "../types";
import type { SettingsTab } from "../components/SettingsModal";

const EditorView = lazy(() =>
  import("../components/EditorView").then((m) => ({ default: m.EditorView }))
);
const ProjectLibraryView = lazy(() =>
  import("../components/ProjectLibraryView").then((m) => ({ default: m.ProjectLibraryView }))
);
const SettingsModal = lazy(() =>
  import("../components/SettingsModal").then((m) => ({ default: m.SettingsModal }))
);

const MIC_DEV_KEY = "cuecast_mic_device_id";
const SYS_DEV_KEY = "cuecast_sys_device_id";
const PROMPTER_AUTO_KEY = "cuecast_auto_show_prompter_v2";
const LIVE_HUD_KEY = "cuecast_live_hud_v1";
const COUNTDOWN_KEY = "cuecast_countdown_sec_v1";
const BITRATE_KEY = "cuecast_record_bitrate_v1";

type StudioView = "record" | "library";

export function StudioWindow() {
  const [activeView, setActiveView] = useState<StudioView>("record");
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const t = loadSavedTheme();
    applyTheme(t);
    return t;
  });

  // Capture target state
  const [targetKind, setTargetKind] = useState<"monitor" | "window" | "region">("monitor");
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  const [windows, setWindows] = useState<WindowInfo[]>([]);
  const [selectedMonitor, setSelectedMonitor] = useState(0);
  const [selectedWindowHwnd, setSelectedWindowHwnd] = useState<number | null>(null);
  const [selectedRegion, setSelectedRegion] = useState<CaptureBounds | null>(null);
  const [regionFrameVisible, setRegionFrameVisible] = useState(false);
  const [windowThumb, setWindowThumb] = useState<string | null>(null);
  const [thumbLoading, setThumbLoading] = useState(false);

  // Audio devices & live VU meters
  const [audioDevices, setAudioDevices] = useState<AudioDeviceLists>({
    mic_devices: [],
    system_devices: [],
  });
  const [selectedMicId, setSelectedMicId] = useState<string>(
    () => localStorage.getItem(MIC_DEV_KEY) || ""
  );
  const [selectedSysId, setSelectedSysId] = useState<string>(
    () => localStorage.getItem(SYS_DEV_KEY) || ""
  );
  const [pageVisible, setPageVisible] = useState<boolean>(() => !document.hidden);
  const thumbReqSeqRef = useRef<number>(0);

  // Recording preferences (persisted)
  const [hideCursor, setHideCursor] = useState(true);
  const [hideBorder, setHideBorder] = useState(true);
  const [minimizeOnRecord, setMinimizeOnRecord] = useState(true);
  const [countdownSec, setCountdownSec] = useState<0 | 3>(() =>
    localStorage.getItem(COUNTDOWN_KEY) === "0" ? 0 : 3
  );
  const [showLiveHud, setShowLiveHud] = useState<boolean>(
    () => localStorage.getItem(LIVE_HUD_KEY) !== "false"
  );
  const [recordBitrate, setRecordBitrate] = useState<number>(() => {
    const saved = Number(localStorage.getItem(BITRATE_KEY));
    return saved === 3_500_000 || saved === 4_500_000 || saved === 8_000_000 ? saved : 4_500_000;
  });
  const [captureMic, setCaptureMic] = useState(true);
  const [captureSystemAudio, setCaptureSystemAudio] = useState(true);
  const [captureCamera, setCaptureCamera] = useState(true);
  const [autoShowPrompter, setAutoShowPrompter] = useState<boolean>(
    () => localStorage.getItem(PROMPTER_AUTO_KEY) === "true"
  );
  const [autoClosePrompterOnStop, setAutoClosePrompterOnStop] = useState(true);
  const [autoScrollPrompter, setAutoScrollPrompter] = useState(true);

  // Camera preview & recorder
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [selectedCameraId, setSelectedCameraId] = useState<string>("");
  const [cameraError, setCameraError] = useState<string | null>(null);
  const camPreviewRef = useRef<HTMLVideoElement>(null);
  const camStreamRef = useRef<MediaStream | null>(null);
  const activeCamDeviceIdRef = useRef<string | null>(null);
  const camRecorderRef = useRef<CameraTrackRecorder | null>(null);

  // Stealth prompter state
  const [prompterVisible, setPrompterVisible] = useState(false);
  const [prompterOpacity, setPrompterOpacity] = useState(0.9);
  const [clickThrough, setClickThrough] = useState(false);

  // Settings modal & Close confirmation modal state
  const [showSettings, setShowSettings] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("storage");
  const [showCloseConfirm, setShowCloseConfirm] = useState(false);
  const [rememberCloseChoice, setRememberCloseChoice] = useState(false);
  const [settingsView, setSettingsView] = useState<ResolvedSettingsView | null>(null);
  const [projectsDirDraft, setProjectsDirDraft] = useState("");
  const [modelsDirDraft, setModelsDirDraft] = useState("");
  const [pathBusy, setPathBusy] = useState(false);
  const [hotkeyDraft, setHotkeyDraft] = useState<HotkeyConfig>({
    toggle_recording: "Alt+Shift+R",
    toggle_prompter: "Alt+T",
    toggle_scroll: "Alt+Space",
    toggle_click_through: "Alt+P",
  });
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);

  // Recording lifecycle
  const [isRecording, setIsRecording] = useState(false);
  const [isPreparingRec, setIsPreparingRec] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [isRecPaused, setIsRecPaused] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [activeRec, setActiveRec] = useState<ActiveRecordingInfo | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [hotkeyWarnings, setHotkeyWarnings] = useState<string[]>([]);
  const pauseAccumMsRef = useRef<number>(0);
  const pauseStartUnixRef = useRef<number | null>(null);
  const isRecordingRef = useRef(false);
  isRecordingRef.current = isRecording;
  const isStoppingRef = useRef(false);
  isStoppingRef.current = isStopping;
  const isRecPausedRef = useRef(false);
  isRecPausedRef.current = isRecPaused;
  const sessionGroupIdRef = useRef<string | null>(null);
  const segmentIndexRef = useRef<number>(0);
  const isRotatingSegmentRef = useRef<boolean>(false);
  const storageWarningRef = useRef<string | null>(null);
  const activeRecRef = useRef<ActiveRecordingInfo | null>(null);
  activeRecRef.current = activeRec;

  // Projects library & Editor view
  const [projects, setProjects] = useState<ProjectManifest[]>([]);
  const [editingProject, setEditingProject] = useState<ProjectManifest | null>(null);
  const [dragOverVideo, setDragOverVideo] = useState(false);

  const toggleTheme = () => {
    const next: ThemeMode = theme === "dark" ? "light" : "dark";
    setTheme(next);
    applyTheme(next);
  };

  // Persist user preferences
  useEffect(() => {
    localStorage.setItem(PROMPTER_AUTO_KEY, String(autoShowPrompter));
  }, [autoShowPrompter]);
  useEffect(() => {
    localStorage.setItem(LIVE_HUD_KEY, String(showLiveHud));
  }, [showLiveHud]);
  useEffect(() => {
    localStorage.setItem(COUNTDOWN_KEY, String(countdownSec));
  }, [countdownSec]);
  useEffect(() => {
    localStorage.setItem(BITRATE_KEY, String(recordBitrate));
  }, [recordBitrate]);

  const refreshSettings = useCallback(async () => {
    try {
      const view = await invoke<ResolvedSettingsView>("get_app_settings");
      setSettingsView(view);
      setProjectsDirDraft(view.effective_projects_dir);
      setModelsDirDraft(view.effective_models_dir);
      setHotkeyDraft(view.settings.hotkeys);
      const pc = view.settings.prompter;
      if (pc) {
        setPrompterOpacity(pc.opacity);
        setAutoShowPrompter(pc.auto_show_on_record);
        setAutoScrollPrompter(pc.auto_scroll_on_record);
        setAutoClosePrompterOnStop(pc.auto_hide_on_stop);
      }
    } catch {
      // ignore
    }
  }, []);

  const refreshSources = useCallback(async () => {
    try {
      const [mList, wList, aList] = await Promise.all([
        invoke<MonitorInfo[]>("list_monitors"),
        invoke<WindowInfo[]>("list_windows"),
        invoke<AudioDeviceLists>("list_audio_devices"),
      ]);
      setMonitors(mList);
      setWindows(wList);
      setAudioDevices(aList);

      if (wList.length > 0 && selectedWindowHwnd === null) {
        setSelectedWindowHwnd(wList[0].hwnd);
      }
      if (!selectedMicId && aList.mic_devices.length > 0) {
        const def = aList.mic_devices.find((d) => d.is_default) ?? aList.mic_devices[0];
        setSelectedMicId(def.id);
        localStorage.setItem(MIC_DEV_KEY, def.id);
      }
      if (!selectedSysId && aList.system_devices.length > 0) {
        const def = aList.system_devices.find((d) => d.is_default) ?? aList.system_devices[0];
        setSelectedSysId(def.id);
        localStorage.setItem(SYS_DEV_KEY, def.id);
      }
    } catch (e) {
      setErrorMsg(`刷新采集源失败: ${e}`);
    }
  }, [selectedWindowHwnd, selectedMicId, selectedSysId]);

  const refreshProjects = useCallback(async () => {
    try {
      const list = await invoke<ProjectManifest[]>("list_projects");
      setProjects(list);
    } catch (e) {
      setErrorMsg(`读取项目列表失败: ${e}`);
    }
  }, []);

  const refreshWindowThumb = useCallback(async (hwnd: number | null) => {
    const seq = ++thumbReqSeqRef.current;
    if (!hwnd) {
      setWindowThumb(null);
      setThumbLoading(false);
      return;
    }
    setThumbLoading(true);
    try {
      const dataUrl = await invoke<string | null>("capture_window_thumbnail", { hwnd });
      if (seq === thumbReqSeqRef.current) {
        setWindowThumb(dataUrl);
      }
    } catch {
      if (seq === thumbReqSeqRef.current) {
        setWindowThumb(null);
      }
    } finally {
      if (seq === thumbReqSeqRef.current) {
        setThumbLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const onVis = () => setPageVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  useEffect(() => {
    if (targetKind === "window" && selectedWindowHwnd) {
      void refreshWindowThumb(selectedWindowHwnd);
    }
  }, [targetKind, selectedWindowHwnd, refreshWindowThumb]);

  useEffect(() => {
    const unlistenSelected = listen<{ monitor_index: number; crop_rect: CaptureBounds }>(
      "region:selected",
      (ev) => {
        setSelectedMonitor(ev.payload.monitor_index);
        setSelectedRegion(ev.payload.crop_rect);
        setRegionFrameVisible(true);
        setTargetKind("region");
      }
    );
    const unlistenUpdated = listen<{ monitor_index: number; crop_rect: CaptureBounds }>(
      "region:updated",
      (ev) => {
        setSelectedMonitor(ev.payload.monitor_index);
        setSelectedRegion(ev.payload.crop_rect);
        setRegionFrameVisible(true);
      }
    );
    return () => {
      void unlistenSelected.then((fn) => fn());
      void unlistenUpdated.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    if (targetKind !== "region" || editingProject || activeView !== "record") {
      if (regionFrameVisible) {
        setRegionFrameVisible(false);
        void invoke("hide_region_frame").catch(() => {});
      }
    }
  }, [targetKind, editingProject, activeView, regionFrameVisible]);

  useEffect(() => {
    if (!pageVisible || isRecording || isPreparingRec || editingProject || activeView !== "record") {
      void invoke("stop_audio_meter");
      return;
    }
    void invoke("start_audio_meter", {
      micDeviceId: selectedMicId || null,
      systemDeviceId: selectedSysId || null,
    });
    return () => {
      void invoke("stop_audio_meter");
    };
  }, [pageVisible, isRecording, isPreparingRec, editingProject, activeView, selectedMicId, selectedSysId]);

  useEffect(() => {
    if (selectedMicId) localStorage.setItem(MIC_DEV_KEY, selectedMicId);
  }, [selectedMicId]);
  useEffect(() => {
    if (selectedSysId) localStorage.setItem(SYS_DEV_KEY, selectedSysId);
  }, [selectedSysId]);

  const stopCameraStream = useCallback(() => {
    if (camStreamRef.current) {
      camStreamRef.current.getTracks().forEach((t) => t.stop());
      camStreamRef.current = null;
    }
    activeCamDeviceIdRef.current = null;
    if (camPreviewRef.current) {
      camPreviewRef.current.srcObject = null;
    }
  }, []);

  const ensureCameraStream = useCallback(
    async (deviceId?: string): Promise<MediaStream | null> => {
      if (!captureCamera) {
        stopCameraStream();
        return null;
      }
      const existing = camStreamRef.current;
      const existingLive =
        existing && existing.getVideoTracks().some((t) => t.readyState === "live");
      if (
        existingLive &&
        (!deviceId || activeCamDeviceIdRef.current === deviceId)
      ) {
        if (camPreviewRef.current && camPreviewRef.current.srcObject !== existing) {
          camPreviewRef.current.srcObject = existing;
        }
        return existing;
      }
      try {
        setCameraError(null);
        stopCameraStream();
        const stream = await navigator.mediaDevices.getUserMedia({
          video: deviceId
            ? { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
            : { width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
        camStreamRef.current = stream;
        const trackSettings = stream.getVideoTracks()[0]?.getSettings();
        activeCamDeviceIdRef.current = trackSettings?.deviceId || deviceId || null;
        if (camPreviewRef.current) {
          camPreviewRef.current.srcObject = stream;
        }
        void prewarmCameraCodec(trackSettings?.width ?? 1280, trackSettings?.height ?? 720);

        const devices = await navigator.mediaDevices.enumerateDevices();
        const videoDevices = devices.filter((d) => d.kind === "videoinput");
        setCameras(videoDevices);
        if (!deviceId && videoDevices.length > 0) {
          const picked = activeCamDeviceIdRef.current || videoDevices[0].deviceId;
          setSelectedCameraId(picked);
        }
        return stream;
      } catch (e) {
        setCameraError(
          e instanceof Error ? `摄像头不可用: ${e.message}` : "摄像头权限或设备不可用"
        );
        return null;
      }
    },
    [captureCamera, stopCameraStream]
  );

  // Run webcam preview ONLY when visible on Record stage or actively preparing/recording (0% tray/library drain!)
  const cameraShouldRun =
    captureCamera &&
    (isRecording || isPreparingRec || (pageVisible && activeView === "record" && !editingProject));

  useEffect(() => {
    if (!cameraShouldRun) {
      stopCameraStream();
      return;
    }
    void ensureCameraStream(selectedCameraId || undefined);
  }, [cameraShouldRun, selectedCameraId, ensureCameraStream, stopCameraStream]);

  useEffect(() => {
    return () => {
      stopCameraStream();
    };
  }, [stopCameraStream]);

  useEffect(() => {
    void refreshSettings();
    void refreshSources();
    void refreshProjects();
    void invoke<string[]>("get_hotkey_warnings")
      .then((w) => setHotkeyWarnings(w))
      .catch(() => {});
    void invoke<PrompterStatus>("verify_prompter_affinity").then((st) => {
      setPrompterVisible(st.visible);
      setClickThrough(st.click_through);
    });

    const unlistenPrompter = listen<PrompterStatus>("prompter:status", (ev) => {
      setPrompterVisible(ev.payload.visible);
      setClickThrough(ev.payload.click_through);
    });
    const unlistenCT = listen<boolean>("prompter:click-through", (ev) => {
      setClickThrough(ev.payload);
    });
    const unlistenCloseReq = listen("studio:close-requested", () => {
      setRememberCloseChoice(false);
      setShowCloseConfirm(true);
    });
    const unlistenOpenSettingsTab = listen<string>("studio:open-settings-tab", (ev) => {
      const targetTab = (["storage", "prompter", "models", "hotkeys"].includes(ev.payload)
        ? ev.payload
        : "prompter") as SettingsTab;
      setEditingProject(null);
      setSettingsTab(targetTab);
      setSettingsNotice(null);
      void refreshSettings();
      setShowSettings(true);
    });
    const unlistenPrompterCfg = listen<PrompterConfig>("settings:prompter-updated", (ev) => {
      const pc = ev.payload;
      setPrompterOpacity(pc.opacity);
      setAutoShowPrompter(pc.auto_show_on_record);
      setAutoScrollPrompter(pc.auto_scroll_on_record);
      setAutoClosePrompterOnStop(pc.auto_hide_on_stop);
    });
    return () => {
      void unlistenPrompter.then((fn) => fn());
      void unlistenCT.then((fn) => fn());
      void unlistenCloseReq.then((fn) => fn());
      void unlistenOpenSettingsTab.then((fn) => fn());
      void unlistenPrompterCfg.then((fn) => fn());
    };
  }, [refreshSettings, refreshSources, refreshProjects]);

  useEffect(() => {
    if (!isRecording || !activeRec) {
      setElapsedMs(0);
      return;
    }
    const compute = () => {
      const refNow =
        isRecPausedRef.current && pauseStartUnixRef.current
          ? pauseStartUnixRef.current
          : Date.now();
      return Math.max(0, refNow - activeRec.started_at_unix_ms - pauseAccumMsRef.current);
    };
    setElapsedMs(compute());
    if (isRecPaused || isStopping) return;
    const timer = window.setInterval(() => setElapsedMs(compute()), 200);
    return () => window.clearInterval(timer);
  }, [isRecording, isRecPaused, isStopping, activeRec]);

  const activeHotkeys = settingsView?.settings.hotkeys ?? hotkeyDraft;

  const handleOpenRegionSelector = async () => {
    setErrorMsg(null);
    try {
      await invoke("open_region_selector", { monitorIndex: selectedMonitor });
    } catch (e) {
      setErrorMsg(`打开区域框选失败: ${e}`);
    }
  };

  const handleStartRecording = useCallback(async () => {
    if (isRecordingRef.current || isStoppingRef.current || busyAction) return;
    if (targetKind === "region" && !selectedRegion) {
      setErrorMsg("请先点击「框选录制区域」拖拽选择需要录制的屏幕范围。");
      return;
    }
    setActiveView("record");
    setErrorMsg(null);
    setIsPreparingRec(true);
    setBusyAction(countdownSec > 0 ? "准备倒计时..." : "正在预热设备并同步起跑...");

    try {
      // Re-acquire webcam cleanly if recording was triggered from tray/library where preview was powered down
      if (captureCamera && !camStreamRef.current) {
        await ensureCameraStream(selectedCameraId || undefined);
      }

      if (autoShowPrompter && !prompterVisible) {
        const st = await invoke<PrompterStatus>("show_prompter", {
          opacity: prompterOpacity,
        });
        setPrompterVisible(st.visible);
      }

      if (minimizeOnRecord) {
        await invoke("minimize_to_tray", {
          keepRegionFrame: targetKind === "region",
        }).catch(() => {});
      }

      if (countdownSec > 0) {
        await invoke("show_hud", { positionMode: "center" }).catch(() => {});
        for (let sec = countdownSec; sec >= 1; sec--) {
          await emit("hud:state", {
            mode: "countdown",
            countdownSec: sec,
            cameraEnabled: captureCamera,
            cameraDeviceId: selectedCameraId,
          });
          await new Promise((r) => setTimeout(r, 950));
        }
      }

      const autoSegMins = settingsView?.settings.auto_segment_minutes ?? 0;
      const segGroup = autoSegMins > 0 ? `grp_${Date.now()}` : null;
      const segIdx = autoSegMins > 0 ? 1 : null;
      sessionGroupIdRef.current = segGroup;
      segmentIndexRef.current = segIdx ?? 0;
      storageWarningRef.current = null;

      const info = await invoke<ActiveRecordingInfo>("start_recording", {
        config: {
          target_kind: targetKind,
          monitor_index: selectedMonitor,
          window_hwnd: selectedWindowHwnd,
          crop_rect: targetKind === "region" ? selectedRegion : null,
          hide_cursor: hideCursor,
          hide_border: hideBorder,
          minimize_studio: countdownSec === 0 ? minimizeOnRecord : false,
          capture_mic: captureMic,
          capture_system_audio: captureSystemAudio,
          mic_device_id: selectedMicId || null,
          system_device_id: selectedSysId || null,
          fps: 30,
          bitrate: recordBitrate,
          session_group_id: segGroup,
          segment_index: segIdx,
        },
      });

      let camRec: CameraTrackRecorder | null = null;
      if (captureCamera && camStreamRef.current) {
        try {
          const rec = new CameraTrackRecorder();
          await rec.start(camStreamRef.current, info.project_dir);
          camRec = rec;
        } catch (camErr) {
          setCameraError(`摄像头轨启动失败（不影响屏录）: ${camErr}`);
        }
      }

      pauseAccumMsRef.current = 0;
      pauseStartUnixRef.current = null;
      setIsRecPaused(false);
      if (showLiveHud) {
        await invoke("show_hud", { positionMode: "corner" }).catch(() => {});
        await emit("hud:state", {
          mode: "recording",
          startedAtUnixMs: info.started_at_unix_ms,
          paused: false,
          pausedAccumMs: 0,
          pauseStartedUnixMs: null,
          cameraEnabled: captureCamera,
          cameraDeviceId: selectedCameraId,
          hotkeyLabel: activeHotkeys.toggle_recording,
          segmentIndex: segIdx,
          storageWarning: null,
        });
      } else {
        await emit("hud:state", { mode: "idle" });
        await invoke("hide_hud").catch(() => {});
      }

      camRecorderRef.current = camRec;
      setActiveRec(info);
      setIsRecording(true);
      if (autoShowPrompter) {
        await emit("prompter:recording-state", {
          recording: true,
          autoScroll: autoScrollPrompter,
        });
      }
    } catch (e) {
      await emit("hud:state", { mode: "idle" });
      await invoke("hide_hud").catch(() => {});
      await invoke("show_main_window").catch(() => {});
      setErrorMsg(String(e));
    } finally {
      setIsPreparingRec(false);
      setBusyAction(null);
    }
  }, [
    busyAction,
    countdownSec,
    autoShowPrompter,
    prompterVisible,
    prompterOpacity,
    minimizeOnRecord,
    targetKind,
    selectedMonitor,
    selectedWindowHwnd,
    selectedRegion,
    hideCursor,
    hideBorder,
    captureMic,
    captureSystemAudio,
    selectedMicId,
    selectedSysId,
    recordBitrate,
    captureCamera,
    selectedCameraId,
    ensureCameraStream,
    showLiveHud,
    activeHotkeys.toggle_recording,
    autoScrollPrompter,
    settingsView?.settings.auto_segment_minutes,
  ]);

  const handleStopRecording = useCallback(async () => {
    if (!isRecordingRef.current || isStoppingRef.current) return;
    // Immediately freeze UI & mark stopping BEFORE async finalization so user NEVER sees a ticking "still recording" button!
    isStoppingRef.current = true;
    isRecordingRef.current = false;
    setIsStopping(true);
    setBusyAction("正在保存录制文件...");
    setErrorMsg(null);

    try {
      await emit("hud:state", { mode: "idle" });
      void invoke("hide_hud").catch(() => {});
      await emit("prompter:recording-state", {
        recording: false,
        autoScroll: false,
      });

      if (autoClosePrompterOnStop) {
        void invoke("stop_voice_follow").catch(() => {});
        void invoke("hide_prompter").catch(() => {});
      }

      const recInfo = activeRecRef.current;
      const camPromise = camRecorderRef.current
        ? camRecorderRef.current.stop(0)
        : Promise.resolve(null);
      camRecorderRef.current = null;

      const [manifest, camResult] = await Promise.all([
        invoke<ProjectManifest>("stop_recording", { restoreWindow: true }),
        camPromise,
      ]);

      let finalManifest = manifest;
      if (camResult && recInfo) {
        const offsetMs = camResult.startedAtUnixMs - recInfo.started_at_unix_ms;
        finalManifest = await invoke<ProjectManifest>("attach_camera_track_to_manifest", {
          projectDir: manifest.project_dir,
          cameraOffsetMs: offsetMs,
        });
      }

      setIsRecording(false);
      setIsRecPaused(false);
      pauseAccumMsRef.current = 0;
      pauseStartUnixRef.current = null;
      sessionGroupIdRef.current = null;
      segmentIndexRef.current = 0;
      setActiveRec(null);
      setEditingProject(finalManifest);
      void refreshProjects();
    } catch (e) {
      setErrorMsg(`停止录制失败: ${e}`);
      setIsRecording(false);
      setActiveRec(null);
    } finally {
      isStoppingRef.current = false;
      setIsStopping(false);
      setBusyAction(null);
    }
  }, [activeRec, autoClosePrompterOnStop, refreshProjects]);

  const handleTogglePause = useCallback(async () => {
    if (!isRecordingRef.current || !activeRec) return;
    try {
      if (isRecPausedRef.current) {
        await invoke("resume_recording");
        if (pauseStartUnixRef.current) {
          pauseAccumMsRef.current += Math.max(0, Date.now() - pauseStartUnixRef.current);
          pauseStartUnixRef.current = null;
        }
        setIsRecPaused(false);
        if (showLiveHud) {
          await emit("hud:state", {
            mode: "recording",
            startedAtUnixMs: activeRec.started_at_unix_ms,
            paused: false,
            pausedAccumMs: pauseAccumMsRef.current,
            pauseStartedUnixMs: null,
            cameraEnabled: captureCamera,
            cameraDeviceId: selectedCameraId,
            hotkeyLabel: activeHotkeys.toggle_recording,
          });
        }
      } else {
        await invoke("pause_recording");
        pauseStartUnixRef.current = Date.now();
        setIsRecPaused(true);
        if (showLiveHud) {
          await emit("hud:state", {
            mode: "recording",
            startedAtUnixMs: activeRec.started_at_unix_ms,
            paused: true,
            pausedAccumMs: pauseAccumMsRef.current,
            pauseStartedUnixMs: pauseStartUnixRef.current,
            cameraEnabled: captureCamera,
            cameraDeviceId: selectedCameraId,
            hotkeyLabel: activeHotkeys.toggle_recording,
          });
        }
      }
    } catch (e) {
      setErrorMsg(`切换暂停失败: ${e}`);
    }
  }, [activeRec, showLiveHud, captureCamera, selectedCameraId, activeHotkeys.toggle_recording]);

  // Seamless rolling auto-segment rotation for 24H+ continuous recordings
  const rotateSegment = useCallback(async () => {
    if (
      !isRecordingRef.current ||
      isStoppingRef.current ||
      isRecPausedRef.current ||
      isRotatingSegmentRef.current
    ) {
      return;
    }
    const prevRec = activeRecRef.current;
    if (!prevRec) return;

    isRotatingSegmentRef.current = true;
    try {
      const camPromise = camRecorderRef.current
        ? camRecorderRef.current.stop(0)
        : Promise.resolve(null);
      camRecorderRef.current = null;

      const [prevManifest, camRes] = await Promise.all([
        invoke<ProjectManifest>("stop_recording", { restoreWindow: false }),
        camPromise,
      ]);
      if (camRes) {
        const offsetMs = camRes.startedAtUnixMs - prevRec.started_at_unix_ms;
        void invoke("attach_camera_track_to_manifest", {
          projectDir: prevManifest.project_dir,
          cameraOffsetMs: offsetMs,
        }).catch(() => {});
      }

      const nextIdx = Math.max(1, segmentIndexRef.current) + 1;
      segmentIndexRef.current = nextIdx;
      const nextInfo = await invoke<ActiveRecordingInfo>("start_recording", {
        config: {
          target_kind: targetKind,
          monitor_index: selectedMonitor,
          window_hwnd: selectedWindowHwnd,
          crop_rect: targetKind === "region" ? selectedRegion : null,
          hide_cursor: hideCursor,
          hide_border: hideBorder,
          minimize_studio: false,
          capture_mic: captureMic,
          capture_system_audio: captureSystemAudio,
          mic_device_id: selectedMicId || null,
          system_device_id: selectedSysId || null,
          fps: 30,
          bitrate: recordBitrate,
          session_group_id: sessionGroupIdRef.current,
          segment_index: nextIdx,
        },
      });

      let nextCam: CameraTrackRecorder | null = null;
      if (captureCamera && camStreamRef.current) {
        try {
          const rec = new CameraTrackRecorder();
          await rec.start(camStreamRef.current, nextInfo.project_dir);
          nextCam = rec;
        } catch {
          nextCam = null;
        }
      }

      camRecorderRef.current = nextCam;
      pauseAccumMsRef.current = 0;
      pauseStartUnixRef.current = null;
      setActiveRec(nextInfo);

      if (showLiveHud) {
        await emit("hud:state", {
          mode: "recording",
          startedAtUnixMs: nextInfo.started_at_unix_ms,
          paused: false,
          pausedAccumMs: 0,
          pauseStartedUnixMs: null,
          cameraEnabled: captureCamera,
          cameraDeviceId: selectedCameraId,
          hotkeyLabel: activeHotkeys.toggle_recording,
          segmentIndex: nextIdx,
          storageWarning: storageWarningRef.current,
        });
      }
      void refreshProjects();
    } catch (e) {
      setErrorMsg(`自动分段切换异常，已安全保存前段: ${e}`);
      isRecordingRef.current = false;
      setIsRecording(false);
      setActiveRec(null);
      await invoke("show_main_window").catch(() => {});
    } finally {
      isRotatingSegmentRef.current = false;
    }
  }, [
    targetKind,
    selectedMonitor,
    selectedWindowHwnd,
    selectedRegion,
    hideCursor,
    hideBorder,
    captureMic,
    captureSystemAudio,
    selectedMicId,
    selectedSysId,
    recordBitrate,
    captureCamera,
    selectedCameraId,
    showLiveHud,
    activeHotkeys.toggle_recording,
    refreshProjects,
  ]);

  const rotateSegRef = useRef(rotateSegment);
  rotateSegRef.current = rotateSegment;

  // Periodic timer for auto-segment rotation (disabled by default when auto_segment_minutes === 0)
  useEffect(() => {
    const mins = settingsView?.settings.auto_segment_minutes ?? 0;
    if (!isRecording || mins <= 0 || !activeRec) return;
    const limitMs = mins * 60_000;
    const id = window.setInterval(() => {
      if (isRecPausedRef.current || isStoppingRef.current || isRotatingSegmentRef.current) return;
      const cur = activeRecRef.current;
      if (!cur) return;
      const activeMs = Date.now() - cur.started_at_unix_ms - pauseAccumMsRef.current;
      if (activeMs >= limitMs) {
        void rotateSegRef.current();
      }
    }, 3000);
    return () => window.clearInterval(id);
  }, [isRecording, activeRec, settingsView?.settings.auto_segment_minutes]);

  // Mount-once ref-backed global shortcut & 24H disk watchdog listeners (NEVER torn down or missed!)
  const startRecRef = useRef(handleStartRecording);
  startRecRef.current = handleStartRecording;
  const stopRecRef = useRef(handleStopRecording);
  stopRecRef.current = handleStopRecording;
  const togglePauseRef = useRef(handleTogglePause);
  togglePauseRef.current = handleTogglePause;

  useEffect(() => {
    const unlistenRec = listen("studio:toggle-recording", () => {
      if (isStoppingRef.current || isRotatingSegmentRef.current) return;
      if (isRecordingRef.current) {
        void stopRecRef.current();
      } else {
        void startRecRef.current();
      }
    });
    const unlistenPause = listen("studio:toggle-pause", () => {
      if (isRecordingRef.current && !isStoppingRef.current && !isRotatingSegmentRef.current) {
        void togglePauseRef.current();
      }
    });
    const unlistenWarn = listen<number>("studio:storage-warning", (ev) => {
      const msg = `磁盘剩余空间不足 ${ev.payload} MB，请及时清理以免中断录制`;
      storageWarningRef.current = msg;
      setErrorMsg(msg);
      const cur = activeRecRef.current;
      if (cur) {
        void emit("hud:state", {
          mode: "recording",
          startedAtUnixMs: cur.started_at_unix_ms,
          paused: isRecPausedRef.current,
          pausedAccumMs: pauseAccumMsRef.current,
          pauseStartedUnixMs: pauseStartUnixRef.current,
          segmentIndex: segmentIndexRef.current > 0 ? segmentIndexRef.current : null,
          storageWarning: msg,
        });
      }
    });
    const unlistenLowDisk = listen<number>("studio:low-disk-autostop", (ev) => {
      setErrorMsg(
        `目标磁盘仅剩 ${ev.payload} MB，已自动优雅停录并完整封口保存已录制内容！`
      );
      if (isRecordingRef.current && !isStoppingRef.current) {
        void stopRecRef.current();
      }
    });
    return () => {
      void unlistenRec.then((fn) => fn());
      void unlistenPause.then((fn) => fn());
      void unlistenWarn.then((fn) => fn());
      void unlistenLowDisk.then((fn) => fn());
    };
  }, []);

  const applyStoragePaths = async (nextProjects: string, nextModels: string) => {
    setPathBusy(true);
    setSettingsNotice(null);
    try {
      const updated = await invoke<ResolvedSettingsView>("update_storage_paths", {
        projectsDir: nextProjects.trim() || null,
        modelsDir: nextModels.trim() || null,
        migrateModel: true,
      });
      setSettingsView(updated);
      setProjectsDirDraft(updated.effective_projects_dir);
      setModelsDirDraft(updated.effective_models_dir);
      setSettingsNotice(
        updated.model_migrated
          ? "存储路径已生效，并已自动迁移离线语音模型！"
          : "存储路径已立即生效！"
      );
      await refreshProjects();
    } catch (e) {
      setSettingsNotice(`更新路径失败: ${e}`);
    } finally {
      setPathBusy(false);
    }
  };

  const handlePickProjectsDir = async () => {
    const chosen = await invoke<string | null>("pick_folder", {
      title: "选择 CueCast 录屏与项目保存目录",
      defaultPath: projectsDirDraft || settingsView?.effective_projects_dir || null,
    });
    if (!chosen) return;
    setProjectsDirDraft(chosen);
    await applyStoragePaths(chosen, modelsDirDraft);
  };

  const handlePickModelsDir = async () => {
    const chosen = await invoke<string | null>("pick_folder", {
      title: "选择离线语音模型存放目录",
      defaultPath: modelsDirDraft || settingsView?.effective_models_dir || null,
    });
    if (!chosen) return;
    setModelsDirDraft(chosen);
    await applyStoragePaths(projectsDirDraft, chosen);
  };

  const handleSaveHotkeys = async () => {
    setSettingsNotice(null);
    try {
      const saved = await invoke<HotkeyConfig>("update_hotkeys", { hotkeys: hotkeyDraft });
      setHotkeyDraft(saved);
      setHotkeyWarnings([]);
      await refreshSettings();
      setSettingsNotice("自定义全局快捷键已生效并保存！");
    } catch (e) {
      setSettingsNotice(`保存快捷键失败: ${e}`);
    }
  };

  const importVideoByPath = useCallback(
    async (videoPath: string) => {
      setErrorMsg(null);
      setBusyAction("正在零拷贝导入外部视频...");
      try {
        const manifest = await invoke<ProjectManifest>("import_external_video", {
          videoPath,
          copyToProject: false,
        });
        setEditingProject(manifest);
        void refreshProjects();
      } catch (e) {
        setErrorMsg(`导入外部视频失败: ${e}`);
      } finally {
        setBusyAction(null);
      }
    },
    [refreshProjects]
  );

  useEffect(() => {
    const win = getCurrentWindow();
    const unlistenPromise = win.onDragDropEvent((event) => {
      if (isRecordingRef.current) return;
      const p = event.payload;
      if (p.type === "enter" || p.type === "over") {
        setDragOverVideo(true);
      } else if (p.type === "leave") {
        setDragOverVideo(false);
      } else if (p.type === "drop") {
        setDragOverVideo(false);
        const videoFile = p.paths.find((fp) => /\.(mp4|mov|m4v|webm|mkv)$/i.test(fp));
        if (videoFile) {
          void importVideoByPath(videoFile);
        } else if (p.paths.length > 0) {
          setErrorMsg("请拖入支持的视频文件格式：MP4 / MOV / M4V / WebM / MKV");
        }
      }
    });
    return () => {
      void unlistenPromise.then((fn) => fn());
    };
  }, [importVideoByPath]);

  const handleImportExternalVideo = async () => {
    setErrorMsg(null);
    const chosen = await invoke<string | null>("pick_video_file", {
      title: "选择要导入编辑的外部视频文件 (MP4 / MOV / MKV / WebM)",
    });
    if (!chosen) return;
    await importVideoByPath(chosen);
  };

  const handleOpenExistingProject = async () => {
    setErrorMsg(null);
    const chosen = await invoke<string | null>("pick_folder", {
      title: "选择已有的 CueCast 项目文件夹",
      defaultPath: settingsView?.effective_projects_dir ?? null,
    });
    if (!chosen) return;
    try {
      const manifest = await invoke<ProjectManifest>("open_existing_project", {
        folderPath: chosen,
      });
      setEditingProject(manifest);
    } catch (e) {
      setErrorMsg(`打开已有项目失败: ${e}`);
    }
  };

  const handleCleanupRaw = async (project: ProjectManifest) => {
    setErrorMsg(null);
    try {
      await invoke<ProjectManifest>("cleanup_project_raw_data", {
        projectDir: project.project_dir,
      });
      void refreshProjects();
    } catch (e) {
      setErrorMsg(String(e));
    }
  };

  const handleDeleteProject = useCallback(
    async (project: ProjectManifest) => {
      await invoke("delete_project", { projectDir: project.project_dir });
      forgetThumbnailUrl(project.project_dir);
      setProjects((prev) => prev.filter((p) => p.id !== project.id));
      void refreshProjects();
    },
    [refreshProjects]
  );

  const togglePrompter = async () => {
    try {
      if (prompterVisible) {
        await invoke("hide_prompter");
      } else {
        await invoke("show_prompter", { opacity: prompterOpacity });
      }
    } catch {
      // ignore
    }
  };

  const handleChangeCloseBehavior = async (behavior: CloseBehavior) => {
    try {
      const view = await invoke<ResolvedSettingsView>("update_close_behavior", { behavior });
      setSettingsView(view);
      setSettingsNotice("已更新关闭窗口行为偏好。");
    } catch (e) {
      setSettingsNotice(`更新关闭行为失败: ${e}`);
    }
  };

  const handleChangeAutoSegmentMinutes = async (minutes: number) => {
    try {
      const view = await invoke<ResolvedSettingsView>("update_auto_segment_minutes", { minutes });
      setSettingsView(view);
      setSettingsNotice(
        minutes <= 0
          ? "已关闭自动分片（单文件流式连录模式）。"
          : `已设置每 ${(minutes / 60).toFixed(minutes % 60 === 0 ? 0 : 1)} 小时自动无缝分片。`
      );
    } catch (e) {
      setSettingsNotice(`更新分片设置失败: ${e}`);
    }
  };

  const handleSavePrompterConfig = useCallback(
    async (config: PrompterConfig, silent = false) => {
      try {
        const view = await invoke<ResolvedSettingsView>("update_prompter_config", { config });
        setSettingsView(view);
        if (!silent) {
          setSettingsNotice("提词器与 AI 配置已保存并实时同步。");
        }
      } catch (e) {
        setSettingsNotice(`保存提词器配置失败: ${e}`);
      }
    },
    []
  );

  const handleConfirmClose = async (action: "minimize" | "exit") => {
    setShowCloseConfirm(false);
    try {
      if (rememberCloseChoice) {
        const view = await invoke<ResolvedSettingsView>("update_close_behavior", {
          behavior: action,
        });
        setSettingsView(view);
      }
      if (action === "minimize") {
        await invoke("minimize_to_tray");
      } else {
        await invoke("exit_app");
      }
    } catch (e) {
      setErrorMsg(`关闭窗口操作失败: ${e}`);
    }
  };

  const closeConfirmModal = showCloseConfirm ? (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={() => setShowCloseConfirm(false)}
    >
      <div
        className="cc-popover w-full max-w-sm rounded-2xl p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold cc-text-primary">关闭 CueCast</h2>
          <button
            onClick={() => setShowCloseConfirm(false)}
            className="cc-btn-ghost rounded-lg p-1 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {isRecording && (
          <div className="flex items-center gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-400">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>正在录制中，完全退出将中断录制</span>
          </div>
        )}

        <div className="grid grid-cols-2 gap-2.5">
          <button
            onClick={() => void handleConfirmClose("minimize")}
            className="cc-card flex flex-col items-center gap-2 rounded-xl py-4 px-3 text-center transition hover:border-[var(--accent-border)] cursor-pointer"
          >
            <Minimize2 className="w-5 h-5" style={{ color: "var(--accent)" }} />
            <span className="text-xs font-semibold cc-text-primary">最小化到托盘</span>
          </button>

          <button
            onClick={() => void handleConfirmClose("exit")}
            className="cc-card flex flex-col items-center gap-2 rounded-xl py-4 px-3 text-center transition hover:border-red-500/50 cursor-pointer"
          >
            <LogOut className="w-5 h-5 text-[#e5484d]" />
            <span className="text-xs font-semibold cc-text-primary">完全退出</span>
          </button>
        </div>

        <div className="flex items-center justify-between pt-1">
          <div
            onClick={() => setRememberCloseChoice((v) => !v)}
            className="flex items-center gap-2 text-xs cc-text-secondary cursor-pointer"
          >
            <UiSwitch checked={rememberCloseChoice} onChange={setRememberCloseChoice} size="sm" />
            <span>记住选择</span>
          </div>
          <button
            onClick={() => setShowCloseConfirm(false)}
            className="cc-btn-ghost rounded-lg px-3 py-1.5 text-xs cursor-pointer"
          >
            取消
          </button>
        </div>
      </div>
    </div>
  ) : null;

  if (editingProject) {
    return (
      <>
        <Suspense
          fallback={
            <div className="cc-app flex h-full items-center justify-center">
              <Loader2 className="h-5 w-5 animate-spin cc-text-muted" />
            </div>
          }
        >
          <EditorView
            project={editingProject}
            theme={theme}
            onToggleTheme={toggleTheme}
            onBack={() => {
              setEditingProject(null);
              setActiveView("library");
              void refreshProjects();
            }}
            onProjectUpdated={(updated) => {
              setEditingProject(updated);
              void refreshProjects();
            }}
          />
        </Suspense>
        {closeConfirmModal}
      </>
    );
  }

  return (
    <div className="cc-app relative flex h-full flex-col">
      {/* Drag-and-Drop Overlay */}
      {dragOverVideo && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-indigo-950/75 backdrop-blur-sm border-4 border-dashed border-indigo-400">
          <div className="cc-panel rounded-2xl px-8 py-6 text-center shadow-2xl border space-y-2">
            <FileVideo className="mx-auto h-10 w-10 text-indigo-500" />
            <div className="text-base font-semibold cc-text-primary">松开即可零拷贝导入视频</div>
            <div className="text-xs cc-text-muted">
              支持 MP4 / MOV / M4V / WebM / MKV · 不占用多余硬盘空间
            </div>
          </div>
        </div>
      )}

      {/* Frameless Integrated 40px Titlebar (Linear / Cap.so style) */}
      <header
        data-tauri-drag-region
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          void getCurrentWindow().toggleMaximize();
        }}
        className="cc-panel flex h-11 shrink-0 items-center justify-between border-b px-3.5"
      >
        <div data-tauri-drag-region className="flex items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-md bg-[var(--cta-bg)] text-[var(--cta-text)]">
            <Sparkles className="w-3.5 h-3.5" />
          </div>
          <span className="text-xs font-semibold tracking-tight cc-text-primary">CueCast</span>
        </div>

        {/* Center View Switcher */}
        <UiSegmented
          value={activeView}
          onChange={(v) => {
            setActiveView(v);
            if (v === "library") void refreshProjects();
          }}
          options={[
            {
              value: "record",
              label: (
                <>
                  <Radio className="w-3 h-3" />
                  录制
                </>
              ),
            },
            {
              value: "library",
              label: (
                <>
                  <FolderKanban className="w-3 h-3" />
                  项目
                  {projects.length > 0 && (
                    <span className="font-mono text-[10px] cc-text-muted">{projects.length}</span>
                  )}
                </>
              ),
            },
          ]}
        />

        {/* Right Utility Actions + Native-Feel Frameless Window Controls */}
        <div className="flex items-center gap-1">
          <button
            onClick={() => void togglePrompter()}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium cursor-pointer transition-colors ${
              prompterVisible ? "cc-btn-active" : "cc-btn-ghost"
            }`}
            title={`隐身提词器 (${activeHotkeys.toggle_prompter})`}
          >
            {prompterVisible ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            提词器
          </button>

          <button
            onClick={toggleTheme}
            className="cc-btn-ghost rounded-lg p-1.5 cursor-pointer"
            title={theme === "dark" ? "浅色模式" : "深色模式"}
          >
            {theme === "dark" ? (
              <Sun className="w-3.5 h-3.5" />
            ) : (
              <Moon className="w-3.5 h-3.5" />
            )}
          </button>

          <button
            onClick={() => {
              setSettingsTab("storage");
              setSettingsNotice(null);
              void refreshSettings();
              setShowSettings(true);
            }}
            className="cc-btn-ghost rounded-lg p-1.5 cursor-pointer"
            title="偏好设置"
          >
            <Settings className="w-3.5 h-3.5" />
          </button>

          <WindowControls />
        </div>
      </header>

      {/* Focused Single-Task Body */}
      {activeView === "record" ? (
        <RecorderView
          targetKind={targetKind}
          setTargetKind={setTargetKind}
          monitors={monitors}
          selectedMonitor={selectedMonitor}
          setSelectedMonitor={setSelectedMonitor}
          windows={windows}
          selectedWindowHwnd={selectedWindowHwnd}
          setSelectedWindowHwnd={setSelectedWindowHwnd}
          windowThumb={windowThumb}
          thumbLoading={thumbLoading}
          onRefreshWindowThumb={(h) => void refreshWindowThumb(h)}
          selectedRegion={selectedRegion}
          setSelectedRegion={setSelectedRegion}
          regionFrameVisible={regionFrameVisible}
          setRegionFrameVisible={setRegionFrameVisible}
          onOpenRegionSelector={() => void handleOpenRegionSelector()}
          onRefreshSources={() => void refreshSources()}
          captureCamera={captureCamera}
          setCaptureCamera={setCaptureCamera}
          cameras={cameras}
          selectedCameraId={selectedCameraId}
          setSelectedCameraId={setSelectedCameraId}
          cameraError={cameraError}
          camPreviewRef={camPreviewRef}
          captureMic={captureMic}
          setCaptureMic={setCaptureMic}
          audioDevices={audioDevices}
          selectedMicId={selectedMicId}
          setSelectedMicId={setSelectedMicId}
          captureSystemAudio={captureSystemAudio}
          setCaptureSystemAudio={setCaptureSystemAudio}
          selectedSysId={selectedSysId}
          setSelectedSysId={setSelectedSysId}
          hideCursor={hideCursor}
          setHideCursor={setHideCursor}
          hideBorder={hideBorder}
          setHideBorder={setHideBorder}
          minimizeOnRecord={minimizeOnRecord}
          setMinimizeOnRecord={setMinimizeOnRecord}
          showLiveHud={showLiveHud}
          setShowLiveHud={setShowLiveHud}
          countdownSec={countdownSec}
          setCountdownSec={setCountdownSec}
          recordBitrate={recordBitrate}
          setRecordBitrate={setRecordBitrate}
          autoShowPrompter={autoShowPrompter}
          setAutoShowPrompter={setAutoShowPrompter}
          autoClosePrompterOnStop={autoClosePrompterOnStop}
          setAutoClosePrompterOnStop={setAutoClosePrompterOnStop}
          autoScrollPrompter={autoScrollPrompter}
          setAutoScrollPrompter={setAutoScrollPrompter}
          prompterOpacity={prompterOpacity}
          setPrompterOpacity={setPrompterOpacity}
          clickThrough={clickThrough}
          isRecording={isRecording}
          isStopping={isStopping}
          isRecPaused={isRecPaused}
          busyAction={busyAction}
          elapsedMs={elapsedMs}
          errorMsg={errorMsg}
          hotkeyWarnings={hotkeyWarnings}
          onOpenSettings={() => {
            setSettingsTab("hotkeys");
            setSettingsNotice(null);
            void refreshSettings();
            setShowSettings(true);
          }}
          activeHotkeys={activeHotkeys}
          onStartRecording={() => void handleStartRecording()}
          onStopRecording={() => void handleStopRecording()}
          onTogglePause={() => void handleTogglePause()}
          onImportExternalVideo={() => void handleImportExternalVideo()}
        />
      ) : (
        <Suspense
          fallback={
            <div className="flex flex-1 items-center justify-center">
              <Loader2 className="h-5 w-5 animate-spin cc-text-muted" />
            </div>
          }
        >
          <ProjectLibraryView
            projects={projects}
            projectsDir={settingsView?.effective_projects_dir ?? ""}
            busyAction={busyAction}
            onOpenEditor={(p) => setEditingProject(p)}
            onImportExternalVideo={() => void handleImportExternalVideo()}
            onOpenExistingProject={() => void handleOpenExistingProject()}
            onCleanupRaw={(p) => void handleCleanupRaw(p)}
            onDeleteProject={handleDeleteProject}
          />
        </Suspense>
      )}

      {/* Clean 4-Tab Settings Modal (lazy-loaded on demand) */}
      {showSettings && (
        <Suspense fallback={null}>
          <SettingsModal
            open={showSettings}
            initialTab={settingsTab}
            onClose={() => setShowSettings(false)}
            settingsView={settingsView}
            projectsDirDraft={projectsDirDraft}
            setProjectsDirDraft={setProjectsDirDraft}
            modelsDirDraft={modelsDirDraft}
            setModelsDirDraft={setModelsDirDraft}
            pathBusy={pathBusy}
            hotkeyDraft={hotkeyDraft}
            setHotkeyDraft={setHotkeyDraft}
            settingsNotice={settingsNotice}
            onApplyStoragePaths={(p, m) => void applyStoragePaths(p, m)}
            onPickProjectsDir={() => void handlePickProjectsDir()}
            onPickModelsDir={() => void handlePickModelsDir()}
            onSaveHotkeys={() => void handleSaveHotkeys()}
            onRefreshSettings={() => void refreshSettings()}
            onChangeCloseBehavior={(b) => void handleChangeCloseBehavior(b)}
            onChangeAutoSegmentMinutes={(m) => void handleChangeAutoSegmentMinutes(m)}
            onSavePrompterConfig={handleSavePrompterConfig}
          />
        </Suspense>
      )}
      {closeConfirmModal}
    </div>
  );
}
