import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { CameraOff, EyeOff, GripHorizontal, Pause, Play, Square, X } from "lucide-react";

type HudStatePayload = {
  mode: "countdown" | "recording" | "idle";
  countdownSec?: number;
  startedAtUnixMs?: number;
  paused?: boolean;
  pausedAccumMs?: number;
  pauseStartedUnixMs?: number | null;
  cameraEnabled?: boolean;
  cameraDeviceId?: string;
  hotkeyLabel?: string;
  segmentIndex?: number | null;
  storageWarning?: string | null;
};

function fmtElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60)
    .toString()
    .padStart(2, "0");
  const s = (totalSec % 60).toString().padStart(2, "0");
  return h > 0 ? `${h}:${m}:${s}` : `${m}:${s}`;
}

export function HudWindow() {
  const [hud, setHud] = useState<HudStatePayload>({ mode: "idle" });
  const [elapsedMs, setElapsedMs] = useState(0);
  const [camAvailable, setCamAvailable] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);

  useEffect(() => {
    const unlisten = listen<HudStatePayload>("hud:state", (ev) => {
      setHud(ev.payload);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  // Open lightweight mirrored webcam preview during countdown & recording (100% stealth via WDA_EXCLUDEFROMCAPTURE!)
  useEffect(() => {
    let cancelled = false;

    const stopCam = () => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      setCamAvailable(false);
    };

    if (hud.mode === "idle" || hud.cameraEnabled === false) {
      stopCam();
      return;
    }

    const startCam = async () => {
      try {
        if (streamRef.current) return;
        const stream = await navigator.mediaDevices.getUserMedia({
          video: hud.cameraDeviceId
            ? {
                deviceId: { exact: hud.cameraDeviceId },
                width: { ideal: 480 },
                height: { ideal: 270 },
              }
            : { width: { ideal: 480 }, height: { ideal: 270 } },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
        }
        setCamAvailable(true);
      } catch {
        setCamAvailable(false);
      }
    };

    void startCam();
    return () => {
      cancelled = true;
      if (hud.mode === "idle") {
        stopCam();
      }
    };
  }, [hud.mode, hud.cameraEnabled, hud.cameraDeviceId]);

  useEffect(() => {
    return () => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
      }
    };
  }, []);

  useEffect(() => {
    if (hud.mode !== "recording" || !hud.startedAtUnixMs) {
      setElapsedMs(0);
      return;
    }
    const startMs = hud.startedAtUnixMs;
    const accum = hud.pausedAccumMs ?? 0;
    const computeActive = () => {
      const refNow =
        hud.paused && hud.pauseStartedUnixMs ? hud.pauseStartedUnixMs : Date.now();
      return Math.max(0, refNow - startMs - accum);
    };
    setElapsedMs(computeActive());
    if (hud.paused) return;
    const id = window.setInterval(() => {
      setElapsedMs(computeActive());
    }, 250);
    return () => window.clearInterval(id);
  }, [hud.mode, hud.startedAtUnixMs, hud.paused, hud.pausedAccumMs, hud.pauseStartedUnixMs]);

  return (
    <div className="flex h-screen w-screen flex-col border border-white/[0.1] bg-[#0a0a0c] text-zinc-100">
      {/* Ultra-Clean Minimalist Drag Bar */}
      <div
        data-tauri-drag-region
        className="flex items-center justify-between border-b border-white/[0.07] bg-[#111114] px-2.5 py-1 cursor-move"
      >
        <div data-tauri-drag-region className="flex items-center gap-1.5 text-[10px] text-zinc-400">
          <GripHorizontal className="w-3 h-3 text-zinc-600" />
          <EyeOff className="w-3 h-3 text-emerald-400" />
          {hud.segmentIndex != null && hud.segmentIndex >= 1 && (
            <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-zinc-200">
              P{String(hud.segmentIndex).padStart(2, "0")}
            </span>
          )}
          {hud.paused && (
            <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-amber-300 font-medium">
              暂停
            </span>
          )}
        </div>
        <button
          onClick={() => void invoke("hide_hud")}
          title="隐藏悬浮条"
          className="rounded p-0.5 text-zinc-500 hover:bg-white/10 hover:text-white cursor-pointer"
        >
          <X className="w-3 h-3" />
        </button>
      </div>

      {/* Center Live Mirror / Countdown Area */}
      <div className="relative flex flex-1 items-center justify-center overflow-hidden bg-black">
        <video
          ref={videoRef}
          autoPlay
          muted
          playsInline
          className={`h-full w-full object-cover scale-x-[-1] ${camAvailable ? "block" : "hidden"} ${
            hud.paused ? "opacity-45" : ""
          }`}
        />

        {!camAvailable && hud.mode === "recording" && (
          <div className="flex flex-col items-center gap-1 text-zinc-500">
            <CameraOff className="w-4 h-4 opacity-60" />
          </div>
        )}

        {hud.paused && camAvailable && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/50">
            <span className="rounded-md bg-amber-500/20 px-2.5 py-0.5 text-[11px] font-medium text-amber-200">
              已暂停
            </span>
          </div>
        )}

        {hud.storageWarning && (
          <div className="absolute top-1.5 inset-x-1.5 rounded-md bg-[#e5484d]/90 px-2 py-1 text-[10px] font-medium text-white text-center">
            {hud.storageWarning}
          </div>
        )}

        {/* 3-2-1 Countdown Overlay */}
        {hud.mode === "countdown" && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/75 backdrop-blur-sm">
            <div className="flex h-20 w-20 items-center justify-center rounded-full border border-white/15 bg-white/[0.06] text-4xl font-bold tracking-tight text-white tabular-nums shadow-2xl">
              {hud.countdownSec ?? 3}
            </div>
          </div>
        )}
      </div>

      {/* Bottom Live Timer, Pause/Resume & Stop Bar */}
      <div className="flex items-center justify-between gap-1.5 border-t border-white/[0.07] bg-[#111114] px-2.5 py-1.5">
        {hud.mode === "recording" ? (
          <>
            <div className="flex items-center gap-1.5 font-mono text-xs font-semibold text-white tabular-nums">
              <span
                className={`h-2 w-2 rounded-full ${
                  hud.paused ? "bg-amber-400" : "bg-[#e5484d] animate-pulse"
                }`}
              />
              {fmtElapsed(elapsedMs)}
            </div>
            <div className="flex items-center gap-1">
              <button
                onClick={() => void emit("studio:toggle-pause")}
                className={`inline-flex items-center justify-center rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${
                  hud.paused
                    ? "bg-[#30a46c] text-white"
                    : "bg-white/[0.08] text-zinc-200 hover:bg-white/[0.14]"
                }`}
                title={hud.paused ? "继续" : "暂停"}
              >
                {hud.paused ? (
                  <Play className="w-3 h-3 fill-current" />
                ) : (
                  <Pause className="w-3 h-3" />
                )}
              </button>
              <button
                onClick={() => void emit("studio:toggle-recording")}
                className="inline-flex items-center gap-1 rounded-md bg-[#e5484d] hover:bg-[#f2555a] px-2.5 py-1 text-[11px] font-semibold text-white cursor-pointer"
                title={hud.hotkeyLabel ?? "停止"}
              >
                <Square className="w-2.5 h-2.5 fill-current" />
                停止
              </button>
            </div>
          </>
        ) : (
          <div className="w-full text-center font-mono text-[10px] text-zinc-500">CueCast</div>
        )}
      </div>
    </div>
  );
}
