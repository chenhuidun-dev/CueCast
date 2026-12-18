use crate::settings::resolved_projects_root;
use crate::wav_io::{
    detect_silence_cuts_streaming, inspect_wav_metadata, read_wav_pcm16_range, SilenceCutRange,
    WavMetadata,
};
use chrono::Local;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex,
};
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, State};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct CaptureBounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct PausedRange {
    pub start_ms: u64,
    pub end_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectManifest {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub target_kind: String, // "monitor" | "window" | "region" | "import"
    pub target_name: String,
    pub bounds: CaptureBounds,
    #[serde(default)]
    pub crop_rect: Option<CaptureBounds>,
    pub duration_ms: u64,
    pub screen_frames: u64,
    pub mouse_event_count: usize,
    pub project_dir: String,
    pub screen_path: String,
    pub camera_path: Option<String>,
    pub mic_path: Option<String>,
    pub system_audio_path: Option<String>,
    pub mouse_events_path: String,
    pub export_path: Option<String>,
    pub camera_offset_ms: i64,
    #[serde(default)]
    pub raw_size_bytes: u64,
    #[serde(default)]
    pub total_size_bytes: u64,
    #[serde(default)]
    pub raw_cleaned: bool,
    #[serde(default)]
    pub external_source: bool,
    #[serde(default)]
    pub paused_ranges: Vec<PausedRange>,
    #[serde(default)]
    pub session_group_id: Option<String>,
    #[serde(default)]
    pub segment_index: Option<u32>,
    #[serde(default)]
    pub thumbnail_path: Option<String>,
}

pub struct ExportStreamEntry {
    file: File,
    project_dir: PathBuf,
    out_path: PathBuf,
}

pub struct ExportStreamState {
    next_id: AtomicU64,
    streams: Mutex<HashMap<u64, ExportStreamEntry>>,
}

impl Default for ExportStreamState {
    fn default() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            streams: Mutex::new(HashMap::new()),
        }
    }
}

pub fn projects_root(app: &AppHandle) -> Result<PathBuf, String> {
    resolved_projects_root(app)
}

pub fn create_project_dirs_with_suffix(
    app: &AppHandle,
    suffix: Option<&str>,
) -> Result<(String, PathBuf, PathBuf), String> {
    let root = projects_root(app)?;
    let base_id = Local::now().format("%Y%m%d_%H%M%S").to_string();
    let id = match suffix {
        Some(s) if !s.is_empty() => format!("{base_id}_{s}"),
        _ => base_id,
    };
    let project_dir = root.join(&id);
    let raw_dir = project_dir.join("raw_data");
    std::fs::create_dir_all(&raw_dir).map_err(|e| format!("Failed to create raw_data dir: {e}"))?;
    Ok((id, project_dir, raw_dir))
}

fn dir_size_bytes(path: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let p = entry.path();
        if let Ok(meta) = entry.metadata() {
            if meta.is_dir() {
                total = total.saturating_add(dir_size_bytes(&p));
            } else {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

/// Single-pass directory disk usage + `thumb.jpg` detection (avoids 4x redundant scans per project).
fn populate_disk_usage(manifest: &mut ProjectManifest, dir: &Path) {
    let mut raw_bytes = 0u64;
    let mut total_bytes = 0u64;
    let mut raw_dir_exists = false;
    let mut found_thumb: Option<String> = None;

    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let p = entry.path();
            if let Ok(meta) = entry.metadata() {
                if meta.is_dir() {
                    let sub_bytes = dir_size_bytes(&p);
                    total_bytes = total_bytes.saturating_add(sub_bytes);
                    if file_name.eq_ignore_ascii_case("raw_data") {
                        raw_dir_exists = true;
                        raw_bytes = sub_bytes;
                    }
                } else {
                    total_bytes = total_bytes.saturating_add(meta.len());
                    if file_name.eq_ignore_ascii_case("thumb.jpg") && meta.len() > 0 {
                        found_thumb = Some(p.to_string_lossy().into_owned());
                    }
                }
            }
        }
    }

    manifest.raw_size_bytes = raw_bytes;
    manifest.total_size_bytes = total_bytes;
    manifest.raw_cleaned = !raw_dir_exists && manifest.export_path.is_some();
    manifest.thumbnail_path = found_thumb;
}

pub fn save_manifest(manifest: &ProjectManifest) -> Result<(), String> {
    let path = PathBuf::from(&manifest.project_dir).join("project.json");
    let json = serde_json::to_string_pretty(manifest)
        .map_err(|e| format!("Failed to serialize manifest: {e}"))?;
    std::fs::write(&path, json).map_err(|e| format!("Failed to write project.json: {e}"))
}

fn load_manifest_raw(project_dir: &Path) -> Result<ProjectManifest, String> {
    let path = project_dir.join("project.json");
    let raw = std::fs::read_to_string(&path).map_err(|e| format!("Read manifest failed: {e}"))?;
    serde_json::from_str(&raw).map_err(|e| format!("Parse manifest failed: {e}"))
}

pub fn load_manifest(project_dir: &Path) -> Result<ProjectManifest, String> {
    let mut m = load_manifest_raw(project_dir)?;
    populate_disk_usage(&mut m, project_dir);
    Ok(m)
}

/// Repair absolute file paths inside a manifest if the project folder was moved or opened from another drive.
pub fn repair_manifest_paths(manifest: &mut ProjectManifest, actual_dir: &Path) -> bool {
    let mut changed = false;
    let actual_str = actual_dir.to_string_lossy().into_owned();
    if manifest.project_dir != actual_str {
        manifest.project_dir = actual_str;
        changed = true;
    }

    let raw_dir = actual_dir.join("raw_data");
    let fix_req = |cur: &mut String, fallback: PathBuf| -> bool {
        if !Path::new(cur.as_str()).exists() && fallback.exists() {
            *cur = fallback.to_string_lossy().into_owned();
            return true;
        }
        false
    };
    let fix_opt = |cur: &mut Option<String>, fallback: PathBuf| -> bool {
        if let Some(ref p) = cur {
            if !Path::new(p.as_str()).exists() && fallback.exists() {
                *cur = Some(fallback.to_string_lossy().into_owned());
                return true;
            }
        }
        false
    };

    if fix_req(&mut manifest.screen_path, raw_dir.join("screen.mp4")) {
        changed = true;
    }
    if fix_req(
        &mut manifest.mouse_events_path,
        raw_dir.join("mouse_events.ndjson"),
    ) {
        changed = true;
    } else if fix_req(
        &mut manifest.mouse_events_path,
        raw_dir.join("mouse_events.json"),
    ) {
        changed = true;
    }
    if fix_opt(&mut manifest.camera_path, raw_dir.join("camera.mp4")) {
        changed = true;
    }
    if fix_opt(&mut manifest.mic_path, raw_dir.join("mic.wav")) {
        changed = true;
    }
    if fix_opt(&mut manifest.system_audio_path, raw_dir.join("system.wav")) {
        changed = true;
    }
    changed
}

/// Decode percent-encoded UTF-8 header values (sent via JS `encodeURIComponent`).
pub fn percent_decode_utf8(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h1 = (bytes[i + 1] as char).to_digit(16);
            let h2 = (bytes[i + 2] as char).to_digit(16);
            if let (Some(a), Some(b)) = (h1, h2) {
                out.push(((a << 4) | b) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).map_err(|e| format!("Invalid UTF-8 header value: {e}"))
}

fn header_decoded(req: &Request<'_>, name: &str) -> Result<String, String> {
    let raw = req
        .headers()
        .get(name)
        .ok_or_else(|| format!("缺少请求头 {name}"))?
        .to_str()
        .map_err(|e| format!("请求头 {name} 格式无效: {e}"))?;
    percent_decode_utf8(raw)
}

fn raw_body_bytes<'a>(req: &'a Request<'_>) -> Result<&'a [u8], String> {
    match req.body() {
        InvokeBody::Raw(bytes) => Ok(bytes.as_slice()),
        InvokeBody::Json(_) => {
            Err("请使用二进制流 (Uint8Array / ArrayBuffer) 发送文件数据".to_string())
        }
    }
}

fn sanitize_filename(filename: &str, fallback: &str) -> String {
    let safe_name: String = filename
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '_' || *c == '-')
        .collect();
    if safe_name.is_empty() {
        fallback.to_string()
    } else {
        safe_name
    }
}

#[tauri::command]
pub async fn list_projects(app: AppHandle) -> Result<Vec<ProjectManifest>, String> {
    let root = projects_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<ProjectManifest>, String> {
        let mut manifests = Vec::new();
        let entries = std::fs::read_dir(&root).map_err(|e| format!("read_dir failed: {e}"))?;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                if let Ok(mut m) = load_manifest_raw(&path) {
                    if repair_manifest_paths(&mut m, &path) {
                        let _ = save_manifest(&m);
                    }
                    populate_disk_usage(&mut m, &path);
                    manifests.push(m);
                }
            }
        }
        manifests.sort_by(|a, b| b.id.cmp(&a.id));
        Ok(manifests)
    })
    .await
    .map_err(|e| format!("list_projects join error: {e}"))?
}

#[tauri::command]
pub fn open_existing_project(folder_path: String) -> Result<ProjectManifest, String> {
    let dir = PathBuf::from(folder_path.trim());
    if !dir.join("project.json").exists() {
        return Err("所选目录中未找到 project.json（请选择 CueCast 录制项目文件夹）".to_string());
    }
    let mut manifest = load_manifest_raw(&dir)?;
    if repair_manifest_paths(&mut manifest, &dir) {
        let _ = save_manifest(&manifest);
    }
    if !Path::new(&manifest.screen_path).exists() {
        return Err(format!("项目缺少屏录视频文件: {}", manifest.screen_path));
    }
    populate_disk_usage(&mut manifest, &dir);
    Ok(manifest)
}

#[tauri::command]
pub async fn import_external_video(
    app: AppHandle,
    video_path: String,
    copy_to_project: Option<bool>,
) -> Result<ProjectManifest, String> {
    let src = PathBuf::from(video_path.trim());
    if !src.exists() || !src.is_file() {
        return Err("选择的视频文件不存在".to_string());
    }
    let should_copy = copy_to_project.unwrap_or(false);

    let root = projects_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<ProjectManifest, String> {
        let id = format!("import_{}", Local::now().format("%Y%m%d_%H%M%S"));
        let project_dir = root.join(&id);
        let raw_dir = project_dir.join("raw_data");
        std::fs::create_dir_all(&raw_dir)
            .map_err(|e| format!("创建导入项目目录失败: {e}"))?;

        let ext = src
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("mp4")
            .to_ascii_lowercase();

        // Zero-copy direct file reference by default (instant import, 0 extra disk space!)
        let screen_path = if should_copy {
            let dest_filename =
                if matches!(ext.as_str(), "mp4" | "mov" | "m4v" | "webm" | "mkv") {
                    format!("screen.{ext}")
                } else {
                    "screen.mp4".to_string()
                };
            let dst = raw_dir.join(&dest_filename);
            std::fs::copy(&src, &dst)
                .map_err(|e| format!("复制外部视频到项目目录失败: {e}"))?;
            dst
        } else {
            src.clone()
        };

        let mouse_events_path = raw_dir.join("mouse_events.json");
        std::fs::write(&mouse_events_path, r#"{"events":[]}"#)
            .map_err(|e| format!("创建空事件轨失败: {e}"))?;

        let stem = src
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("外部视频")
            .to_string();

        let mut manifest = ProjectManifest {
            id,
            name: format!("导入 · {stem}"),
            created_at: Local::now().to_rfc3339(),
            target_kind: "import".to_string(),
            target_name: stem,
            bounds: CaptureBounds {
                x: 0,
                y: 0,
                width: 1920,
                height: 1080,
            },
            crop_rect: None,
            duration_ms: 0,
            screen_frames: 0,
            mouse_event_count: 0,
            project_dir: project_dir.to_string_lossy().into_owned(),
            screen_path: screen_path.to_string_lossy().into_owned(),
            camera_path: None,
            mic_path: None,
            system_audio_path: None,
            mouse_events_path: mouse_events_path.to_string_lossy().into_owned(),
            export_path: None,
            camera_offset_ms: 0,
            raw_size_bytes: 0,
            total_size_bytes: 0,
            raw_cleaned: false,
            external_source: !should_copy,
            paused_ranges: Vec::new(),
            session_group_id: None,
            segment_index: None,
            thumbnail_path: None,
        };

        populate_disk_usage(&mut manifest, &project_dir);
        save_manifest(&manifest)?;
        Ok(manifest)
    })
    .await
    .map_err(|e| format!("import_external_video join error: {e}"))?
}

/// Persist probed real duration & resolution (especially for external imported videos).
#[tauri::command]
pub fn update_project_metadata(
    project_dir: String,
    duration_ms: u64,
    width: i32,
    height: i32,
) -> Result<ProjectManifest, String> {
    let dir = PathBuf::from(&project_dir);
    let mut manifest = load_manifest(&dir)?;
    let mut changed = false;
    if duration_ms > 0 && manifest.duration_ms != duration_ms {
        manifest.duration_ms = duration_ms;
        changed = true;
    }
    if width > 0
        && height > 0
        && (manifest.bounds.width != width || manifest.bounds.height != height)
    {
        manifest.bounds.width = width;
        manifest.bounds.height = height;
        changed = true;
    }
    if changed {
        save_manifest(&manifest)?;
    }
    populate_disk_usage(&mut manifest, &dir);
    Ok(manifest)
}

/// Safely delete raw_data/ to reclaim ~85% disk space ONLY AFTER a final exported MP4 exists.
#[tauri::command]
pub fn cleanup_project_raw_data(project_dir: String) -> Result<ProjectManifest, String> {
    let dir = PathBuf::from(&project_dir);
    let mut manifest = load_manifest(&dir)?;
    let Some(ref export_path) = manifest.export_path else {
        return Err("请先导出成片 MP4，确认成品无误后再清理原始分轨素材".to_string());
    };
    if !Path::new(export_path).exists() {
        return Err("未找到已导出的成品 MP4，已阻止清理以防误删原始素材".to_string());
    }

    let raw_dir = dir.join("raw_data");
    if raw_dir.exists() {
        std::fs::remove_dir_all(&raw_dir)
            .map_err(|e| format!("清理 raw_data 目录失败（请确认没有播放器占用文件）: {e}"))?;
    }

    manifest.screen_path = export_path.clone();
    manifest.camera_path = None;
    manifest.mic_path = None;
    manifest.system_audio_path = None;
    manifest.crop_rect = None;
    manifest.raw_cleaned = true;
    populate_disk_usage(&mut manifest, &dir);
    save_manifest(&manifest)?;
    Ok(manifest)
}

/// Safely delete a single CueCast project directory (verifies `project.json` exists and never touches parent root).
pub fn delete_project_dir_safe(dir: &Path, projects_root_dir: Option<&Path>) -> Result<(), String> {
    if !dir.exists() || !dir.is_dir() {
        return Err("该项目文件夹不存在或已被删除".to_string());
    }
    if !dir.join("project.json").is_file() {
        return Err("安全拦截：目标目录不是有效的 CueCast 项目文件夹（缺少 project.json）".to_string());
    }
    if let (Ok(canon_dir), Some(root)) = (std::fs::canonicalize(dir), projects_root_dir) {
        if let Ok(canon_root) = std::fs::canonicalize(root) {
            if canon_dir == canon_root {
                return Err("安全拦截：禁止删除项目根目录".to_string());
            }
        }
    }
    std::fs::remove_dir_all(dir)
        .map_err(|e| format!("删除项目失败（请确认没有播放器或程序占用该视频文件）: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn delete_project(app: AppHandle, project_dir: String) -> Result<(), String> {
    let dir = PathBuf::from(project_dir.trim());
    let root = projects_root(&app).ok();
    tauri::async_runtime::spawn_blocking(move || delete_project_dir_safe(&dir, root.as_deref()))
        .await
        .map_err(|e| format!("delete_project join error: {e}"))?
}

#[tauri::command]
pub fn open_folder(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer.exe")
            .arg(&path)
            .spawn()
            .map_err(|e| format!("Failed to open explorer: {e}"))?;
    }
    Ok(())
}

/// Reveal a specific file in Windows Explorer with the file highlighted (`/select,<path>`).
#[tauri::command]
pub fn reveal_in_explorer(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let p = Path::new(path.trim());
        if p.exists() && p.is_file() {
            std::process::Command::new("explorer.exe")
                .arg(format!("/select,{}", p.to_string_lossy()))
                .spawn()
                .map_err(|e| format!("定位文件失败: {e}"))?;
        } else if let Some(parent) = p.parent().filter(|d| d.exists()) {
            std::process::Command::new("explorer.exe")
                .arg(parent)
                .spawn()
                .map_err(|e| format!("打开目录失败: {e}"))?;
        } else {
            return Err("目标文件或目录不存在".to_string());
        }
    }
    Ok(())
}

/// Open a text/subtitle/video file directly with the default Windows application (e.g. Notepad for .txt).
#[tauri::command]
pub fn open_file(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("cmd")
            .creation_flags(CREATE_NO_WINDOW)
            .args(["/C", "start", "", &path])
            .spawn()
            .map_err(|e| format!("打开文件失败: {e}"))?;
    }
    Ok(())
}

/// Atomically write JPEG thumbnail bytes to `<project_dir>/thumb.jpg`.
pub fn write_thumbnail_bytes(dir: &Path, data: &[u8]) -> Result<PathBuf, String> {
    if data.is_empty() || data.len() > 2 * 1024 * 1024 {
        return Err("缩略图大小无效".to_string());
    }
    if !dir.exists() || !dir.is_dir() {
        return Err("项目目录不存在".to_string());
    }
    let tmp_path = dir.join(".thumb.jpg.tmp");
    let final_path = dir.join("thumb.jpg");
    std::fs::write(&tmp_path, data).map_err(|e| format!("写入缩略图临时文件失败: {e}"))?;
    if final_path.exists() {
        let _ = std::fs::remove_file(&final_path);
    }
    std::fs::rename(&tmp_path, &final_path).map_err(|e| format!("保存缩略图失败: {e}"))?;
    Ok(final_path)
}

/// Zero-copy binary IPC thumbnail saver so Project Library loads pure `<img>` tags (0 video decoders).
#[tauri::command]
pub fn save_project_thumbnail(request: Request<'_>) -> Result<String, String> {
    let project_dir = header_decoded(&request, "x-project-dir")?;
    let data = raw_body_bytes(&request)?;
    let path = write_thumbnail_bytes(Path::new(&project_dir), data)?;
    Ok(path.to_string_lossy().into_owned())
}

/// Zero-copy binary IPC camera track saver.
#[tauri::command]
pub fn save_camera_track(request: Request<'_>) -> Result<ProjectManifest, String> {
    let project_dir = header_decoded(&request, "x-project-dir")?;
    let camera_offset_ms: i64 = header_decoded(&request, "x-camera-offset-ms")?
        .parse()
        .unwrap_or(0);
    let data = raw_body_bytes(&request)?;

    let dir = PathBuf::from(&project_dir);
    let raw_dir = dir.join("raw_data");
    std::fs::create_dir_all(&raw_dir).map_err(|e| format!("create raw_data failed: {e}"))?;
    let cam_path = raw_dir.join("camera.mp4");
    std::fs::write(&cam_path, data).map_err(|e| format!("write camera.mp4 failed: {e}"))?;

    let mut manifest = load_manifest(&dir)?;
    manifest.camera_path = Some(cam_path.to_string_lossy().into_owned());
    manifest.camera_offset_ms = camera_offset_ms;
    populate_disk_usage(&mut manifest, &dir);
    save_manifest(&manifest)?;
    Ok(manifest)
}

#[tauri::command]
pub fn read_file_bytes(path: String) -> Result<Vec<u8>, String> {
    std::fs::read(&path).map_err(|e| format!("Failed to read file {path}: {e}"))
}

#[tauri::command]
pub fn read_text_file_if_exists(path: String) -> Result<Option<String>, String> {
    let p = Path::new(&path);
    if !p.exists() || !p.is_file() {
        return Ok(None);
    }
    let content = std::fs::read_to_string(p).map_err(|e| format!("读取文本文件失败: {e}"))?;
    Ok(Some(content))
}

/// Zero-copy binary IPC final MP4 export saver (for small/medium BufferTarget exports).
#[tauri::command]
pub fn save_project_export(request: Request<'_>) -> Result<ProjectManifest, String> {
    let project_dir = header_decoded(&request, "x-project-dir")?;
    let filename = header_decoded(&request, "x-filename")?;
    let data = raw_body_bytes(&request)?;

    let dir = PathBuf::from(&project_dir);
    let final_name = sanitize_filename(&filename, "final.mp4");
    let out_path = dir.join(final_name);
    std::fs::write(&out_path, data).map_err(|e| format!("write export failed: {e}"))?;

    let mut manifest = load_manifest(&dir)?;
    manifest.export_path = Some(out_path.to_string_lossy().into_owned());
    populate_disk_usage(&mut manifest, &dir);
    save_manifest(&manifest)?;
    Ok(manifest)
}

/// Open a streaming disk writer for multi-hour MP4 exports (constant RAM usage!).
#[tauri::command]
pub fn export_stream_open(
    state: State<'_, ExportStreamState>,
    project_dir: String,
    filename: String,
) -> Result<u64, String> {
    let dir = PathBuf::from(&project_dir);
    let final_name = sanitize_filename(&filename, "final.mp4");
    let out_path = dir.join(final_name);
    let file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&out_path)
        .map_err(|e| format!("创建流式导出文件失败: {e}"))?;

    let id = state.next_id.fetch_add(1, Ordering::SeqCst);
    let mut guard = state
        .streams
        .lock()
        .map_err(|_| "ExportStreamState lock poisoned".to_string())?;
    guard.insert(
        id,
        ExportStreamEntry {
            file,
            project_dir: dir,
            out_path,
        },
    );
    Ok(id)
}

/// Write a zero-copy binary chunk at exact byte offset `x-position` into an open export stream.
#[tauri::command]
pub fn export_stream_write(
    state: State<'_, ExportStreamState>,
    request: Request<'_>,
) -> Result<(), String> {
    let stream_id: u64 = header_decoded(&request, "x-stream-id")?
        .parse()
        .map_err(|_| "x-stream-id 无效".to_string())?;
    let position: u64 = header_decoded(&request, "x-position")?
        .parse()
        .map_err(|_| "x-position 无效".to_string())?;
    let data = raw_body_bytes(&request)?;

    let mut guard = state
        .streams
        .lock()
        .map_err(|_| "ExportStreamState lock poisoned".to_string())?;
    let entry = guard
        .get_mut(&stream_id)
        .ok_or_else(|| "导出文件流已关闭或不存在".to_string())?;
    entry
        .file
        .seek(SeekFrom::Start(position))
        .map_err(|e| format!("seek 导出文件失败: {e}"))?;
    entry
        .file
        .write_all(data)
        .map_err(|e| format!("写入导出分块失败: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn export_stream_finish(
    state: State<'_, ExportStreamState>,
    stream_id: u64,
) -> Result<ProjectManifest, String> {
    let entry = {
        let mut guard = state
            .streams
            .lock()
            .map_err(|_| "ExportStreamState lock poisoned".to_string())?;
        guard
            .remove(&stream_id)
            .ok_or_else(|| "导出文件流不存在".to_string())?
    };

    entry
        .file
        .sync_all()
        .map_err(|e| format!("刷新导出文件到磁盘失败: {e}"))?;
    drop(entry.file);

    let mut manifest = load_manifest(&entry.project_dir)?;
    manifest.export_path = Some(entry.out_path.to_string_lossy().into_owned());
    populate_disk_usage(&mut manifest, &entry.project_dir);
    save_manifest(&manifest)?;
    Ok(manifest)
}

#[tauri::command]
pub fn export_stream_abort(state: State<'_, ExportStreamState>, stream_id: u64) -> Result<(), String> {
    let removed = state
        .streams
        .lock()
        .ok()
        .and_then(|mut g| g.remove(&stream_id));
    if let Some(entry) = removed {
        drop(entry.file);
        let _ = std::fs::remove_file(&entry.out_path);
    }
    Ok(())
}

/// Open a streaming disk writer for live webcam fMP4 (constant RAM even for 24h–72h recordings!).
#[tauri::command]
pub fn camera_stream_open(
    state: State<'_, ExportStreamState>,
    project_dir: String,
) -> Result<u64, String> {
    let dir = PathBuf::from(&project_dir);
    let raw_dir = dir.join("raw_data");
    std::fs::create_dir_all(&raw_dir).map_err(|e| format!("创建 raw_data 目录失败: {e}"))?;
    let cam_path = raw_dir.join("camera.mp4");
    let file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&cam_path)
        .map_err(|e| format!("创建流式摄像头文件失败: {e}"))?;

    let id = state.next_id.fetch_add(1, Ordering::SeqCst);
    let mut guard = state
        .streams
        .lock()
        .map_err(|_| "ExportStreamState lock poisoned".to_string())?;
    guard.insert(
        id,
        ExportStreamEntry {
            file,
            project_dir: dir,
            out_path: cam_path,
        },
    );
    Ok(id)
}

#[tauri::command]
pub fn camera_stream_write(
    state: State<'_, ExportStreamState>,
    request: Request<'_>,
) -> Result<(), String> {
    export_stream_write(state, request)
}

/// Finalize a streamed camera.mp4 and attach it to project.json (only if project.json already exists;
/// otherwise returns the file path so attach_camera_track_to_manifest can link it once stop_recording completes!).
#[tauri::command]
pub fn camera_stream_finish(
    state: State<'_, ExportStreamState>,
    stream_id: u64,
    camera_offset_ms: i64,
) -> Result<Option<ProjectManifest>, String> {
    let entry = {
        let mut guard = state
            .streams
            .lock()
            .map_err(|_| "ExportStreamState lock poisoned".to_string())?;
        guard
            .remove(&stream_id)
            .ok_or_else(|| "摄像头流式句柄不存在".to_string())?
    };

    let _ = entry.file.sync_data();
    let file_len = entry.file.metadata().map(|m| m.len()).unwrap_or(0);
    drop(entry.file);

    if file_len == 0 {
        let _ = std::fs::remove_file(&entry.out_path);
        return Ok(None);
    }

    if entry.project_dir.join("project.json").exists() {
        let mut manifest = load_manifest(&entry.project_dir)?;
        manifest.camera_path = Some(entry.out_path.to_string_lossy().into_owned());
        manifest.camera_offset_ms = camera_offset_ms;
        populate_disk_usage(&mut manifest, &entry.project_dir);
        save_manifest(&manifest)?;
        Ok(Some(manifest))
    } else {
        Ok(None)
    }
}

#[tauri::command]
pub fn attach_camera_track_to_manifest(
    project_dir: String,
    camera_offset_ms: i64,
) -> Result<ProjectManifest, String> {
    let dir = PathBuf::from(&project_dir);
    let cam_path = dir.join("raw_data").join("camera.mp4");
    let mut manifest = load_manifest(&dir)?;
    if cam_path.exists() && std::fs::metadata(&cam_path).map(|m| m.len()).unwrap_or(0) > 0 {
        manifest.camera_path = Some(cam_path.to_string_lossy().into_owned());
        manifest.camera_offset_ms = camera_offset_ms;
        populate_disk_usage(&mut manifest, &dir);
        save_manifest(&manifest)?;
    }
    Ok(manifest)
}

#[tauri::command]
pub fn camera_stream_abort(
    state: State<'_, ExportStreamState>,
    stream_id: u64,
) -> Result<(), String> {
    export_stream_abort(state, stream_id)
}

/// Query free disk space (in MiB) on the volume containing `path`.
pub fn query_disk_free_mb(path: &Path) -> Option<u64> {
    #[cfg(target_os = "windows")]
    unsafe {
        use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
        let wide: Vec<u16> = path
            .to_string_lossy()
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let mut free_avail: u64 = 0;
        let mut total_bytes: u64 = 0;
        let mut total_free: u64 = 0;
        let ok = GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free_avail,
            &mut total_bytes,
            &mut total_free,
        );
        if ok != 0 {
            return Some(free_avail / (1024 * 1024));
        }
        None
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        None
    }
}

#[tauri::command]
pub fn get_disk_free_mb(app: AppHandle, path: Option<String>) -> Result<u64, String> {
    let target = match path.filter(|s| !s.trim().is_empty()) {
        Some(p) => PathBuf::from(p),
        None => projects_root(&app)?,
    };
    query_disk_free_mb(&target).ok_or_else(|| "无法读取目标磁盘剩余空间".to_string())
}

#[tauri::command]
pub fn inspect_wav_info(path: String) -> Result<WavMetadata, String> {
    inspect_wav_metadata(Path::new(&path))
}

#[tauri::command]
pub async fn detect_silence_wav(
    path: String,
    threshold_db: f64,
    min_silence_ms: u64,
    padding_ms: Option<u64>,
) -> Result<Vec<SilenceCutRange>, String> {
    let pad = padding_ms.unwrap_or(140);
    tauri::async_runtime::spawn_blocking(move || {
        detect_silence_cuts_streaming(Path::new(&path), threshold_db, min_silence_ms, pad)
    })
    .await
    .map_err(|e| format!("detect_silence_wav join error: {e}"))?
}

/// Stream a frame window `[start_frame, start_frame + frame_count)` from a RIFF/RF64 WAV file
/// as raw interleaved PCM16 little-endian bytes (O(window) RAM for multi-day exports!).
#[tauri::command]
pub fn read_wav_range(
    path: String,
    start_frame: u64,
    frame_count: u64,
) -> Result<tauri::ipc::Response, String> {
    let (_meta, bytes) = read_wav_pcm16_range(Path::new(&path), start_frame, frame_count)?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_percent_decode_utf8_chinese_windows_path() {
        let encoded = "D%3A%5CCueCast%5C%E6%B5%8B%E8%AF%95%E9%A1%B9%E7%9B%AE%5C20261216";
        let decoded = percent_decode_utf8(encoded).unwrap();
        assert_eq!(decoded, r"D:\CueCast\测试项目\20261216");
    }

    #[test]
    fn test_repair_manifest_paths_when_moved() {
        let tmp = std::env::temp_dir().join(format!("cuecast_proj_test_{}", std::process::id()));
        let raw = tmp.join("raw_data");
        std::fs::create_dir_all(&raw).unwrap();
        std::fs::write(raw.join("screen.mp4"), b"mp4").unwrap();
        std::fs::write(raw.join("mouse_events.json"), b"{}").unwrap();

        let mut m = ProjectManifest {
            id: "test".into(),
            name: "test".into(),
            created_at: "2026".into(),
            target_kind: "monitor".into(),
            target_name: "M1".into(),
            bounds: CaptureBounds {
                x: 0,
                y: 0,
                width: 1920,
                height: 1080,
            },
            crop_rect: None,
            duration_ms: 1000,
            screen_frames: 30,
            mouse_event_count: 0,
            project_dir: r"C:\old\nonexistent".into(),
            screen_path: r"C:\old\nonexistent\raw_data\screen.mp4".into(),
            camera_path: None,
            mic_path: None,
            system_audio_path: None,
            mouse_events_path: r"C:\old\nonexistent\raw_data\mouse_events.json".into(),
            export_path: None,
            camera_offset_ms: 0,
            raw_size_bytes: 0,
            total_size_bytes: 0,
            raw_cleaned: false,
            external_source: false,
            paused_ranges: Vec::new(),
            session_group_id: None,
            segment_index: None,
            thumbnail_path: None,
        };

        let changed = repair_manifest_paths(&mut m, &tmp);
        assert!(changed);
        assert_eq!(m.screen_path, raw.join("screen.mp4").to_string_lossy());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_single_pass_disk_usage_and_thumbnail_persistence() {
        let tmp = std::env::temp_dir().join(format!("cuecast_thumb_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let raw = tmp.join("raw_data");
        std::fs::create_dir_all(&raw).unwrap();
        std::fs::write(raw.join("screen.mp4"), vec![1u8; 400]).unwrap();
        std::fs::write(tmp.join("project.json"), vec![2u8; 100]).unwrap();

        let thumb = write_thumbnail_bytes(&tmp, &[0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]).unwrap();
        assert!(thumb.exists());

        let mut m = ProjectManifest {
            id: "thumb_test".into(),
            name: "thumb_test".into(),
            created_at: "2026".into(),
            target_kind: "monitor".into(),
            target_name: "M1".into(),
            bounds: CaptureBounds {
                x: 0,
                y: 0,
                width: 1920,
                height: 1080,
            },
            crop_rect: None,
            duration_ms: 1000,
            screen_frames: 30,
            mouse_event_count: 0,
            project_dir: tmp.to_string_lossy().into_owned(),
            screen_path: raw.join("screen.mp4").to_string_lossy().into_owned(),
            camera_path: None,
            mic_path: None,
            system_audio_path: None,
            mouse_events_path: raw.join("mouse_events.ndjson").to_string_lossy().into_owned(),
            export_path: None,
            camera_offset_ms: 0,
            raw_size_bytes: 0,
            total_size_bytes: 0,
            raw_cleaned: false,
            external_source: false,
            paused_ranges: Vec::new(),
            session_group_id: None,
            segment_index: None,
            thumbnail_path: None,
        };

        populate_disk_usage(&mut m, &tmp);
        assert_eq!(m.raw_size_bytes, 400);
        assert_eq!(m.total_size_bytes, 400 + 100 + 6);
        assert_eq!(
            m.thumbnail_path.as_deref(),
            Some(thumb.to_string_lossy().as_ref())
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_delete_project_dir_safety() {
        let base = std::env::temp_dir().join(format!("cuecast_del_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let invalid_dir = base.join("not_a_project");
        let valid_dir = base.join("20261218_214800");
        std::fs::create_dir_all(&invalid_dir).unwrap();
        std::fs::create_dir_all(valid_dir.join("raw_data")).unwrap();
        std::fs::write(valid_dir.join("project.json"), b"{}").unwrap();
        std::fs::write(valid_dir.join("thumb.jpg"), b"jpg").unwrap();

        // Must refuse folder without project.json
        assert!(delete_project_dir_safe(&invalid_dir, Some(&base)).is_err());
        assert!(invalid_dir.exists());

        // Must refuse root directory itself even if it somehow had a project.json
        std::fs::write(base.join("project.json"), b"{}").unwrap();
        assert!(delete_project_dir_safe(&base, Some(&base)).is_err());

        // Must cleanly delete valid project directory
        delete_project_dir_safe(&valid_dir, Some(&base)).unwrap();
        assert!(!valid_dir.exists());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_query_disk_free_mb_and_log_rotation() {
        let tmp_dir = std::env::temp_dir();
        let free = query_disk_free_mb(&tmp_dir);
        assert!(free.unwrap_or(0) > 0, "expected positive free disk MB");

        let log_file = tmp_dir.join(format!("cuecast_rot_{}.log", std::process::id()));
        let old_file = log_file.with_extension("log.old");
        let _ = std::fs::remove_file(&log_file);
        let _ = std::fs::remove_file(&old_file);
        std::fs::write(&log_file, vec![b'a'; 256]).unwrap();
        crate::rotate_log_if_needed(&log_file, 128);
        assert!(!log_file.exists());
        assert!(old_file.exists());
        let _ = std::fs::remove_file(&old_file);
    }
}
