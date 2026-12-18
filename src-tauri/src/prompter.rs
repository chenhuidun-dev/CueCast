use crate::settings::load_settings;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, WebviewWindow};

#[cfg(target_os = "windows")]
use windows_sys::Win32::{
    Foundation::HWND,
    Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND},
    UI::WindowsAndMessaging::{
        GetWindowDisplayAffinity, GetWindowLongPtrW, SetLayeredWindowAttributes,
        SetWindowLongPtrW, GWL_EXSTYLE, LWA_ALPHA, WDA_EXCLUDEFROMCAPTURE, WS_EX_LAYERED,
    },
};

static CLICK_THROUGH_STATE: AtomicBool = AtomicBool::new(false);
static PROMPTER_CONFIGURED: AtomicBool = AtomicBool::new(false);
static PROMPTER_POSITIONED: AtomicBool = AtomicBool::new(false);
static LAST_APPLIED_ALPHA: AtomicU8 = AtomicU8::new(0);

#[derive(Debug, Clone, Serialize)]
pub struct PrompterStatus {
    pub visible: bool,
    pub content_protected: bool,
    pub display_affinity_raw: u32,
    pub opacity: f32,
    pub click_through: bool,
}

#[cfg(target_os = "windows")]
fn get_hwnd(window: &WebviewWindow) -> Result<HWND, String> {
    window
        .hwnd()
        .map(|h| h.0 as HWND)
        .map_err(|e| format!("Failed to get HWND: {e}"))
}

fn opacity_to_alpha(opacity: f32) -> u8 {
    (opacity.clamp(0.25, 1.0) * 255.0).round() as u8
}

/// Apply Win32 rounded corners + whole-window opacity (LWA_ALPHA) + WDA_EXCLUDEFROMCAPTURE.
pub fn configure_stealth_prompter(window: &WebviewWindow, opacity: f32) -> Result<u32, String> {
    let is_prompter = window.label() == "prompter";
    window
        .set_content_protected(true)
        .map_err(|e| format!("set_content_protected failed: {e}"))?;

    #[cfg(target_os = "windows")]
    {
        let hwnd = get_hwnd(window)?;
        unsafe {
            let corner_pref = DWMWCP_ROUND as u32;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                &corner_pref as *const u32 as *const _,
                std::mem::size_of::<u32>() as u32,
            );

            let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            if (ex_style & (WS_EX_LAYERED as isize)) == 0 {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex_style | (WS_EX_LAYERED as isize));
            }
            let alpha = opacity_to_alpha(opacity);
            SetLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA);
            if is_prompter {
                PROMPTER_CONFIGURED.store(true, Ordering::Relaxed);
                LAST_APPLIED_ALPHA.store(alpha, Ordering::Relaxed);
            }

            let mut affinity: u32 = 0;
            let _ = GetWindowDisplayAffinity(hwnd, &mut affinity);
            return Ok(affinity);
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (opacity, is_prompter);
        Ok(0)
    }
}

/// Fast-path opacity update without rebuilding DWM/layered styles.
pub fn apply_prompter_opacity_if_needed(app: &AppHandle, opacity: f32) -> Result<f32, String> {
    let clamped = opacity.clamp(0.25, 1.0);
    let Some(window) = app.get_webview_window("prompter") else {
        return Ok(clamped);
    };
    let alpha = opacity_to_alpha(clamped);
    if PROMPTER_CONFIGURED.load(Ordering::Relaxed)
        && LAST_APPLIED_ALPHA.load(Ordering::Relaxed) == alpha
    {
        return Ok(clamped);
    }

    #[cfg(target_os = "windows")]
    {
        let hwnd = get_hwnd(&window)?;
        unsafe {
            let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            if (ex_style & (WS_EX_LAYERED as isize)) == 0 {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex_style | (WS_EX_LAYERED as isize));
            }
            SetLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA);
        }
        LAST_APPLIED_ALPHA.store(alpha, Ordering::Relaxed);
    }
    Ok(clamped)
}

pub fn position_prompter_top_center(window: &WebviewWindow) -> Result<(), String> {
    if let Ok(Some(monitor)) = window.primary_monitor() {
        let mon_pos = monitor.position();
        let mon_size = monitor.size();
        let win_size = window
            .outer_size()
            .map_err(|e| format!("outer_size failed: {e}"))?;
        let x = mon_pos.x + ((mon_size.width as i32 - win_size.width as i32) / 2).max(0);
        let y = mon_pos.y + 18;
        window
            .set_position(PhysicalPosition::new(x, y))
            .map_err(|e| format!("set_position failed: {e}"))?;
        PROMPTER_POSITIONED.store(true, Ordering::Relaxed);
    }
    Ok(())
}

/// Fast-path show: avoids redundant DWM/layered style rebuild & monitor enumeration so open latency is <20ms!
/// Also preserves the user's last dragged position across hide/show cycles.
fn show_prompter_fast(app: &AppHandle, window: &WebviewWindow, opacity: f32) -> Result<(), String> {
    if !PROMPTER_POSITIONED.load(Ordering::Relaxed) {
        let _ = position_prompter_top_center(window);
    }
    if !PROMPTER_CONFIGURED.load(Ordering::Relaxed) {
        let _ = configure_stealth_prompter(window, opacity)?;
    } else {
        let _ = apply_prompter_opacity_if_needed(app, opacity);
    }
    window.show().map_err(|e| format!("show failed: {e}"))?;
    Ok(())
}

fn hide_prompter_fast(app: &AppHandle, window: &WebviewWindow) -> Result<(), String> {
    window.hide().map_err(|e| format!("hide failed: {e}"))?;
    // Auto-stop background voice-following when prompter is hidden so microphone & CPU are immediately freed.
    crate::voice_asr::stop_voice_follow_from_app(app);
    Ok(())
}

fn current_status(window: &WebviewWindow, opacity: f32) -> PrompterStatus {
    let visible = window.is_visible().unwrap_or(false);
    let click_through = CLICK_THROUGH_STATE.load(Ordering::Relaxed);
    #[cfg(target_os = "windows")]
    {
        let mut affinity: u32 = 0;
        if let Ok(hwnd) = get_hwnd(window) {
            unsafe {
                let _ = GetWindowDisplayAffinity(hwnd, &mut affinity);
            }
        }
        return PrompterStatus {
            visible,
            content_protected: affinity == WDA_EXCLUDEFROMCAPTURE,
            display_affinity_raw: affinity,
            opacity,
            click_through,
        };
    }
    #[cfg(not(target_os = "windows"))]
    PrompterStatus {
        visible,
        content_protected: false,
        display_affinity_raw: 0,
        opacity,
        click_through,
    }
}

pub fn toggle_prompter_internal(app: &AppHandle, fallback_opacity: f32) -> Result<PrompterStatus, String> {
    let window = app
        .get_webview_window("prompter")
        .ok_or_else(|| "prompter window not found".to_string())?;
    let opacity = load_settings(app).prompter.opacity.clamp(0.25, 1.0);
    let effective = if opacity.is_finite() { opacity } else { fallback_opacity };
    let visible = window.is_visible().unwrap_or(false);
    if visible {
        hide_prompter_fast(app, &window)?;
    } else {
        show_prompter_fast(app, &window, effective)?;
    }
    let status = current_status(&window, effective);
    let _ = app.emit("prompter:status", &status);
    Ok(status)
}

pub fn toggle_click_through_internal(app: &AppHandle) -> Result<bool, String> {
    let window = app
        .get_webview_window("prompter")
        .ok_or_else(|| "prompter window not found".to_string())?;
    let next = !CLICK_THROUGH_STATE.load(Ordering::Relaxed);
    window
        .set_ignore_cursor_events(next)
        .map_err(|e| format!("set_ignore_cursor_events failed: {e}"))?;
    CLICK_THROUGH_STATE.store(next, Ordering::Relaxed);
    let _ = app.emit("prompter:click-through", next);
    Ok(next)
}

#[tauri::command]
pub fn show_prompter(app: AppHandle, opacity: Option<f32>) -> Result<PrompterStatus, String> {
    let window = app
        .get_webview_window("prompter")
        .ok_or_else(|| "prompter window not found".to_string())?;
    let eff_opacity = opacity.unwrap_or_else(|| load_settings(&app).prompter.opacity);
    show_prompter_fast(&app, &window, eff_opacity)?;
    let status = current_status(&window, eff_opacity);
    let _ = app.emit("prompter:status", &status);
    Ok(status)
}

#[tauri::command]
pub fn hide_prompter(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("prompter")
        .ok_or_else(|| "prompter window not found".to_string())?;
    hide_prompter_fast(&app, &window)?;
    let eff_opacity = load_settings(&app).prompter.opacity;
    let status = current_status(&window, eff_opacity);
    let _ = app.emit("prompter:status", &status);
    Ok(())
}

#[tauri::command]
pub fn set_prompter_opacity(app: AppHandle, opacity: f32) -> Result<f32, String> {
    apply_prompter_opacity_if_needed(&app, opacity)
}

#[tauri::command]
pub fn set_prompter_click_through(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let window = app
        .get_webview_window("prompter")
        .ok_or_else(|| "prompter window not found".to_string())?;
    window
        .set_ignore_cursor_events(enabled)
        .map_err(|e| format!("set_ignore_cursor_events failed: {e}"))?;
    CLICK_THROUGH_STATE.store(enabled, Ordering::Relaxed);
    let _ = app.emit("prompter:click-through", enabled);
    Ok(enabled)
}

#[tauri::command]
pub fn verify_prompter_affinity(app: AppHandle) -> Result<PrompterStatus, String> {
    let window = app
        .get_webview_window("prompter")
        .ok_or_else(|| "prompter window not found".to_string())?;
    let eff_opacity = load_settings(&app).prompter.opacity;
    Ok(current_status(&window, eff_opacity))
}

/// Restore the main Studio window and navigate directly to Settings -> Prompter tab.
#[tauri::command]
pub fn open_prompter_settings(app: AppHandle) -> Result<(), String> {
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.set_skip_taskbar(false);
        let _ = main_win.show();
        let _ = main_win.unminimize();
        let _ = main_win.set_focus();
    }
    let _ = app.emit("studio:open-settings-tab", "prompter");
    Ok(())
}

/// Position and show the stealth live recording monitor / countdown HUD (WDA_EXCLUDEFROMCAPTURE).
#[tauri::command]
pub fn show_hud(app: AppHandle, position_mode: Option<String>) -> Result<(), String> {
    let window = app
        .get_webview_window("hud")
        .ok_or_else(|| "hud window not found".to_string())?;
    let _ = configure_stealth_prompter(&window, 0.96);

    if let Ok(Some(monitor)) = window.primary_monitor() {
        let mon_pos = monitor.position();
        let mon_size = monitor.size();
        if let Ok(win_size) = window.outer_size() {
            let (x, y) = if position_mode.as_deref() == Some("center") {
                (
                    mon_pos.x + ((mon_size.width as i32 - win_size.width as i32) / 2).max(0),
                    mon_pos.y + ((mon_size.height as i32 - win_size.height as i32) / 2).max(0),
                )
            } else {
                // Bottom-right corner near camera eye line, easy to drag anywhere
                (
                    mon_pos.x + (mon_size.width as i32 - win_size.width as i32 - 24).max(0),
                    mon_pos.y + (mon_size.height as i32 - win_size.height as i32 - 64).max(0),
                )
            };
            let _ = window.set_position(PhysicalPosition::new(x, y));
        }
    }
    window.show().map_err(|e| format!("show hud failed: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn hide_hud(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("hud") {
        let _ = window.hide();
    }
    Ok(())
}
