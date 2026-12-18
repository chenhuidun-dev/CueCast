import { useCallback, useEffect, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { Check, Crop, RotateCcw, X } from "lucide-react";
import type { CaptureBounds } from "../types";

type RegionInitPayload = {
  monitor_index: number;
  monitor_bounds: CaptureBounds;
  snapshot_path?: string | null;
  snapshot_nonce?: number;
};

type CssRect = {
  x: number;
  y: number;
  w: number;
  h: number;
};

export function RegionSelectorWindow() {
  const [monitorIndex, setMonitorIndex] = useState(0);
  const [monitorBounds, setMonitorBounds] = useState<CaptureBounds>({
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
  });
  const [snapshotUrl, setSnapshotUrl] = useState<string | null>(null);
  const [mode, setMode] = useState<"idle" | "drawing" | "moving">("idle");
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  const [moveStartRect, setMoveStartRect] = useState<CssRect | null>(null);
  const [rect, setRect] = useState<CssRect | null>(null);

  useEffect(() => {
    const unlisten = listen<RegionInitPayload>("region:init", (ev) => {
      setMonitorIndex(ev.payload.monitor_index);
      setMonitorBounds(ev.payload.monitor_bounds);
      if (ev.payload.snapshot_path) {
        const base = convertFileSrc(ev.payload.snapshot_path);
        const nonce = ev.payload.snapshot_nonce ?? Date.now();
        setSnapshotUrl(`${base}?t=${nonce}`);
      } else {
        setSnapshotUrl(null);
      }
      setMode("idle");
      setAnchor(null);
      setMoveStartRect(null);
      setRect(null);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  const toPhysicalCrop = useCallback(
    (r: CssRect): CaptureBounds => {
      const vw = Math.max(1, window.innerWidth);
      const vh = Math.max(1, window.innerHeight);
      const sx = monitorBounds.width / vw;
      const sy = monitorBounds.height / vh;
      const px = Math.max(0, Math.round(r.x * sx));
      const py = Math.max(0, Math.round(r.y * sy));
      const pw = Math.max(64, Math.floor((r.w * sx) / 2) * 2);
      const ph = Math.max(64, Math.floor((r.h * sy) / 2) * 2);
      return {
        x: Math.min(px, Math.max(0, monitorBounds.width - 64)),
        y: Math.min(py, Math.max(0, monitorBounds.height - 64)),
        width: Math.min(pw, monitorBounds.width - px),
        height: Math.min(ph, monitorBounds.height - py),
      };
    },
    [monitorBounds]
  );

  const handleCancel = useCallback(async () => {
    setRect(null);
    setMode("idle");
    await invoke("close_region_selector");
  }, []);

  const handleConfirm = useCallback(async () => {
    if (!rect || rect.w < 24 || rect.h < 24) return;
    const crop = toPhysicalCrop(rect);
    await emit("region:selected", {
      monitor_index: monitorIndex,
      crop_rect: crop,
    });
    setRect(null);
    await invoke("close_region_selector");
    // Immediately display the persistent, movable hollow frame on the live desktop!
    await invoke("show_region_frame", {
      monitorIndex,
      cropRect: crop,
    });
  }, [rect, toPhysicalCrop, monitorIndex]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        void handleCancel();
      } else if (e.key === "Enter" && rect && rect.w >= 24 && rect.h >= 24) {
        void handleConfirm();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleCancel, handleConfirm, rect]);

  const onMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("[data-region-ui]")) return;

    // If clicking inside an already-drawn selection box, drag to move it!
    if (
      rect &&
      rect.w >= 24 &&
      rect.h >= 24 &&
      e.clientX >= rect.x &&
      e.clientX <= rect.x + rect.w &&
      e.clientY >= rect.y &&
      e.clientY <= rect.y + rect.h
    ) {
      setMode("moving");
      setAnchor({ x: e.clientX, y: e.clientY });
      setMoveStartRect(rect);
      return;
    }

    setMode("drawing");
    setAnchor({ x: e.clientX, y: e.clientY });
    setRect({ x: e.clientX, y: e.clientY, w: 0, h: 0 });
  };

  const onMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!anchor) return;
    if (mode === "drawing") {
      const x = Math.min(anchor.x, e.clientX);
      const y = Math.min(anchor.y, e.clientY);
      const w = Math.abs(e.clientX - anchor.x);
      const h = Math.abs(e.clientY - anchor.y);
      setRect({ x, y, w, h });
    } else if (mode === "moving" && moveStartRect) {
      const dx = e.clientX - anchor.x;
      const dy = e.clientY - anchor.y;
      const nx = Math.max(0, Math.min(window.innerWidth - moveStartRect.w, moveStartRect.x + dx));
      const ny = Math.max(0, Math.min(window.innerHeight - moveStartRect.h, moveStartRect.y + dy));
      setRect({ ...moveStartRect, x: nx, y: ny });
    }
  };

  const onMouseUp = () => {
    if (mode === "idle") return;
    setMode("idle");
    setAnchor(null);
    setMoveStartRect(null);
  };

  const physical = rect && rect.w >= 24 && rect.h >= 24 ? toPhysicalCrop(rect) : null;

  return (
    <div
      onMouseDown={onMouseDown}
      onMouseMove={onMouseMove}
      onMouseUp={onMouseUp}
      onDoubleClick={() => {
        if (physical) void handleConfirm();
      }}
      className="relative h-screen w-screen cursor-crosshair bg-black overflow-hidden select-none"
    >
      {/* Real current desktop background image (100% crisp, zero blue-screen tint!) */}
      {snapshotUrl && (
        <img
          src={snapshotUrl}
          alt=""
          draggable={false}
          className="pointer-events-none absolute inset-0 h-full w-full object-fill"
        />
      )}

      {/* Subtle veil ONLY before a box is drawn; once drawn, box-shadow dims only outside the cutout */}
      {!rect && <div className="pointer-events-none absolute inset-0 bg-black/35" />}

      {/* Minimalist CleanShot X / Cap.so Top HUD Pill (auto-fades out while dragging) */}
      <div
        data-region-ui
        className={`fixed left-1/2 top-5 z-20 -translate-x-1/2 flex items-center gap-2.5 rounded-full border border-white/15 bg-[#111114]/90 px-3.5 py-1.5 text-xs text-zinc-100 shadow-2xl backdrop-blur-xl transition-opacity duration-150 ${
          mode !== "idle" ? "opacity-0 pointer-events-none" : "opacity-100"
        }`}
      >
        <Crop className="w-3.5 h-3.5 text-zinc-300" />
        <span className="font-medium">拖拽框选区域</span>
        <span className="hidden sm:inline-flex items-center gap-1 text-[10px] text-zinc-400">
          <kbd className="rounded border border-white/15 bg-white/10 px-1.5 py-0.5 font-mono text-zinc-200">
            Enter
          </kbd>
          确认
          <kbd className="ml-1 rounded border border-white/15 bg-white/10 px-1.5 py-0.5 font-mono text-zinc-200">
            Esc
          </kbd>
          取消
        </span>
        <button
          onClick={() => void handleCancel()}
          className="ml-0.5 inline-flex items-center justify-center rounded-full bg-white/10 p-1 text-zinc-300 hover:bg-white/20 hover:text-white transition-colors cursor-pointer"
          title="取消 (Esc)"
        >
          <X className="w-3 h-3" />
        </button>
      </div>

      {/* Crystal-clear Precision White Cutout Frame (CleanShot X / Apple Pro Style) */}
      {rect && rect.w > 2 && rect.h > 2 && (
        <div
          style={{
            left: `${rect.x}px`,
            top: `${rect.y}px`,
            width: `${rect.w}px`,
            height: `${rect.h}px`,
            boxShadow: "0 0 0 9999px rgba(0, 0, 0, 0.48)",
          }}
          className="absolute border-[1.5px] border-white/95 bg-transparent cursor-move"
        >
          {/* 4 Corner Precision L-Handles */}
          <span className="pointer-events-none absolute -top-[2px] -left-[2px] h-3 w-3 border-t-2 border-l-2 border-white" />
          <span className="pointer-events-none absolute -top-[2px] -right-[2px] h-3 w-3 border-t-2 border-r-2 border-white" />
          <span className="pointer-events-none absolute -bottom-[2px] -left-[2px] h-3 w-3 border-b-2 border-l-2 border-white" />
          <span className="pointer-events-none absolute -bottom-[2px] -right-[2px] h-3 w-3 border-b-2 border-r-2 border-white" />

          {/* Subtle Rule-of-Thirds Guides while actively dragging */}
          {mode === "drawing" && (
            <div className="pointer-events-none absolute inset-0">
              <div className="absolute inset-y-0 left-1/3 w-px bg-white/20" />
              <div className="absolute inset-y-0 left-2/3 w-px bg-white/20" />
              <div className="absolute inset-x-0 top-1/3 h-px bg-white/20" />
              <div className="absolute inset-x-0 top-2/3 h-px bg-white/20" />
            </div>
          )}

          {/* Smart Dimension Pill (auto-flips inside if near top edge) */}
          {physical && (
            <div
              className={`pointer-events-none absolute left-0 whitespace-nowrap rounded-md border border-white/15 bg-[#111114]/90 px-2 py-0.5 font-mono text-[11px] font-medium text-zinc-100 shadow-lg backdrop-blur-md ${
                rect.y < 36 ? "top-2 left-2" : "-top-7"
              }`}
            >
              {physical.width} × {physical.height}
            </div>
          )}

          {/* Smart Confirm / Redraw Bar (auto-flips inside if near bottom edge so NEVER clipped!) */}
          {mode === "idle" && physical && (
            <div
              data-region-ui
              className={`absolute flex items-center gap-1.5 whitespace-nowrap rounded-xl border border-white/15 bg-[#111114]/95 p-1.5 shadow-2xl backdrop-blur-xl ${
                rect.y + rect.h > window.innerHeight - 58 ? "bottom-2 right-2" : "-bottom-12 right-0"
              }`}
            >
              <button
                onClick={() => setRect(null)}
                className="inline-flex items-center gap-1 rounded-lg bg-white/[0.08] px-2.5 py-1 text-xs text-zinc-200 hover:bg-white/[0.15] transition-colors cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                重选
              </button>
              <button
                onClick={() => void handleConfirm()}
                className="inline-flex items-center gap-1 rounded-lg bg-[#f4f4f5] px-3 py-1 text-xs font-semibold text-[#09090b] hover:bg-white transition-colors cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                确认选区
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
