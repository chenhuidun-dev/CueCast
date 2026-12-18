mod capture_audio;
mod capture_screen;
mod mouse_tracker;
mod project;
mod prompter;
mod region_frame;
mod script_tools;
mod settings;
mod voice_asr;
mod voice_matcher;
mod wav_io;

use capture_audio::AudioMeterState;
use capture_screen::RecordingState;
use chrono::Local;
use project::ExportStreamState;
use settings::{load_settings, save_settings, HotkeyConfig};
use std::io::Write;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::{Mutex, OnceLock};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use voice_asr::VoiceAsrState;

static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();
static HOTKEY_WARNINGS: OnceLock<Mutex<Vec<String>>> = OnceLock::new();

#[cfg(target_os = "windows")]
struct SingleInstanceGuard {
    _mutex: isize,
    wakeup_event: isize,
}

#[cfg(target_os = "windows")]
fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Ensures strictly ONE CueCast process runs at a time.
/// If another instance is already running (even minimized to system tray), signals its
/// Named Event so it immediately restores its main window, and returns `None` so this duplicate exits.
#[cfg(target_os = "windows")]
fn acquire_single_instance_or_wakeup() -> Option<SingleInstanceGuard> {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::{
        CreateEventW, CreateMutexW, OpenEventW, SetEvent, EVENT_MODIFY_STATE,
    };

    let mutex_name = to_wide_null("Local\\CueCastStudio_SingleInstance_v1");
    let event_name = to_wide_null("Local\\CueCastStudio_WakeupEvent_v1");

    unsafe {
        let h_mutex = CreateMutexW(std::ptr::null(), 0, mutex_name.as_ptr());
        if h_mutex.is_null() {
            // Fallback: allow running if OS refused mutex creation
            return Some(SingleInstanceGuard {
                _mutex: 0,
                wakeup_event: 0,
            });
        }
        if GetLastError() == ERROR_ALREADY_EXISTS {
            // Signal the primary instance to restore and focus its main window
            let h_ev = OpenEventW(EVENT_MODIFY_STATE, 0, event_name.as_ptr());
            if !h_ev.is_null() {
                let _ = SetEvent(h_ev);
                CloseHandle(h_ev);
            }
            CloseHandle(h_mutex);
            return None;
        }
        let h_ev = CreateEventW(std::ptr::null(), 0, 0, event_name.as_ptr());
        Some(SingleInstanceGuard {
            _mutex: h_mutex as isize,
            wakeup_event: h_ev as isize,
        })
    }
}

pub fn restore_main_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        #[cfg(target_os = "windows")]
        if let Ok(hwnd) = w.hwnd() {
            unsafe {
                use windows_sys::Win32::UI::WindowsAndMessaging::{
                    BringWindowToTop, SetForegroundWindow, SetWindowPos, ShowWindow, HWND_NOTOPMOST,
                    HWND_TOPMOST, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_RESTORE, SW_SHOW,
                };
                ShowWindow(hwnd.0 as _, SW_SHOW);
                ShowWindow(hwnd.0 as _, SW_RESTORE);
                let _ = BringWindowToTop(hwnd.0 as _);
                let _ = SetForegroundWindow(hwnd.0 as _);
                // Brief topmost toggle guarantees foreground focus even when awakened from hidden tray
                let _ = SetWindowPos(
                    hwnd.0 as _,
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
                );
                let _ = SetWindowPos(
                    hwnd.0 as _,
                    HWND_NOTOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
                );
            }
        }
        let _ = w.set_focus();
    }
}

fn perform_clean_exit(app: &AppHandle) {
    if let Some(meter) = app.try_state::<AudioMeterState>() {
        capture_audio::stop_audio_meter_internal(&meter);
    }
    region_frame::hide_hollow_frame();
    let _ = prompter::hide_hud(app.clone());
    let _ = prompter::hide_prompter(app.clone());
    log_diagnostic("CueCast exiting cleanly by user request");
    app.exit(0);
}

#[tauri::command]
fn minimize_to_tray(app: AppHandle, keep_region_frame: Option<bool>) {
    if !keep_region_frame.unwrap_or(false) {
        region_frame::hide_hollow_frame();
    }
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.hide();
    }
}

#[tauri::command]
fn show_main_window(app: AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.set_content_protected(false);
        let _ = w.set_skip_taskbar(false);
    }
    restore_main_window(&app);
}

#[tauri::command]
fn exit_app(app: AppHandle) {
    perform_clean_exit(&app);
}

fn hotkey_warnings_store() -> &'static Mutex<Vec<String>> {
    HOTKEY_WARNINGS.get_or_init(|| Mutex::new(Vec::new()))
}

const MAX_LOG_BYTES: u64 = 10 * 1024 * 1024; // 10 MB auto-rotation for 7x24h runs

pub fn rotate_log_if_needed(path: &std::path::Path, max_bytes: u64) {
    if let Ok(meta) = std::fs::metadata(path) {
        if meta.len() >= max_bytes {
            let old = path.with_extension("log.old");
            let _ = std::fs::remove_file(&old);
            let _ = std::fs::rename(path, &old);
        }
    }
}

pub fn log_diagnostic(msg: &str) {
    if let Some(path) = LOG_PATH.get() {
        rotate_log_if_needed(path, MAX_LOG_BYTES);
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            let ts = Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
            let _ = writeln!(f, "[{ts}] {msg}");
        }
    }
}

fn init_crash_logger(app: &AppHandle) {
    if let Ok(dir) = app
        .path()
        .app_config_dir()
        .or_else(|_| app.path().app_local_data_dir())
    {
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("cuecast.log");
        let _ = LOG_PATH.set(path);
        log_diagnostic(&format!("=== CueCast v{} started ===", env!("CARGO_PKG_VERSION")));

        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let bt = std::backtrace::Backtrace::force_capture();
            log_diagnostic(&format!("PANIC: {info}\nBacktrace:\n{bt}"));
            prev(info);
        }));
    }
}

/// Register all 4 global shortcuts and return any OS conflict warnings instead of swallowing them!
fn register_hotkeys_from_config(
    app: &AppHandle,
    cfg: &HotkeyConfig,
    strict: bool,
) -> Result<Vec<String>, String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    let parse = |s: &str, label: &str| -> Result<Shortcut, String> {
        Shortcut::from_str(s.trim()).map_err(|e| format!("快捷键「{label}」格式无效 ({s}): {e}"))
    };

    let sc_prompter = parse(&cfg.toggle_prompter, "提词显隐")?;
    let sc_click_through = parse(&cfg.toggle_click_through, "鼠标穿透")?;
    let sc_scroll = parse(&cfg.toggle_scroll, "提词滚动")?;
    let sc_record = parse(&cfg.toggle_recording, "录屏启停")?;

    let mut warnings = Vec::new();

    let mut reg = |sc: Shortcut,
                   raw: &str,
                   label: &str,
                   handler: Box<dyn Fn(&AppHandle) + Send + Sync>|
     -> Result<(), String> {
        match gs.on_shortcut(sc, move |app, _shortcut, event| {
            if event.state == ShortcutState::Pressed {
                handler(app);
            }
        }) {
            Ok(()) => {
                log_diagnostic(&format!("Hotkey registered OK: {label} = {raw}"));
                Ok(())
            }
            Err(e) => {
                let msg = format!(
                    "快捷键「{label}」({raw}) 已被系统或其他软件占用（如输入法/显卡浮窗/多开实例），请在设置中更换如 F9 或 Alt+Q"
                );
                log_diagnostic(&format!("Hotkey register FAILED ({label}={raw}): {e}"));
                if strict {
                    Err(msg)
                } else {
                    warnings.push(msg);
                    Ok(())
                }
            }
        }
    };

    reg(
        sc_prompter,
        &cfg.toggle_prompter,
        "提词显隐",
        Box::new(|app| {
            let _ = prompter::toggle_prompter_internal(app, 0.9);
        }),
    )?;
    reg(
        sc_click_through,
        &cfg.toggle_click_through,
        "鼠标穿透",
        Box::new(|app| {
            let _ = prompter::toggle_click_through_internal(app);
        }),
    )?;
    reg(
        sc_scroll,
        &cfg.toggle_scroll,
        "提词滚动",
        Box::new(|app| {
            let _ = app.emit("prompter:toggle-scroll", ());
        }),
    )?;
    reg(
        sc_record,
        &cfg.toggle_recording,
        "录屏启停",
        Box::new(|app| {
            let _ = app.emit("studio:toggle-recording", ());
        }),
    )?;

    if let Ok(mut g) = hotkey_warnings_store().lock() {
        *g = warnings.clone();
    }
    Ok(warnings)
}

#[tauri::command]
fn get_hotkey_warnings() -> Vec<String> {
    hotkey_warnings_store()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default()
}

#[tauri::command]
fn update_hotkeys(app: AppHandle, hotkeys: HotkeyConfig) -> Result<HotkeyConfig, String> {
    register_hotkeys_from_config(&app, &hotkeys, true)?;
    let mut cfg = load_settings(&app);
    cfg.hotkeys = hotkeys.clone();
    save_settings(&app, &cfg)?;
    let _ = app.emit("settings:hotkeys-updated", &hotkeys);
    Ok(hotkeys)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "windows")]
    let instance_guard = match acquire_single_instance_or_wakeup() {
        Some(g) => g,
        None => {
            // Primary instance has been awakened — exit this duplicate immediately!
            return;
        }
    };
    #[cfg(target_os = "windows")]
    let wakeup_event_raw = instance_guard.wakeup_event;

    tauri::Builder::default()
        .manage(RecordingState::default())
        .manage(VoiceAsrState::default())
        .manage(AudioMeterState::default())
        .manage(ExportStreamState::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(move |app| {
            init_crash_logger(app.handle());

            // Background wakeup watcher: when a second instance is launched, bring existing main window to front!
            #[cfg(target_os = "windows")]
            if wakeup_event_raw != 0 {
                let app_handle = app.handle().clone();
                std::thread::Builder::new()
                    .name("cuecast-single-instance-wakeup".to_string())
                    .spawn(move || unsafe {
                        use windows_sys::Win32::System::Threading::{
                            WaitForSingleObject, INFINITE,
                        };
                        let h = wakeup_event_raw as *mut std::ffi::c_void;
                        loop {
                            let res = WaitForSingleObject(h, INFINITE);
                            if res != 0 {
                                break;
                            }
                            log_diagnostic("Second instance detected -> restoring existing main window");
                            let ah = app_handle.clone();
                            let _ = app_handle.run_on_main_thread(move || {
                                restore_main_window(&ah);
                            });
                        }
                    })
                    .ok();
            }

            // Ensure Per-Monitor DPI awareness is active on Windows
            #[cfg(target_os = "windows")]
            unsafe {
                use windows_sys::Win32::UI::HiDpi::{
                    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
                };
                let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            }

            // Pre-apply stealth content protection & top-center position on startup for <20ms instant open!
            let startup_cfg = load_settings(app.handle());
            if let Some(prompter_win) = app.get_webview_window("prompter") {
                let _ = prompter::position_prompter_top_center(&prompter_win);
                let _ = prompter::configure_stealth_prompter(&prompter_win, startup_cfg.prompter.opacity);
            }
            if let Some(region_win) = app.get_webview_window("region") {
                let _ = region_win.set_content_protected(true);
            }
            if let Some(hud_win) = app.get_webview_window("hud") {
                let _ = prompter::configure_stealth_prompter(&hud_win, 0.96);
            }

            // Seamlessly migrate legacy C:\AppData model if user moved models_dir to another drive
            settings::auto_migrate_legacy_model_on_startup(app.handle());

            let cfg = load_settings(app.handle());
            let _ = register_hotkeys_from_config(app.handle(), &cfg.hotkeys, false);

            // Persistent System Tray Icon + Quick Recording & Stealth Prompter Menu
            if let (Ok(show_i), Ok(rec_i), Ok(pause_i), Ok(prompter_i), Ok(quit_i)) = (
                MenuItem::with_id(app, "tray_show", "显示 CueCast 主窗口", true, None::<&str>),
                MenuItem::with_id(app, "tray_rec", "开始 / 停止录制", true, None::<&str>),
                MenuItem::with_id(app, "tray_pause", "暂停 / 继续录制", true, None::<&str>),
                MenuItem::with_id(app, "tray_prompter", "显隐隐身提词器", true, None::<&str>),
                MenuItem::with_id(app, "tray_quit", "退出 CueCast", true, None::<&str>),
            ) {
                if let Ok(menu) =
                    Menu::with_items(app, &[&show_i, &rec_i, &pause_i, &prompter_i, &quit_i])
                {
                    let mut builder = TrayIconBuilder::new()
                        .menu(&menu)
                        .show_menu_on_left_click(false)
                        .tooltip("CueCast Studio — 左键打开主窗口，右键更多操作")
                        .on_menu_event(|app, event| match event.id.as_ref() {
                            "tray_show" => {
                                restore_main_window(app);
                            }
                            "tray_rec" => {
                                let _ = app.emit("studio:toggle-recording", ());
                            }
                            "tray_pause" => {
                                let _ = app.emit("studio:toggle-pause", ());
                            }
                            "tray_prompter" => {
                                let _ = prompter::toggle_prompter_internal(app, 0.9);
                            }
                            "tray_quit" => {
                                perform_clean_exit(app);
                            }
                            _ => {}
                        })
                        .on_tray_icon_event(|tray, event| match event {
                            TrayIconEvent::Click {
                                button: MouseButton::Left,
                                button_state: MouseButtonState::Up,
                                ..
                            }
                            | TrayIconEvent::DoubleClick {
                                button: MouseButton::Left,
                                ..
                            } => {
                                restore_main_window(tray.app_handle());
                            }
                            _ => {}
                        });
                    if let Some(icon) = app.default_window_icon().cloned() {
                        builder = builder.icon(icon);
                    }
                    let _ = builder.build(app);
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    // NEVER destroy "main" silently (which previously left hidden helper windows alive as a zombie tray process!)
                    api.prevent_close();
                    let app = window.app_handle().clone();
                    let behavior = load_settings(&app).close_behavior;
                    match behavior.as_str() {
                        "exit" => {
                            perform_clean_exit(&app);
                        }
                        "minimize" => {
                            region_frame::hide_hollow_frame();
                            let _ = window.hide();
                        }
                        _ => {
                            restore_main_window(&app);
                            let _ = app.emit("studio:close-requested", ());
                        }
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            prompter::show_prompter,
            prompter::hide_prompter,
            prompter::set_prompter_opacity,
            prompter::set_prompter_click_through,
            prompter::verify_prompter_affinity,
            prompter::open_prompter_settings,
            prompter::show_hud,
            prompter::hide_hud,
            capture_screen::list_monitors,
            capture_screen::list_windows,
            capture_screen::focus_window,
            capture_screen::open_region_selector,
            capture_screen::close_region_selector,
            capture_screen::show_region_frame,
            capture_screen::hide_region_frame,
            capture_screen::capture_window_thumbnail,
            capture_screen::is_recording,
            capture_screen::start_recording,
            capture_screen::pause_recording,
            capture_screen::resume_recording,
            capture_screen::stop_recording,
            capture_audio::list_audio_devices,
            capture_audio::start_audio_meter,
            capture_audio::stop_audio_meter,
            project::list_projects,
            project::open_existing_project,
            project::import_external_video,
            project::update_project_metadata,
            project::cleanup_project_raw_data,
            project::delete_project,
            project::open_folder,
            project::reveal_in_explorer,
            project::open_file,
            project::save_project_thumbnail,
            project::save_camera_track,
            project::camera_stream_open,
            project::camera_stream_write,
            project::camera_stream_finish,
            project::attach_camera_track_to_manifest,
            project::camera_stream_abort,
            project::get_disk_free_mb,
            project::inspect_wav_info,
            project::detect_silence_wav,
            project::read_wav_range,
            project::read_file_bytes,
            project::read_text_file_if_exists,
            project::save_project_export,
            project::export_stream_open,
            project::export_stream_write,
            project::export_stream_finish,
            project::export_stream_abort,
            settings::get_app_settings,
            settings::update_storage_paths,
            settings::update_close_behavior,
            settings::update_auto_segment_minutes,
            settings::update_prompter_config,
            settings::pick_folder,
            settings::pick_video_file,
            settings::pick_image_file,
            settings::pick_srt_file,
            minimize_to_tray,
            show_main_window,
            exit_app,
            get_hotkey_warnings,
            update_hotkeys,
            voice_asr::get_asr_model_status,
            voice_asr::download_asr_model,
            voice_asr::download_sensevoice_model,
            voice_asr::prewarm_voice_follow_model,
            voice_asr::start_voice_follow,
            voice_asr::stop_voice_follow,
            voice_asr::update_voice_script,
            voice_asr::jump_voice_cursor,
            voice_asr::transcribe_mic_to_srt,
            voice_asr::transcribe_pcm16k_to_srt,
            script_tools::import_script_bytes,
            script_tools::ai_breath_cuts,
            script_tools::test_ai_connection,
            script_tools::fetch_ai_models,
            script_tools::save_text_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running CueCast");

    #[cfg(target_os = "windows")]
    let _ = instance_guard;
}
