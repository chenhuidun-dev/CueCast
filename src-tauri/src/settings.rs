use crate::voice_asr::{
    is_model_ready, is_sensevoice_ready, MODEL_FOLDER_NAME, SENSEVOICE_FOLDER_NAME,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HotkeyConfig {
    pub toggle_recording: String,
    pub toggle_prompter: String,
    pub toggle_scroll: String,
    pub toggle_click_through: String,
}

impl Default for HotkeyConfig {
    fn default() -> Self {
        Self {
            toggle_recording: "Alt+Shift+R".to_string(),
            toggle_prompter: "Alt+T".to_string(),
            toggle_scroll: "Alt+Space".to_string(),
            toggle_click_through: "Alt+P".to_string(),
        }
    }
}

fn default_close_behavior() -> String {
    "ask".to_string()
}

fn default_font_size() -> u32 {
    22
}
fn default_line_height() -> f32 {
    1.35
}
fn default_opacity() -> f32 {
    0.9
}
fn default_scroll_speed() -> u32 {
    38
}
fn default_text_align() -> String {
    "center".to_string()
}
fn default_true() -> bool {
    true
}
fn default_ai_provider() -> String {
    "deepseek".to_string()
}
fn default_ai_base_url() -> String {
    "https://api.deepseek.com".to_string()
}
fn default_ai_model() -> String {
    "deepseek-chat".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct AiProviderProfile {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
}

impl Default for AiProviderProfile {
    fn default() -> Self {
        Self {
            base_url: String::new(),
            api_key: String::new(),
            model: String::new(),
        }
    }
}

pub fn default_ai_profiles() -> HashMap<String, AiProviderProfile> {
    let mut map = HashMap::new();
    map.insert(
        "deepseek".to_string(),
        AiProviderProfile {
            base_url: "https://api.deepseek.com".to_string(),
            api_key: String::new(),
            model: "deepseek-chat".to_string(),
        },
    );
    map.insert(
        "openai".to_string(),
        AiProviderProfile {
            base_url: "https://api.openai.com/v1".to_string(),
            api_key: String::new(),
            model: "gpt-4o-mini".to_string(),
        },
    );
    map.insert(
        "ollama".to_string(),
        AiProviderProfile {
            base_url: "http://localhost:11434/v1".to_string(),
            api_key: String::new(),
            model: "qwen2.5:7b".to_string(),
        },
    );
    map.insert(
        "custom".to_string(),
        AiProviderProfile {
            base_url: String::new(),
            api_key: String::new(),
            model: String::new(),
        },
    );
    map
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct PrompterConfig {
    #[serde(default = "default_font_size")]
    pub font_size: u32,
    #[serde(default = "default_line_height")]
    pub line_height: f32,
    #[serde(default = "default_opacity")]
    pub opacity: f32,
    #[serde(default = "default_scroll_speed")]
    pub scroll_speed: u32,
    #[serde(default = "default_text_align")]
    pub text_align: String, // "center" | "left"
    #[serde(default)]
    pub mirror_horizontal: bool,
    #[serde(default = "default_true")]
    pub show_guide_line: bool,
    #[serde(default)]
    pub auto_show_on_record: bool,
    #[serde(default = "default_true")]
    pub auto_scroll_on_record: bool,
    #[serde(default = "default_true")]
    pub auto_hide_on_stop: bool,
    #[serde(default = "default_ai_provider")]
    pub ai_provider: String, // "deepseek" | "openai" | "ollama" | "custom"
    #[serde(default = "default_ai_base_url")]
    pub ai_base_url: String,
    #[serde(default)]
    pub ai_api_key: String,
    #[serde(default = "default_ai_model")]
    pub ai_model: String,
    /// Strictly isolated per-provider AI credentials & endpoints so DeepSeek / ChatGPT / Ollama never overwrite each other.
    #[serde(default = "default_ai_profiles")]
    pub ai_profiles: HashMap<String, AiProviderProfile>,
}

impl Default for PrompterConfig {
    fn default() -> Self {
        Self {
            font_size: default_font_size(),
            line_height: default_line_height(),
            opacity: default_opacity(),
            scroll_speed: default_scroll_speed(),
            text_align: default_text_align(),
            mirror_horizontal: false,
            show_guide_line: true,
            auto_show_on_record: false,
            auto_scroll_on_record: true,
            auto_hide_on_stop: true,
            ai_provider: default_ai_provider(),
            ai_base_url: default_ai_base_url(),
            ai_api_key: String::new(),
            ai_model: default_ai_model(),
            ai_profiles: default_ai_profiles(),
        }
    }
}

impl PrompterConfig {
    pub fn sanitized(mut self) -> Self {
        self.font_size = self.font_size.clamp(14, 44);
        self.line_height = if self.line_height.is_finite() {
            (self.line_height.clamp(1.1, 2.4) * 100.0).round() / 100.0
        } else {
            default_line_height()
        };
        self.opacity = if self.opacity.is_finite() {
            self.opacity.clamp(0.3, 1.0)
        } else {
            default_opacity()
        };
        self.scroll_speed = self.scroll_speed.clamp(8, 140);
        if self.text_align != "left" && self.text_align != "center" {
            self.text_align = default_text_align();
        }
        if !matches!(
            self.ai_provider.as_str(),
            "deepseek" | "openai" | "ollama" | "custom"
        ) {
            self.ai_provider = default_ai_provider();
        }

        // Ensure all 4 isolated provider slots exist with clean trimmed fields
        let defaults = default_ai_profiles();
        for (k, def_prof) in defaults {
            let entry = self.ai_profiles.entry(k).or_insert_with(|| def_prof.clone());
            entry.base_url = entry.base_url.trim().to_string();
            entry.api_key = entry.api_key.trim().to_string();
            entry.model = entry.model.trim().to_string();
            if entry.base_url.is_empty() && !def_prof.base_url.is_empty() {
                entry.base_url = def_prof.base_url;
            }
            if entry.model.is_empty() && !def_prof.model.is_empty() {
                entry.model = def_prof.model;
            }
        }

        // Migrate legacy flat fields into the active provider slot if that slot had no key yet
        let flat_key = self.ai_api_key.trim().to_string();
        if let Some(active) = self.ai_profiles.get_mut(&self.ai_provider) {
            if active.api_key.is_empty() && !flat_key.is_empty() {
                active.api_key = flat_key;
            }
            self.ai_base_url = active.base_url.clone();
            self.ai_api_key = active.api_key.clone();
            self.ai_model = active.model.clone();
        }
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    pub projects_dir: Option<String>,
    pub models_dir: Option<String>,
    pub hotkeys: HotkeyConfig,
    #[serde(default = "default_close_behavior")]
    pub close_behavior: String, // "ask" | "minimize" | "exit"
    /// Auto rolling segment duration in minutes (0 = disabled by default; e.g. 60/120/180/300 or custom).
    #[serde(default)]
    pub auto_segment_minutes: u32,
    #[serde(default)]
    pub prompter: PrompterConfig,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            projects_dir: None,
            models_dir: None,
            hotkeys: HotkeyConfig::default(),
            close_behavior: default_close_behavior(),
            auto_segment_minutes: 0,
            prompter: PrompterConfig::default(),
        }
    }
}

fn settings_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .or_else(|_| app.path().app_local_data_dir())
        .map_err(|e| format!("resolve app_config_dir failed: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("create config dir failed: {e}"))?;
    Ok(dir.join("settings.json"))
}

pub fn load_settings(app: &AppHandle) -> AppSettings {
    if let Ok(path) = settings_file_path(app) {
        if let Ok(raw) = std::fs::read_to_string(path) {
            if let Ok(mut cfg) = serde_json::from_str::<AppSettings>(&raw) {
                cfg.prompter = cfg.prompter.sanitized();
                return cfg;
            }
        }
    }
    AppSettings::default()
}

pub fn save_settings(app: &AppHandle, settings: &AppSettings) -> Result<(), String> {
    let path = settings_file_path(app)?;
    let json = serde_json::to_string_pretty(settings)
        .map_err(|e| format!("serialize settings failed: {e}"))?;
    std::fs::write(&path, json).map_err(|e| format!("write settings.json failed: {e}"))
}

pub fn default_models_root(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_local_data_dir()
        .or_else(|_| app.path().video_dir())
        .map_err(|e| format!("resolve app_local_data_dir failed: {e}"))?;
    Ok(base.join("models"))
}

pub fn resolved_projects_root(app: &AppHandle) -> Result<PathBuf, String> {
    let cfg = load_settings(app);
    let root = if let Some(custom) = cfg.projects_dir.filter(|s| !s.trim().is_empty()) {
        PathBuf::from(custom.trim())
    } else {
        let base = app
            .path()
            .video_dir()
            .or_else(|_| app.path().app_data_dir())
            .map_err(|e| format!("resolve video_dir failed: {e}"))?;
        base.join("CueCast").join("projects")
    };
    std::fs::create_dir_all(&root).map_err(|e| format!("create projects dir failed: {e}"))?;
    Ok(root)
}

pub fn resolved_models_root(app: &AppHandle) -> Result<PathBuf, String> {
    let cfg = load_settings(app);
    let root = if let Some(custom) = cfg.models_dir.filter(|s| !s.trim().is_empty()) {
        PathBuf::from(custom.trim())
    } else {
        default_models_root(app)?
    };
    std::fs::create_dir_all(&root).map_err(|e| format!("create models dir failed: {e}"))?;
    Ok(root)
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| format!("创建目录失败 {}: {e}", dst.display()))?;
    let entries =
        std::fs::read_dir(src).map_err(|e| format!("读取目录失败 {}: {e}", src.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("遍历目录项失败: {e}"))?;
        let file_type = entry
            .file_type()
            .map_err(|e| format!("读取文件类型失败: {e}"))?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else if file_type.is_file() {
            std::fs::copy(&src_path, &dst_path).map_err(|e| {
                format!(
                    "复制文件失败 {} -> {}: {e}",
                    src_path.display(),
                    dst_path.display()
                )
            })?;
        }
    }
    Ok(())
}

fn migrate_single_model(
    old_dir: &Path,
    new_dir: &Path,
    new_root: &Path,
    validator: fn(&Path) -> bool,
) -> Result<bool, String> {
    if old_dir == new_dir || !validator(old_dir) || validator(new_dir) {
        return Ok(false);
    }
    std::fs::create_dir_all(new_root)
        .map_err(|e| format!("无法创建新模型目录 {}: {e}", new_root.display()))?;
    if std::fs::rename(old_dir, new_dir).is_err() {
        copy_dir_recursive(old_dir, new_dir)?;
        if !validator(new_dir) {
            return Err("模型复制完成后校验失败，已保留原目录文件".to_string());
        }
        let _ = std::fs::remove_dir_all(old_dir);
    }
    Ok(true)
}

/// Cross-drive safe migration of offline ASR model folders (Zipformer + SenseVoice) from `old_root` to `new_root`.
/// Returns Ok(true) if any model was actually migrated, Ok(false) if no migration was needed.
pub fn migrate_model_between_roots(old_root: &Path, new_root: &Path) -> Result<bool, String> {
    let m1 = migrate_single_model(
        &old_root.join(MODEL_FOLDER_NAME),
        &new_root.join(MODEL_FOLDER_NAME),
        new_root,
        is_model_ready,
    )?;
    let m2 = migrate_single_model(
        &old_root.join(SENSEVOICE_FOLDER_NAME),
        &new_root.join(SENSEVOICE_FOLDER_NAME),
        new_root,
        is_sensevoice_ready,
    )?;
    Ok(m1 || m2)
}

/// On startup, if the user previously changed `models_dir` to an empty folder while the model
/// still sits in the default AppData folder, auto-migrate it seamlessly.
pub fn auto_migrate_legacy_model_on_startup(app: &AppHandle) {
    if let (Ok(default_root), Ok(active_root)) = (default_models_root(app), resolved_models_root(app))
    {
        if default_root != active_root {
            let _ = migrate_model_between_roots(&default_root, &active_root);
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ResolvedSettingsView {
    pub settings: AppSettings,
    pub effective_projects_dir: String,
    pub effective_models_dir: String,
    pub model_ready: bool,
    pub sensevoice_ready: bool,
    pub model_migrated: bool,
}

fn build_settings_view(
    app: &AppHandle,
    model_migrated: bool,
) -> Result<ResolvedSettingsView, String> {
    let settings = load_settings(app);
    let projects_root = resolved_projects_root(app)?;
    let models_root = resolved_models_root(app)?;
    let model_ready = is_model_ready(&models_root.join(MODEL_FOLDER_NAME));
    let sensevoice_ready = is_sensevoice_ready(&models_root.join(SENSEVOICE_FOLDER_NAME))
        || is_sensevoice_ready(&models_root.join("sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17"));
    Ok(ResolvedSettingsView {
        settings,
        effective_projects_dir: projects_root.to_string_lossy().into_owned(),
        effective_models_dir: models_root.to_string_lossy().into_owned(),
        model_ready,
        sensevoice_ready,
        model_migrated,
    })
}

#[tauri::command]
pub fn get_app_settings(app: AppHandle) -> Result<ResolvedSettingsView, String> {
    build_settings_view(&app, false)
}

#[tauri::command]
pub async fn update_storage_paths(
    app: AppHandle,
    projects_dir: Option<String>,
    models_dir: Option<String>,
    migrate_model: Option<bool>,
) -> Result<ResolvedSettingsView, String> {
    let should_migrate = migrate_model.unwrap_or(true);
    let old_models_root = resolved_models_root(&app)?;
    let default_root = default_models_root(&app).ok();

    let mut cfg = load_settings(&app);
    cfg.projects_dir = projects_dir
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    cfg.models_dir = models_dir
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    // Validate new directories can be created
    if let Some(ref p) = cfg.projects_dir {
        std::fs::create_dir_all(p).map_err(|e| format!("无法创建项目目录 {p}: {e}"))?;
    }
    if let Some(ref m) = cfg.models_dir {
        std::fs::create_dir_all(m).map_err(|e| format!("无法创建模型目录 {m}: {e}"))?;
    }

    save_settings(&app, &cfg)?;
    let new_models_root = resolved_models_root(&app)?;

    let migrated = if should_migrate {
        let old_for_task = old_models_root.clone();
        let def_for_task = default_root.clone();
        let new_for_task = new_models_root.clone();
        tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
            if migrate_model_between_roots(&old_for_task, &new_for_task)? {
                return Ok(true);
            }
            if let Some(def_root) = def_for_task {
                if def_root != old_for_task {
                    return migrate_model_between_roots(&def_root, &new_for_task);
                }
            }
            Ok(false)
        })
        .await
        .map_err(|e| format!("模型迁移任务异常: {e}"))??
    } else {
        false
    };

    let view = build_settings_view(&app, migrated)?;
    let _ = app.emit("settings:models-updated", &view);
    Ok(view)
}

#[tauri::command]
pub fn update_close_behavior(
    app: AppHandle,
    behavior: String,
) -> Result<ResolvedSettingsView, String> {
    let normalized = match behavior.as_str() {
        "minimize" | "exit" | "ask" => behavior,
        _ => "ask".to_string(),
    };
    let mut cfg = load_settings(&app);
    cfg.close_behavior = normalized;
    save_settings(&app, &cfg)?;
    build_settings_view(&app, false)
}

#[tauri::command]
pub fn update_auto_segment_minutes(
    app: AppHandle,
    minutes: u32,
) -> Result<ResolvedSettingsView, String> {
    let clamped = minutes.min(24 * 60 * 7); // up to 7 days per segment if custom
    let mut cfg = load_settings(&app);
    cfg.auto_segment_minutes = clamped;
    save_settings(&app, &cfg)?;
    build_settings_view(&app, false)
}

#[tauri::command]
pub fn update_prompter_config(
    app: AppHandle,
    config: PrompterConfig,
) -> Result<ResolvedSettingsView, String> {
    let clean = config.sanitized();
    let mut cfg = load_settings(&app);
    cfg.prompter = clean.clone();
    save_settings(&app, &cfg)?;

    // Apply opacity immediately if prompter window exists
    let _ = crate::prompter::apply_prompter_opacity_if_needed(&app, clean.opacity);
    let _ = app.emit("settings:prompter-updated", &clean);
    build_settings_view(&app, false)
}

#[tauri::command]
pub async fn pick_folder(
    app: AppHandle,
    title: Option<String>,
    default_path: Option<String>,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = app.dialog().file();
        if let Some(t) = title {
            dialog = dialog.set_title(t);
        }
        if let Some(p) = default_path {
            let pb = PathBuf::from(&p);
            if pb.exists() {
                dialog = dialog.set_directory(pb);
            }
        }
        Ok(dialog.blocking_pick_folder().map(|fp| fp.to_string()))
    })
    .await
    .map_err(|e| format!("pick_folder join error: {e}"))?
}

#[tauri::command]
pub async fn pick_video_file(
    app: AppHandle,
    title: Option<String>,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = app
            .dialog()
            .file()
            .add_filter("视频文件", &["mp4", "mov", "m4v", "webm", "mkv"]);
        if let Some(t) = title {
            dialog = dialog.set_title(t);
        }
        Ok(dialog.blocking_pick_file().map(|fp| fp.to_string()))
    })
    .await
    .map_err(|e| format!("pick_video_file join error: {e}"))?
}

#[tauri::command]
pub async fn pick_image_file(
    app: AppHandle,
    title: Option<String>,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = app
            .dialog()
            .file()
            .add_filter("图片文件", &["png", "jpg", "jpeg", "webp"]);
        if let Some(t) = title {
            dialog = dialog.set_title(t);
        }
        Ok(dialog.blocking_pick_file().map(|fp| fp.to_string()))
    })
    .await
    .map_err(|e| format!("pick_image_file join error: {e}"))?
}

#[tauri::command]
pub async fn pick_srt_file(
    app: AppHandle,
    title: Option<String>,
) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = app
            .dialog()
            .file()
            .add_filter("SRT 字幕文件", &["srt"]);
        if let Some(t) = title {
            dialog = dialog.set_title(t);
        }
        Ok(dialog.blocking_pick_file().map(|fp| fp.to_string()))
    })
    .await
    .map_err(|e| format!("pick_srt_file join error: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_migrate_model_between_roots() {
        let tmp = std::env::temp_dir().join(format!(
            "cuecast_migrate_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        let old_root = tmp.join("old_models");
        let new_root = tmp.join("new_models");
        let old_model = old_root.join(MODEL_FOLDER_NAME);
        std::fs::create_dir_all(&old_model).unwrap();
        for f in [
            "encoder-epoch-99-avg-1.int8.onnx",
            "decoder-epoch-99-avg-1.onnx",
            "joiner-epoch-99-avg-1.int8.onnx",
            "tokens.txt",
        ] {
            std::fs::write(old_model.join(f), b"dummy").unwrap();
        }

        let moved = migrate_model_between_roots(&old_root, &new_root).unwrap();
        assert!(moved);
        assert!(is_model_ready(&new_root.join(MODEL_FOLDER_NAME)));
        assert!(!is_model_ready(&old_root.join(MODEL_FOLDER_NAME)));

        // Second call is a no-op
        let moved_again = migrate_model_between_roots(&old_root, &new_root).unwrap();
        assert!(!moved_again);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_prompter_config_defaults_and_legacy_compat() {
        let legacy_json = r#"{"projects_dir": null, "close_behavior": "minimize"}"#;
        let parsed: AppSettings = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(parsed.close_behavior, "minimize");
        assert_eq!(parsed.prompter.font_size, 22);
        assert!((parsed.prompter.line_height - 1.35).abs() < 0.001);
        assert_eq!(parsed.prompter.ai_base_url, "https://api.deepseek.com");
        assert_eq!(parsed.prompter.ai_model, "deepseek-chat");

        let clamped = PrompterConfig {
            font_size: 999,
            line_height: 0.2,
            opacity: 0.05,
            scroll_speed: 500,
            text_align: "invalid".into(),
            ai_base_url: "  ".into(),
            ..PrompterConfig::default()
        }
        .sanitized();
        assert_eq!(clamped.font_size, 44);
        assert!((clamped.line_height - 1.1).abs() < 0.001);
        assert!((clamped.opacity - 0.3).abs() < 0.001);
        assert_eq!(clamped.scroll_speed, 140);
        assert_eq!(clamped.text_align, "center");
        assert_eq!(clamped.ai_base_url, "https://api.deepseek.com");
        assert_eq!(
            clamped.ai_profiles.get("openai").unwrap().base_url,
            "https://api.openai.com/v1"
        );
        assert_eq!(
            clamped.ai_profiles.get("openai").unwrap().model,
            "gpt-4o-mini"
        );
    }
}
