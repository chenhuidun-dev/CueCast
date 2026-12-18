import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  FileVideo,
  Film,
  FolderInput,
  FolderOpen,
  Layers,
  Loader2,
  Mic,
  MoreHorizontal,
  Play,
  Search,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import { UiSegmented } from "./ui/UiControls";
import { RawTracksModal } from "./RawTracksModal";
import {
  cancelProjectThumbnail,
  forgetThumbnailUrl,
  getCachedThumbnailUrl,
  rememberThumbnailUrl,
  requestProjectThumbnail,
} from "../core/thumbnailQueue";
import type { ProjectManifest } from "../types";

export type ProjectFilter = "all" | "exported" | "monitor" | "window" | "region" | "import";

export type ProjectLibraryViewProps = {
  projects: ProjectManifest[];
  projectsDir: string;
  busyAction: string | null;
  onOpenEditor: (project: ProjectManifest) => void;
  onImportExternalVideo: () => void;
  onOpenExistingProject: () => void;
  onCleanupRaw: (project: ProjectManifest) => void;
  onDeleteProject: (project: ProjectManifest) => Promise<void>;
};

function formatDuration(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const min = Math.floor((totalSec % 3600) / 60)
    .toString()
    .padStart(2, "0");
  const sec = (totalSec % 60).toString().padStart(2, "0");
  return h > 0 ? `${h}:${min}:${sec}` : `${min}:${sec}`;
}

function fmtSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${mb.toFixed(1)} MB`;
}

function targetKindLabel(kind: string): string {
  switch (kind) {
    case "monitor":
      return "全屏";
    case "window":
      return "窗口";
    case "region":
      return "区域";
    case "import":
      return "导入";
    default:
      return kind;
  }
}

const ProjectThumb = memo(function ProjectThumb({ project }: { project: ProjectManifest }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const initialUrl = useMemo(() => {
    const cached = getCachedThumbnailUrl(project.project_dir);
    if (cached) return cached;
    if (project.thumbnail_path) {
      const url = convertFileSrc(project.thumbnail_path);
      rememberThumbnailUrl(project.project_dir, url);
      return url;
    }
    return null;
  }, [project.thumbnail_path, project.project_dir]);

  const [thumbUrl, setThumbUrl] = useState<string | null>(initialUrl);
  const [regenerating, setRegenerating] = useState(false);

  useEffect(() => {
    if (initialUrl && !regenerating) {
      setThumbUrl(initialUrl);
      return;
    }
    const el = containerRef.current;
    if (!el) return;

    let cancelled = false;
    const kickOff = () => {
      void requestProjectThumbnail(
        project.project_dir,
        project.screen_path,
        project.crop_rect,
        project.export_path
      ).then((url) => {
        if (!cancelled && url) {
          setThumbUrl(url);
          setRegenerating(false);
        }
      });
    };

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        if (entry.isIntersecting) {
          kickOff();
        } else {
          cancelProjectThumbnail(project.project_dir);
        }
      },
      { rootMargin: "320px 0px" }
    );
    observer.observe(el);

    return () => {
      cancelled = true;
      observer.disconnect();
      cancelProjectThumbnail(project.project_dir);
    };
  }, [
    initialUrl,
    regenerating,
    project.project_dir,
    project.screen_path,
    project.crop_rect,
    project.export_path,
  ]);

  return (
    <div ref={containerRef} className="h-full w-full bg-[#09090b]">
      {thumbUrl ? (
        <img
          src={thumbUrl}
          alt={project.name}
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => {
            if (!regenerating) {
              forgetThumbnailUrl(project.project_dir);
              setThumbUrl(null);
              setRegenerating(true);
            }
          }}
          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-zinc-900 to-zinc-950">
          <Film className="h-7 w-7 text-zinc-700 animate-pulse" />
        </div>
      )}
    </div>
  );
});

type ProjectCardProps = {
  project: ProjectManifest;
  menuOpen: boolean;
  onOpenEditor: (project: ProjectManifest) => void;
  onToggleMenu: (projectId: string) => void;
  onInspect: (project: ProjectManifest) => void;
  onCleanupRaw: (project: ProjectManifest) => void;
  onRequestDelete: (project: ProjectManifest) => void;
};

const ProjectCard = memo(function ProjectCard({
  project: p,
  menuOpen,
  onOpenEditor,
  onToggleMenu,
  onInspect,
  onCleanupRaw,
  onRequestDelete,
}: ProjectCardProps) {
  const sizeBadge =
    p.external_source && p.total_size_bytes !== undefined && p.total_size_bytes < 1024 * 1024
      ? "零拷贝"
      : fmtSize(p.total_size_bytes);

  return (
    <div
      onClick={() => onOpenEditor(p)}
      style={{
        contentVisibility: "auto",
        containIntrinsicSize: "auto 256px",
      }}
      className="cc-card group relative flex flex-col overflow-hidden rounded-2xl transition-colors duration-150 hover:border-indigo-500/50 cursor-pointer"
    >
      {/* 16:9 Static JPEG Thumbnail Area (0 video decoders!) */}
      <div className="relative aspect-video w-full overflow-hidden bg-black">
        <ProjectThumb project={p} />
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/65 via-transparent to-black/20" />

        {/* Top-left Mode & Segment Badge (no backdrop-blur for 60fps scrolling) */}
        <div className="absolute left-2.5 top-2.5 flex items-center gap-1.5">
          <span className="rounded-md bg-black/75 px-2 py-0.5 text-[10px] font-medium text-zinc-100">
            {targetKindLabel(p.target_kind)}
          </span>
          {p.segment_index != null && p.segment_index >= 1 && (
            <span className="rounded-md bg-indigo-600/90 px-2 py-0.5 text-[10px] font-medium text-white">
              第 {String(p.segment_index).padStart(2, "0")} 段
            </span>
          )}
        </div>

        {/* Top-right Exported Badge */}
        {p.export_path && (
          <span className="absolute right-2.5 top-2.5 inline-flex items-center gap-1 rounded-md bg-emerald-600/90 px-2 py-0.5 text-[10px] font-medium text-white">
            <CheckCircle2 className="w-3 h-3" />
            已导出
          </span>
        )}

        {/* Center Hover Play Affordance */}
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 transition-opacity duration-150 group-hover:opacity-100">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-indigo-600/90 text-white shadow-lg">
            <Play className="w-4 h-4 fill-current ml-0.5" />
          </div>
        </div>

        {/* Bottom Duration & Track Icons */}
        <div className="absolute inset-x-2.5 bottom-2 flex items-center justify-between text-[11px] text-zinc-100">
          <div className="flex items-center gap-1.5 opacity-90">
            {p.camera_path && <Camera className="w-3 h-3 text-indigo-300" />}
            {p.mic_path && <Mic className="w-3 h-3 text-emerald-300" />}
            {p.system_audio_path && <Volume2 className="w-3 h-3 text-sky-300" />}
          </div>
          <span className="rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px]">
            {p.duration_ms > 0 ? formatDuration(p.duration_ms) : "外部视频"}
          </span>
        </div>
      </div>

      {/* Card Footer */}
      <div className="flex items-center justify-between gap-2 px-3.5 py-3">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold cc-text-primary" title={p.name}>
            {p.name}
          </div>
          <div className="mt-0.5 flex items-center gap-2 text-[11px] cc-text-muted">
            <span>
              {p.bounds.width}×{p.bounds.height}
            </span>
            {sizeBadge && (
              <>
                <span>·</span>
                <span>{sizeBadge}</span>
              </>
            )}
          </div>
        </div>

        {/* Quick Hover Tracks & Delete + Overflow Actions Menu (...) */}
        <div className="relative flex items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
          <button
            onClick={() => onInspect(p)}
            className="rounded-lg p-1.5 cc-text-muted opacity-0 group-hover:opacity-100 hover:cc-elevated hover:cc-text-primary transition-all cursor-pointer"
            title="查看原始分轨"
          >
            <Layers className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => onRequestDelete(p)}
            className="rounded-lg p-1.5 cc-text-muted opacity-0 group-hover:opacity-100 hover:bg-red-500/10 hover:text-[#e5484d] transition-all cursor-pointer"
            title="删除项目"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => onToggleMenu(p.id)}
            className="rounded-lg p-1.5 cc-text-secondary hover:cc-elevated cursor-pointer"
            title="更多操作（原始分轨、目录、清理或删除）"
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>

          {menuOpen && (
            <div className="cc-popover absolute right-0 bottom-9 z-30 w-44 rounded-xl p-1 space-y-0.5 text-xs">
              <button
                onClick={() => {
                  onToggleMenu(p.id);
                  onInspect(p);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left cc-text-primary hover:bg-[var(--bg-ghost-hover)] cursor-pointer"
              >
                <Layers className="w-3.5 h-3.5 cc-text-secondary" />
                原始分轨
              </button>
              <button
                onClick={() => {
                  onToggleMenu(p.id);
                  void invoke("open_folder", { path: p.project_dir });
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left cc-text-primary hover:bg-[var(--bg-ghost-hover)] cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5 cc-text-secondary" />
                打开目录
              </button>
              {p.export_path && !p.raw_cleaned && (p.raw_size_bytes ?? 0) > 0 && (
                <button
                  onClick={() => {
                    onToggleMenu(p.id);
                    onCleanupRaw(p);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-amber-400 hover:bg-amber-500/10 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  清理原片 (-{fmtSize(p.raw_size_bytes)})
                </button>
              )}
              <div className="my-1 border-t cc-border" />
              <button
                onClick={() => {
                  onToggleMenu(p.id);
                  onRequestDelete(p);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[#e5484d] hover:bg-red-500/10 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                删除项目
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

export function ProjectLibraryView({
  projects,
  projectsDir,
  busyAction,
  onOpenEditor,
  onImportExternalVideo,
  onOpenExistingProject,
  onCleanupRaw,
  onDeleteProject,
}: ProjectLibraryViewProps) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<ProjectFilter>("all");
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [inspectProject, setInspectProject] = useState<ProjectManifest | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProjectManifest | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return projects.filter((p) => {
      if (filter === "exported" && !p.export_path) return false;
      if (filter !== "all" && filter !== "exported" && p.target_kind !== filter) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.target_name.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q)
      );
    });
  }, [projects, search, filter]);

  const totalDiskBytes = useMemo(
    () => projects.reduce((acc, p) => acc + (p.total_size_bytes ?? 0), 0),
    [projects]
  );

  const handleToggleMenu = useCallback((projectId: string) => {
    setMenuOpenId((prev) => (prev === projectId ? null : projectId));
  }, []);

  const handleInspect = useCallback((project: ProjectManifest) => {
    setInspectProject(project);
  }, []);

  const handleRequestDelete = useCallback((project: ProjectManifest) => {
    setDeleteError(null);
    setDeleteTarget(project);
  }, []);

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await onDeleteProject(deleteTarget);
      if (inspectProject?.id === deleteTarget.id) {
        setInspectProject(null);
      }
      setDeleteTarget(null);
    } catch (e) {
      setDeleteError(String(e));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div
      className="flex-1 overflow-y-auto px-6 py-5"
      onClick={() => {
        if (menuOpenId) setMenuOpenId(null);
      }}
    >
      <div className="mx-auto max-w-6xl space-y-5">
        {/* Top Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5 flex-1 min-w-[260px]">
            <div className="relative w-64">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 cc-text-muted" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索项目名称或窗口..."
                className="cc-input w-full rounded-xl py-2 pl-9 pr-3 text-xs select-text"
              />
            </div>

            <UiSegmented
              size="sm"
              value={filter}
              onChange={setFilter}
              options={[
                { value: "all", label: "全部" },
                { value: "exported", label: "已导出" },
                { value: "monitor", label: "全屏" },
                { value: "window", label: "窗口" },
                { value: "region", label: "区域" },
                { value: "import", label: "导入" },
              ]}
            />
          </div>

          <div className="flex items-center gap-1.5">
            {totalDiskBytes > 0 && (
              <span className="font-mono text-[11px] cc-text-muted mr-1" title={projectsDir}>
                {fmtSize(totalDiskBytes)}
              </span>
            )}
            <button
              disabled={Boolean(busyAction)}
              onClick={onImportExternalVideo}
              className="cc-cta inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium cursor-pointer"
            >
              <FileVideo className="w-3.5 h-3.5" />
              导入视频
            </button>
            <button
              disabled={Boolean(busyAction)}
              onClick={onOpenExistingProject}
              className="cc-btn inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs cursor-pointer"
              title="打开已有项目文件夹"
            >
              <FolderInput className="w-3.5 h-3.5" />
              打开
            </button>
          </div>
        </div>

        {/* Clean 3-Column Responsive Project Gallery */}
        {filtered.length > 0 ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {filtered.map((p) => (
              <ProjectCard
                key={p.id}
                project={p}
                menuOpen={menuOpenId === p.id}
                onOpenEditor={onOpenEditor}
                onToggleMenu={handleToggleMenu}
                onInspect={handleInspect}
                onCleanupRaw={onCleanupRaw}
                onRequestDelete={handleRequestDelete}
              />
            ))}
          </div>
        ) : (
          <div className="cc-card flex flex-col items-center justify-center rounded-2xl border-dashed py-20 text-center space-y-2">
            <FileVideo className="w-8 h-8 cc-text-muted opacity-60" />
            <div className="text-xs font-medium cc-text-secondary">
              {projects.length === 0 ? "暂无项目" : "无匹配项目"}
            </div>
          </div>
        )}
      </div>

      {/* Raw Multi-Track Inspector Modal */}
      <RawTracksModal
        project={inspectProject}
        onClose={() => setInspectProject(null)}
        onOpenEditor={onOpenEditor}
      />
      {/* Delete Project Confirmation Modal */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
          onClick={() => {
            if (!deleting) setDeleteTarget(null);
          }}
        >
          <div
            className="cc-popover w-full max-w-sm rounded-2xl p-5 space-y-4 text-xs"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-red-500/15 text-[#e5484d]">
                  <AlertTriangle className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold cc-text-primary">删除项目</h3>
                  <div className="truncate text-[11px] cc-text-muted max-w-[220px]" title={deleteTarget.name}>
                    {deleteTarget.name}
                  </div>
                </div>
              </div>
              {!deleting && (
                <button
                  onClick={() => setDeleteTarget(null)}
                  className="cc-btn-ghost rounded-lg p-1 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            <div className="rounded-xl cc-elevated px-3.5 py-2.5 leading-relaxed cc-text-secondary">
              {deleteTarget.external_source ? (
                <>仅删除 CueCast 项目记录与本目录导出文件，不会删除你的原始外部视频文件。</>
              ) : (
                <>
                  将永久删除该项目文件夹及其中所有录制素材与成片
                  {fmtSize(deleteTarget.total_size_bytes) ? (
                    <span className="font-mono font-medium cc-text-primary">
                      （释放 {fmtSize(deleteTarget.total_size_bytes)}）
                    </span>
                  ) : null}
                  ，此操作无法恢复。
                </>
              )}
            </div>

            {deleteError && (
              <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-3 py-2 text-[11px] text-red-400">
                {deleteError}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                disabled={deleting}
                onClick={() => setDeleteTarget(null)}
                className="cc-btn rounded-lg px-3.5 py-1.5 text-xs cursor-pointer disabled:opacity-50"
              >
                取消
              </button>
              <button
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#e5484d] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#dc3b40] cursor-pointer disabled:opacity-60"
              >
                {deleting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Trash2 className="w-3.5 h-3.5" />
                )}
                {deleting ? "删除中..." : "确认删除"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
