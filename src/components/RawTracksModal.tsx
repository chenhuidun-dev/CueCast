import { memo, useEffect } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { Camera, CheckCircle2, FolderOpen, Mic, Monitor, Volume2, X } from "lucide-react";
import { StudioAudioPlayer, StudioVideoPlayer } from "./ui/StudioMediaPlayer";
import type { ProjectManifest } from "../types";

export type RawTracksModalProps = {
  project: ProjectManifest | null;
  onClose: () => void;
  onOpenEditor?: (project: ProjectManifest) => void;
};

export const RawTracksModal = memo(function RawTracksModal({
  project,
  onClose,
  onOpenEditor,
}: RawTracksModalProps) {
  useEffect(() => {
    if (!project) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [project, onClose]);

  if (!project) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="cc-popover w-full max-w-2xl max-h-[88vh] overflow-y-auto rounded-2xl p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b cc-border pb-3">
          <div className="min-w-0">
            <h3 className="truncate text-sm font-semibold cc-text-primary">
              原始分轨 · {project.name}
            </h3>
            <p className="text-[11px] cc-text-muted mt-0.5 font-mono">
              {project.bounds.width}×{project.bounds.height} · 摄像头偏移 {project.camera_offset_ms}ms ·
              鼠标事件 {project.mouse_event_count} 条
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="cc-btn-ghost rounded-lg p-1 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-3">
          {/* Primary Screen Video Track */}
          <StudioVideoPlayer
            src={convertFileSrc(project.screen_path)}
            filePath={project.screen_path}
            title="主屏幕画面轨"
            badge={project.raw_cleaned ? "成片" : "screen.mp4"}
            icon={<Monitor className="w-3.5 h-3.5 cc-text-secondary" />}
            maxHeightClass="max-h-60"
          />

          {/* Separate Camera Video Track */}
          {project.camera_path && (
            <StudioVideoPlayer
              src={convertFileSrc(project.camera_path)}
              filePath={project.camera_path}
              title="独立摄像头轨"
              badge="camera.mp4"
              icon={<Camera className="w-3.5 h-3.5 text-indigo-400" />}
              maxHeightClass="max-h-44"
            />
          )}

          {/* Separate WASAPI Audio Tracks */}
          {(project.mic_path || project.system_audio_path) && (
            <div className="cc-card rounded-xl p-3 space-y-2.5">
              <div className="text-xs font-medium cc-text-secondary">独立 WASAPI 音轨</div>
              <div className="space-y-2">
                {project.mic_path && (
                  <StudioAudioPlayer
                    src={convertFileSrc(project.mic_path)}
                    filePath={project.mic_path}
                    title="麦克风人声"
                    badge="mic.wav"
                    icon={<Mic className="w-3.5 h-3.5" style={{ color: "var(--ok-green)" }} />}
                    accentColor="var(--ok-green)"
                  />
                )}
                {project.system_audio_path && (
                  <StudioAudioPlayer
                    src={convertFileSrc(project.system_audio_path)}
                    filePath={project.system_audio_path}
                    title="系统音频"
                    badge="system.wav"
                    icon={<Volume2 className="w-3.5 h-3.5 text-sky-400" />}
                    accentColor="#38bdf8"
                  />
                )}
              </div>
            </div>
          )}

          {/* Exported Final MP4 (if distinct from screen_path) */}
          {project.export_path && project.export_path !== project.screen_path && (
            <StudioVideoPlayer
              src={convertFileSrc(project.export_path)}
              filePath={project.export_path}
              title="已导出成片"
              badge="MP4"
              icon={<CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />}
              maxHeightClass="max-h-48"
            />
          )}
        </div>

        {/* Footer */}
        <div className="flex justify-end gap-2 border-t cc-border pt-3">
          <button
            type="button"
            onClick={() => void invoke("open_folder", { path: project.project_dir })}
            className="cc-btn inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs cursor-pointer"
          >
            <FolderOpen className="w-3.5 h-3.5" />
            打开项目文件夹
          </button>
          {onOpenEditor ? (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenEditor(project);
              }}
              className="cc-cta rounded-lg px-4 py-1.5 text-xs font-semibold cursor-pointer"
            >
              进入剪辑器
            </button>
          ) : (
            <button
              type="button"
              onClick={onClose}
              className="cc-cta rounded-lg px-4 py-1.5 text-xs font-semibold cursor-pointer"
            >
              完成
            </button>
          )}
        </div>
      </div>
    </div>
  );
});
