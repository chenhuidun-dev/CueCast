import { memo } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  CheckCircle2,
  Download,
  FolderOpen,
  Loader2,
  Play,
  Trash2,
  X,
} from "lucide-react";
import { AspectIcon, UiSegmented, UiSwitch } from "./ui/UiControls";
import type { AspectRatioPreset, ProjectManifest } from "../types";

export type ExportRes = "1080p" | "2k" | "4k" | "source";
export type ExportFps = 30 | 60;

export type ExportSummaryInfo = {
  path: string;
  elapsedSec: number;
  frames: number;
  hardwareMode: string;
  rendererMode: string;
  audioCodec: string | null;
  skippedRedraws: number;
  pipPartialRedraws: number;
};

export type ExportModalProps = {
  open: boolean;
  onClose: () => void;
  project: ProjectManifest;
  aspectRatio: AspectRatioPreset;
  setAspectRatio: (ar: AspectRatioPreset) => void;
  exportRes: ExportRes;
  setExportRes: (r: ExportRes) => void;
  exportFps: ExportFps;
  setExportFps: (f: ExportFps) => void;
  exportQuality: "high" | "very-high";
  setExportQuality: (q: "high" | "very-high") => void;
  pipEnabled: boolean;
  setPipEnabled: (v: boolean) => void;
  subtitlesBurnEnabled: boolean;
  subtitleCount: number;
  cutCount: number;
  exporting: boolean;
  exportPercent: number;
  exportStage: string;
  exportError: string | null;
  exportSummary: ExportSummaryInfo | null;
  cleanupNotice: string | null;
  onStartExport: () => void;
  onCleanupRaw: () => void;
};

function fmtMB(bytes?: number): string {
  if (!bytes || bytes <= 0) return "0 MB";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const ExportModal = memo(function ExportModal(props: ExportModalProps) {
  if (!props.open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onClick={() => {
        if (!props.exporting) props.onClose();
      }}
    >
      <div
        className="cc-popover w-full max-w-md rounded-2xl p-5 space-y-4 text-xs"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold cc-text-primary">导出 MP4</h2>
          {!props.exporting && (
            <button
              onClick={props.onClose}
              className="cc-btn-ghost rounded-lg p-1 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Active Metadata Pills (only when active) */}
        {(props.subtitlesBurnEnabled && props.subtitleCount > 0) || props.cutCount > 0 ? (
          <div className="flex flex-wrap gap-1.5 text-[11px]">
            {props.subtitlesBurnEnabled && props.subtitleCount > 0 && (
              <span className="cc-btn-active rounded-md px-2 py-0.5">
                硬字幕 · {props.subtitleCount} 条
              </span>
            )}
            {props.cutCount > 0 && (
              <span className="rounded-md bg-amber-500/15 px-2 py-0.5 text-amber-400">
                跳过 {props.cutCount} 段
              </span>
            )}
          </div>
        ) : null}

        {/* Aspect Ratio */}
        <div className="flex items-center justify-between gap-3">
          <span className="cc-text-secondary">画幅</span>
          <UiSegmented
            disabled={props.exporting}
            value={props.aspectRatio}
            onChange={props.setAspectRatio}
            options={[
              {
                value: "16:9",
                label: (
                  <>
                    <AspectIcon ratio="16:9" />
                    16:9
                  </>
                ),
              },
              {
                value: "9:16",
                label: (
                  <>
                    <AspectIcon ratio="9:16" />
                    9:16
                  </>
                ),
              },
              {
                value: "1:1",
                label: (
                  <>
                    <AspectIcon ratio="1:1" />
                    1:1
                  </>
                ),
              },
            ]}
          />
        </div>

        {/* Resolution */}
        <div className="flex items-center justify-between gap-3">
          <span className="cc-text-secondary">分辨率</span>
          <UiSegmented
            disabled={props.exporting}
            value={props.exportRes}
            onChange={props.setExportRes}
            options={[
              { value: "1080p", label: "1080p" },
              { value: "2k", label: "2K" },
              { value: "4k", label: "4K" },
              { value: "source", label: "源尺寸" },
            ]}
          />
        </div>

        {/* FPS */}
        <div className="flex items-center justify-between gap-3">
          <span className="cc-text-secondary">帧率</span>
          <UiSegmented
            disabled={props.exporting}
            value={props.exportFps}
            onChange={props.setExportFps}
            options={[
              { value: 30, label: "30 fps" },
              { value: 60, label: "60 fps" },
            ]}
          />
        </div>

        {/* Quality */}
        <div className="flex items-center justify-between gap-3">
          <span className="cc-text-secondary">画质</span>
          <UiSegmented
            disabled={props.exporting}
            value={props.exportQuality}
            onChange={props.setExportQuality}
            options={[
              { value: "high", label: "均衡" },
              { value: "very-high", label: "极清" },
            ]}
          />
        </div>

        {/* Webcam PiP Include Toggle */}
        {props.project.camera_path && (
          <div className="flex items-center justify-between border-t cc-border pt-3">
            <span className="cc-text-secondary">包含摄像头画中画</span>
            <UiSwitch
              disabled={props.exporting}
              checked={props.pipEnabled}
              onChange={props.setPipEnabled}
            />
          </div>
        )}

        {/* Primary Export Button (Monochrome Pro) */}
        <button
          disabled={props.exporting}
          onClick={props.onStartExport}
          className="cc-cta flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-semibold disabled:opacity-50 cursor-pointer"
        >
          {props.exporting ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Download className="w-3.5 h-3.5" />
          )}
          {props.exporting ? `导出中 ${props.exportPercent}%` : "开始导出"}
        </button>

        {/* Live Progress */}
        {props.exporting && (
          <div className="space-y-1.5">
            <div className="h-1.5 w-full overflow-hidden rounded-full cc-elevated">
              <div
                className="h-full transition-all duration-150"
                style={{ width: `${props.exportPercent}%`, backgroundColor: "var(--accent)" }}
              />
            </div>
            <div className="text-[11px] cc-text-muted truncate">{props.exportStage}</div>
          </div>
        )}

        {props.exportError && (
          <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-3 py-2 text-red-400">
            {props.exportError}
          </div>
        )}

        {/* Export Complete Summary */}
        {props.exportSummary && !props.exporting && (
          <div className="cc-card rounded-xl p-3.5 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[#30a46c]">
                <CheckCircle2 className="w-4 h-4" />
                导出完成 · {props.exportSummary.elapsedSec.toFixed(1)}s
              </span>
              <span className="font-mono text-[10px] cc-text-muted">
                {props.exportSummary.frames} 帧
              </span>
            </div>

            <div className="flex gap-2">
              <button
                onClick={() => void invoke("open_file", { path: props.exportSummary!.path })}
                className="cc-cta flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium cursor-pointer"
              >
                <Play className="w-3 h-3 fill-current" />
                播放
              </button>
              <button
                onClick={() => void invoke("open_folder", { path: props.project.project_dir })}
                className="cc-btn flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 cursor-pointer"
              >
                <FolderOpen className="w-3 h-3" />
                所在目录
              </button>
            </div>

            {!props.project.raw_cleaned && (props.project.raw_size_bytes ?? 0) > 0 && (
              <button
                onClick={props.onCleanupRaw}
                className="cc-btn-ghost flex w-full items-center justify-center gap-1.5 rounded-lg py-1 text-[11px] text-[#e5484d] cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
                清理原始素材（释放 {fmtMB(props.project.raw_size_bytes)}）
              </button>
            )}
            {props.cleanupNotice && (
              <div className="text-[11px] text-[#30a46c] text-center">{props.cleanupNotice}</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
});
