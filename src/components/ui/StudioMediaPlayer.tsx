import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  Check,
  ExternalLink,
  FolderSearch,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Volume2,
  VolumeX,
} from "lucide-react";

const SPEED_OPTIONS = [0.5, 1, 1.25, 1.5, 2] as const;

// Global mutual-exclusion pool: playing one track automatically pauses other Studio players
const activePlayers = new Set<HTMLMediaElement>();

function registerPlayer(el: HTMLMediaElement | null) {
  if (!el) return;
  activePlayers.add(el);
}

function unregisterPlayer(el: HTMLMediaElement | null) {
  if (!el) return;
  activePlayers.delete(el);
}

function pauseOtherPlayers(current: HTMLMediaElement | null) {
  for (const el of activePlayers) {
    if (el !== current && !el.paused) {
      el.pause();
    }
  }
}

function fmtMediaTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "00:00";
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60)
    .toString()
    .padStart(2, "0");
  const s = (total % 60).toString().padStart(2, "0");
  return h > 0 ? `${h}:${m}:${s}` : `${m}:${s}`;
}

function fmtRate(rate: number): string {
  return Number.isInteger(rate) ? `${rate}×` : `${rate}×`;
}

function SpeedPopover({
  rate,
  onChange,
  variant = "dark",
}: {
  rate: number;
  onChange: (r: number) => void;
  variant?: "dark" | "theme";
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const isNonDefault = Math.abs(rate - 1) > 0.01;

  return (
    <div ref={ref} className="relative shrink-0" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums transition-colors cursor-pointer ${
          variant === "dark"
            ? isNonDefault
              ? "bg-indigo-500/30 text-indigo-200 border border-indigo-400/40"
              : "text-zinc-200 hover:bg-white/15"
            : isNonDefault
            ? "cc-btn-active"
            : "cc-text-secondary hover:bg-[var(--bg-ghost-hover)] hover:cc-text-primary"
        }`}
        title="调节播放倍速"
      >
        {fmtRate(rate)}
      </button>

      {open && (
        <div
          className={`absolute bottom-full right-0 mb-1.5 z-40 w-24 rounded-xl p-1 shadow-2xl ${
            variant === "dark"
              ? "bg-[#141419]/95 border border-white/12 backdrop-blur-xl text-zinc-100"
              : "cc-popover"
          }`}
        >
          {SPEED_OPTIONS.map((opt) => {
            const active = Math.abs(opt - rate) < 0.01;
            return (
              <button
                key={opt}
                type="button"
                onClick={() => {
                  onChange(opt);
                  setOpen(false);
                }}
                className={`flex w-full items-center justify-between rounded-lg px-2 py-1 font-mono text-[11px] tabular-nums transition-colors cursor-pointer ${
                  variant === "dark"
                    ? active
                      ? "bg-indigo-500/25 text-indigo-200 font-semibold"
                      : "text-zinc-300 hover:bg-white/10"
                    : active
                    ? "cc-btn-active font-semibold"
                    : "cc-text-primary hover:bg-[var(--bg-ghost-hover)]"
                }`}
              >
                <span>{fmtRate(opt)}</span>
                {active && <Check className="w-3 h-3" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ScrubTrack({
  current,
  duration,
  onSeek,
  accentColor = "#ffffff",
  railColor = "rgba(255,255,255,0.22)",
  thumbColor = "#ffffff",
}: {
  current: number;
  duration: number;
  onSeek: (sec: number) => void;
  accentColor?: string;
  railColor?: string;
  thumbColor?: string;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const pct = duration > 0 ? Math.max(0, Math.min(100, (current / duration) * 100)) : 0;

  const seekFromClientX = useCallback(
    (clientX: number) => {
      const el = trackRef.current;
      if (!el || duration <= 0) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      onSeek(ratio * duration);
    },
    [duration, onSeek]
  );

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    draggingRef.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    seekFromClientX(e.clientX);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    seekFromClientX(e.clientX);
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  return (
    <div
      ref={trackRef}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      className="group/scrub relative flex h-5 flex-1 items-center cursor-pointer touch-none select-none"
    >
      <div
        className="h-[3px] w-full overflow-hidden rounded-full transition-[height] duration-150 group-hover/scrub:h-[4px]"
        style={{ backgroundColor: railColor }}
      >
        <div
          className="h-full rounded-full"
          style={{ width: `${pct}%`, backgroundColor: accentColor }}
        />
      </div>
      <div
        className="pointer-events-none absolute h-2.5 w-2.5 rounded-full opacity-0 shadow transition-opacity duration-150 group-hover/scrub:opacity-100"
        style={{
          left: `calc(${pct}% - 5px)`,
          backgroundColor: thumbColor,
          boxShadow: "0 1px 4px rgba(0,0,0,0.45)",
        }}
      />
    </div>
  );
}

function TrackFileActions({ filePath }: { filePath: string }) {
  return (
    <div className="flex items-center gap-1 shrink-0">
      <button
        type="button"
        onClick={() => void invoke("reveal_in_explorer", { path: filePath })}
        className="cc-btn-ghost inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] cursor-pointer"
        title="在资源管理器中定位并选中该文件"
      >
        <FolderSearch className="w-3 h-3" />
        定位
      </button>
      <button
        type="button"
        onClick={() => void invoke("open_file", { path: filePath })}
        className="cc-btn-ghost inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] cursor-pointer"
        title="使用系统默认播放器打开"
      >
        <ExternalLink className="w-3 h-3" />
        打开
      </button>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* StudioVideoPlayer — Zero native browser controls, commercial dark glass bar */
/* -------------------------------------------------------------------------- */
export type StudioVideoPlayerProps = {
  src: string;
  filePath: string;
  title: string;
  badge?: string;
  icon?: ReactNode;
  maxHeightClass?: string;
};

export const StudioVideoPlayer = memo(function StudioVideoPlayer({
  src,
  filePath,
  title,
  badge,
  icon,
  maxHeightClass = "max-h-60",
}: StudioVideoPlayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    const v = videoRef.current;
    registerPlayer(v);
    const onFs = () => {
      setIsFullscreen(document.fullscreenElement === containerRef.current);
    };
    document.addEventListener("fullscreenchange", onFs);
    return () => {
      document.removeEventListener("fullscreenchange", onFs);
      if (v && !v.paused) v.pause();
      unregisterPlayer(v);
    };
  }, []);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      pauseOtherPlayers(v);
      void v.play().catch(() => {});
    } else {
      v.pause();
    }
  }, []);

  const handleSeek = useCallback((sec: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = sec;
    setCurrent(sec);
  }, []);

  const handleRate = useCallback((nextRate: number) => {
    const v = videoRef.current;
    if (v) v.playbackRate = nextRate;
    setRate(nextRate);
  }, []);

  const toggleMute = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setMuted(v.muted);
  }, []);

  const toggleFullscreen = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    if (document.fullscreenElement === el) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void el.requestFullscreen().catch(() => {});
    }
  }, []);

  return (
    <div className="cc-card rounded-xl p-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium cc-text-primary">
          {icon}
          <span className="truncate">{title}</span>
          {badge && (
            <span className="shrink-0 rounded-md cc-elevated px-1.5 py-0.5 font-mono text-[10px] cc-text-muted">
              {badge}
            </span>
          )}
        </div>
        <TrackFileActions filePath={filePath} />
      </div>

      <div
        ref={containerRef}
        className={`group/vid relative flex min-h-[168px] items-center justify-center overflow-hidden rounded-lg bg-black ${
          isFullscreen ? "h-screen w-screen rounded-none" : ""
        }`}
      >
        <video
          ref={videoRef}
          src={src}
          playsInline
          preload="metadata"
          onClick={togglePlay}
          onDoubleClick={toggleFullscreen}
          onLoadedMetadata={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d) && d > 0) setDuration(d);
          }}
          onTimeUpdate={(e) => setCurrent(e.currentTarget.currentTime)}
          onPlay={() => {
            pauseOtherPlayers(videoRef.current);
            setPlaying(true);
          }}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          className={`w-full cursor-pointer object-contain ${
            isFullscreen ? "max-h-screen" : maxHeightClass
          }`}
        />

        {/* Center Play Badge when paused */}
        {!playing && (
          <button
            type="button"
            onClick={togglePlay}
            className="absolute inset-0 m-auto flex h-11 w-11 items-center justify-center rounded-full bg-black/65 text-white backdrop-blur-md border border-white/15 shadow-lg transition-transform hover:scale-105 cursor-pointer"
          >
            <Play className="w-4 h-4 fill-current ml-0.5" />
          </button>
        )}

        {/* Custom Dark-Glass Control Bar (NO native download / PiP menu!) */}
        <div
          onClick={(e) => e.stopPropagation()}
          className="absolute inset-x-2 bottom-2 flex items-center gap-2 rounded-lg bg-black/75 px-2.5 py-1.5 text-zinc-100 backdrop-blur-md border border-white/10"
        >
          <button
            type="button"
            onClick={togglePlay}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-white/15 transition-colors cursor-pointer"
            title={playing ? "暂停" : "播放"}
          >
            {playing ? (
              <Pause className="w-3.5 h-3.5 fill-current" />
            ) : (
              <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
            )}
          </button>

          <span className="shrink-0 font-mono text-[10px] text-zinc-300 tabular-nums">
            {fmtMediaTime(current)}
            <span className="text-zinc-500"> / {fmtMediaTime(duration)}</span>
          </span>

          <ScrubTrack
            current={current}
            duration={duration}
            onSeek={handleSeek}
            accentColor="#ffffff"
            railColor="rgba(255,255,255,0.22)"
            thumbColor="#ffffff"
          />

          <SpeedPopover rate={rate} onChange={handleRate} variant="dark" />

          <button
            type="button"
            onClick={toggleMute}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-300 hover:bg-white/15 hover:text-white transition-colors cursor-pointer"
            title={muted ? "取消静音" : "静音"}
          >
            {muted ? <VolumeX className="w-3.5 h-3.5 text-zinc-500" /> : <Volume2 className="w-3.5 h-3.5" />}
          </button>

          <button
            type="button"
            onClick={toggleFullscreen}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-300 hover:bg-white/15 hover:text-white transition-colors cursor-pointer"
            title={isFullscreen ? "退出全屏" : "全屏预览"}
          >
            {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>
    </div>
  );
});

/* -------------------------------------------------------------------------- */
/* StudioAudioPlayer — Theme-aware Studio track bar (replaces <audio controls>)*/
/* -------------------------------------------------------------------------- */
export type StudioAudioPlayerProps = {
  src: string;
  filePath: string;
  title: string;
  badge?: string;
  icon?: ReactNode;
  accentColor?: string;
};

export const StudioAudioPlayer = memo(function StudioAudioPlayer({
  src,
  filePath,
  title,
  badge,
  icon,
  accentColor = "var(--accent)",
}: StudioAudioPlayerProps) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);

  useEffect(() => {
    const a = audioRef.current;
    registerPlayer(a);
    return () => {
      if (a && !a.paused) a.pause();
      unregisterPlayer(a);
    };
  }, []);

  const togglePlay = useCallback(() => {
    const a = audioRef.current;
    if (!a) return;
    if (a.paused) {
      pauseOtherPlayers(a);
      void a.play().catch(() => {});
    } else {
      a.pause();
    }
  }, []);

  const handleSeek = useCallback((sec: number) => {
    const a = audioRef.current;
    if (!a) return;
    a.currentTime = sec;
    setCurrent(sec);
  }, []);

  const handleRate = useCallback((nextRate: number) => {
    const a = audioRef.current;
    if (a) a.playbackRate = nextRate;
    setRate(nextRate);
  }, []);

  const toggleMute = useCallback(() => {
    const a = audioRef.current;
    if (!a) return;
    a.muted = !a.muted;
    setMuted(a.muted);
  }, []);

  return (
    <div className="cc-elevated rounded-xl border cc-border p-2.5 space-y-2">
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
        }}
        onTimeUpdate={(e) => setCurrent(e.currentTarget.currentTime)}
        onPlay={() => {
          pauseOtherPlayers(audioRef.current);
          setPlaying(true);
        }}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
      />

      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium cc-text-primary">
          {icon}
          <span className="truncate">{title}</span>
          {badge && (
            <span className="shrink-0 font-mono text-[10px] cc-text-muted">{badge}</span>
          )}
        </div>
        <TrackFileActions filePath={filePath} />
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={togglePlay}
          className="cc-cta flex h-7 w-7 shrink-0 items-center justify-center rounded-full cursor-pointer"
          title={playing ? "暂停" : "播放"}
        >
          {playing ? (
            <Pause className="w-3 h-3 fill-current" />
          ) : (
            <Play className="w-3 h-3 fill-current ml-0.5" />
          )}
        </button>

        <ScrubTrack
          current={current}
          duration={duration}
          onSeek={handleSeek}
          accentColor={accentColor}
          railColor="var(--bg-track-rail)"
          thumbColor={accentColor}
        />

        <span className="shrink-0 font-mono text-[10px] cc-text-muted tabular-nums">
          {fmtMediaTime(current)} / {fmtMediaTime(duration)}
        </span>

        <SpeedPopover rate={rate} onChange={handleRate} variant="theme" />

        <button
          type="button"
          onClick={toggleMute}
          className="cc-btn-ghost flex h-6 w-6 shrink-0 items-center justify-center rounded-md cursor-pointer"
          title={muted ? "取消静音" : "静音"}
        >
          {muted ? <VolumeX className="w-3.5 h-3.5 cc-text-muted" /> : <Volume2 className="w-3.5 h-3.5" />}
        </button>
      </div>
    </div>
  );
});
