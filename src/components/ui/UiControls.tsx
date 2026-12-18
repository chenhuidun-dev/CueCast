import { useEffect, useRef, useState, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Check, ChevronDown, Copy, Minus, Square, X } from "lucide-react";
import type { PipCorner } from "../../core/compositor";
import type { AspectRatioPreset } from "../../types";

/* -------------------------------------------------------------------------- */
/* 1. UiSwitch — Linear / Apple Pro minimalist toggle (replaces <input checkbox>) */
/* -------------------------------------------------------------------------- */
export function UiSwitch({
  checked,
  onChange,
  disabled = false,
  size = "md",
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  size?: "sm" | "md";
}) {
  const track = size === "sm" ? "h-4 w-7" : "h-[18px] w-8";
  const thumb = size === "sm" ? "h-3 w-3" : "h-3.5 w-3.5";
  const shift = size === "sm" ? "translate-x-3" : "translate-x-3.5";

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) onChange(!checked);
      }}
      className={`relative inline-flex shrink-0 items-center rounded-full p-0.5 transition-colors duration-150 ${track} ${
        disabled ? "opacity-40 cursor-not-allowed" : "cursor-pointer"
      }`}
      style={{
        backgroundColor: checked ? "var(--accent)" : "var(--bg-hover)",
        boxShadow: checked ? "none" : "inset 0 0 0 1px var(--border-strong)",
      }}
    >
      <span
        className={`pointer-events-none block rounded-full bg-white shadow-sm transition-transform duration-150 ${thumb} ${
          checked ? shift : "translate-x-0"
        }`}
      />
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/* 2. UiSlider — Precision hairline track + numeric pill (replaces <input range>) */
/* -------------------------------------------------------------------------- */
export function UiSlider({
  label,
  value,
  min,
  max,
  step = 1,
  formatValue,
  onChange,
  disabled = false,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  formatValue?: (v: number) => string;
  onChange: (v: number) => void;
  disabled?: boolean;
}) {
  const pct = Math.max(0, Math.min(100, ((value - min) / Math.max(1e-9, max - min)) * 100));
  const display = formatValue ? formatValue(value) : String(value);

  return (
    <div className={`space-y-1.5 select-none group ${disabled ? "opacity-45" : ""}`}>
      <div className="flex items-center justify-between text-xs">
        <span className="cc-text-secondary font-medium group-hover:cc-text-primary transition-colors">
          {label}
        </span>
        <span className="font-mono text-[11px] cc-text-muted tabular-nums">{display}</span>
      </div>
      <div className="relative flex h-4 items-center">
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          disabled={disabled}
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
          className="absolute inset-0 z-10 h-full w-full opacity-0 cursor-pointer disabled:cursor-not-allowed"
        />
        <div
          className="h-[3px] w-full overflow-hidden rounded-full"
          style={{ backgroundColor: "var(--bg-hover)" }}
        >
          <div
            className="h-full rounded-full transition-[background-color]"
            style={{ width: `${pct}%`, backgroundColor: "var(--accent)" }}
          />
        </div>
        <div
          className="pointer-events-none absolute h-3 w-3 rounded-full bg-white shadow-md transition-transform group-hover:scale-115"
          style={{
            left: `calc(${pct}% - 6px)`,
            boxShadow: "0 1px 4px rgba(0,0,0,0.45), 0 0 0 1px rgba(0,0,0,0.18)",
          }}
        />
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* 3. UiSelect — Frameless dark/light-aware Popover Select (replaces <select>) */
/* -------------------------------------------------------------------------- */
export type UiSelectOption<T extends string | number = string> = {
  value: T;
  label: string;
  meta?: string;
};

export function UiSelect<T extends string | number = string>({
  value,
  options,
  onChange,
  placeholder = "选择...",
  disabled = false,
  compact = false,
}: {
  value: T;
  options: UiSelectOption<T>[];
  onChange: (val: T) => void;
  placeholder?: string;
  disabled?: boolean;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const selected = options.find((o) => o.value === value);

  return (
    <div ref={rootRef} className="relative min-w-0 flex-1">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className={`flex w-full items-center justify-between gap-1.5 rounded-lg text-left transition-colors ${
          compact ? "px-2 py-1 text-[11px]" : "px-2.5 py-1.5 text-xs"
        } ${disabled ? "opacity-45 cursor-not-allowed" : "cursor-pointer hover:bg-[var(--bg-ghost-hover)]"}`}
        style={{
          backgroundColor: "var(--bg-input)",
          border: "1px solid var(--border-subtle)",
          color: "var(--text-primary)",
        }}
        title={selected?.label}
      >
        <span className="truncate">{selected?.label ?? placeholder}</span>
        <ChevronDown
          className={`h-3 w-3 shrink-0 cc-text-muted transition-transform duration-150 ${
            open ? "rotate-180" : ""
          }`}
        />
      </button>

      {open && (
        <div className="cc-popover absolute left-0 right-0 bottom-full mb-1.5 z-50 max-h-52 overflow-y-auto rounded-xl p-1 min-w-[180px]">
          {options.length === 0 ? (
            <div className="px-2.5 py-2 text-[11px] cc-text-muted text-center">无可用项</div>
          ) : (
            options.map((opt) => {
              const active = opt.value === value;
              return (
                <button
                  key={String(opt.value)}
                  type="button"
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11px] transition-colors cursor-pointer ${
                    active
                      ? "cc-btn-active font-medium"
                      : "cc-text-primary hover:bg-[var(--bg-ghost-hover)]"
                  }`}
                >
                  <span className="truncate">{opt.label}</span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {opt.meta && <span className="font-mono text-[10px] cc-text-muted">{opt.meta}</span>}
                    {active && <Check className="h-3 w-3 shrink-0" />}
                  </div>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* 4. UiSegmented — Sleek pill segmented control                              */
/* -------------------------------------------------------------------------- */
export function UiSegmented<T extends string | number>({
  value,
  options,
  onChange,
  disabled = false,
  fullWidth = false,
  size = "md",
}: {
  value: T;
  options: { value: T; label: ReactNode; title?: string }[];
  onChange: (val: T) => void;
  disabled?: boolean;
  fullWidth?: boolean;
  size?: "sm" | "md";
}) {
  return (
    <div
      className={`inline-flex items-center rounded-lg p-0.5 ${fullWidth ? "w-full" : ""}`}
      style={{
        backgroundColor: "var(--bg-elevated)",
        border: "1px solid var(--border-subtle)",
      }}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={String(opt.value)}
            type="button"
            disabled={disabled}
            title={opt.title}
            onClick={() => onChange(opt.value)}
            className={`inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-all ${
              fullWidth ? "flex-1" : ""
            } ${size === "sm" ? "px-2 py-1 text-[11px]" : "px-3 py-1 text-xs"} ${
              disabled ? "opacity-45 cursor-not-allowed" : "cursor-pointer"
            }`}
            style={
              active
                ? {
                    backgroundColor: "var(--bg-card)",
                    color: "var(--text-primary)",
                    boxShadow: "0 1px 3px rgba(0,0,0,0.22), inset 0 1px 0 rgba(255,255,255,0.06)",
                  }
                : {
                    color: "var(--text-secondary)",
                  }
            }
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* 5. WindowControls — Native-feel Win11 Minimize / Maximize / Close buttons  */
/* -------------------------------------------------------------------------- */
export function WindowControls() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const win = getCurrentWindow();
    void win
      .isMaximized()
      .then(setMaximized)
      .catch(() => {});
    const unlisten = win.onResized(() => {
      void win
        .isMaximized()
        .then(setMaximized)
        .catch(() => {});
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  return (
    <div className="flex items-center h-full ml-1 pl-2 border-l cc-border">
      <button
        type="button"
        onClick={() => void getCurrentWindow().minimize()}
        className="flex h-7 w-8 items-center justify-center rounded-md cc-text-secondary hover:cc-elevated hover:cc-text-primary transition-colors cursor-pointer"
        title="最小化"
      >
        <Minus className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        onClick={() => void getCurrentWindow().toggleMaximize()}
        className="flex h-7 w-8 items-center justify-center rounded-md cc-text-secondary hover:cc-elevated hover:cc-text-primary transition-colors cursor-pointer"
        title={maximized ? "还原" : "最大化"}
      >
        {maximized ? <Copy className="h-3 w-3 rotate-90" /> : <Square className="h-3 w-3" />}
      </button>
      <button
        type="button"
        onClick={() => void getCurrentWindow().close()}
        className="flex h-7 w-8 items-center justify-center rounded-md cc-text-secondary hover:bg-[#e5484d] hover:text-white transition-colors cursor-pointer"
        title="关闭"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* 6. AspectIcon — Proportional wireframe glyph (self-explaining 16:9/9:16/1:1) */
/* -------------------------------------------------------------------------- */
export function AspectIcon({ ratio }: { ratio: AspectRatioPreset }) {
  const dims =
    ratio === "16:9"
      ? "w-4 h-2.5"
      : ratio === "9:16"
      ? "w-2.5 h-4"
      : "w-3.5 h-3.5";
  return <span className={`inline-block rounded-[2px] border-[1.5px] border-current ${dims}`} />;
}

/* -------------------------------------------------------------------------- */
/* 7. CornerPicker — Visual 2x2 screen anchor matrix (zero text needed!)       */
/* -------------------------------------------------------------------------- */
export function CornerPicker({
  value,
  onChange,
}: {
  value: PipCorner;
  onChange: (c: PipCorner) => void;
}) {
  const corners: { id: PipCorner; pos: string; title: string }[] = [
    { id: "top-left", pos: "top-2 left-2", title: "左上角" },
    { id: "top-right", pos: "top-2 right-2", title: "右上角" },
    { id: "bottom-left", pos: "bottom-2 left-2", title: "左下角" },
    { id: "bottom-right", pos: "bottom-2 right-2", title: "右下角" },
  ];

  return (
    <div
      className="relative h-20 w-full rounded-xl overflow-hidden"
      style={{
        backgroundColor: "var(--bg-input)",
        border: "1px solid var(--border-subtle)",
      }}
    >
      {/* Subtle inner monitor frame */}
      <div
        className="pointer-events-none absolute inset-2.5 rounded-md border border-dashed"
        style={{ borderColor: "var(--border-strong)" }}
      />
      {corners.map((c) => {
        const active = value === c.id;
        return (
          <button
            key={c.id}
            type="button"
            title={c.title}
            onClick={() => onChange(c.id)}
            className={`absolute ${c.pos} h-6 w-6 rounded-full flex items-center justify-center transition-all cursor-pointer ${
              active ? "scale-105" : "hover:scale-105"
            }`}
            style={{
              backgroundColor: active ? "var(--accent)" : "var(--bg-elevated)",
              border: active ? "2px solid #ffffff" : "1px solid var(--border-strong)",
              boxShadow: active ? "0 0 0 3px var(--accent-soft)" : "none",
            }}
          >
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{ backgroundColor: active ? "#ffffff" : "var(--text-muted)" }}
            />
          </button>
        );
      })}
    </div>
  );
}
