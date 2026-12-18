use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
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

/// Apply Win32 rounded corners + whole-window opacity (LWA_ALPHA) + WDA_EXCLUDEFROMCAPTURE.
pub fn configure_stealth_prompter(window: &WebviewWindow, opacity: f32) -> Result<u32, String> {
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
            let alpha = (opacity.clamp(0.2, 1.0) * 255.0).round() as u8;
            SetLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA);

            let mut affinity: u32 = 0;
            let _ = GetWindowDisplayAffinity(hwnd, &mut affinity);
            return Ok(affinity);
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = opacity;
        Ok(0)
    }
}

pub fn position_prompter_top_center(window: &WebviewWindow) -> Result<(), String> {
    if let Ok(Some(monitor)) = window.primary_monitor() {
        let mon_pos = monitor.position();
        let mon_size = monitor.size();
        let win_size = window
            .outer_size()
            .map_err(|e| format!("outer_size failed: {e}"))?;
        let x = mon_pos.x + ((mon_size.width as i32 - win_size.width as i32) / 2).max(0);
        let y = mon_pos.y + 16;
        window
            .set_position(PhysicalPosition::new(x, y))
            .map_err(|e| format!("set_position failed: {e}"))?;
    }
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

pub fn toggle_prompter_internal(app: &AppHandle, default_opacity: f32) -> Result<PrompterStatus, String> {
    let window = app
        .get_webview_window("prompter")
        .ok_or_else(|| "prompter window not found".to_string())?;
    let visible = window.is_visible().unwrap_or(false);
    if visible {
        window.hide().map_err(|e| format!("hide failed: {e}"))?;
    } else {
        position_prompter_top_center(&window)?;
        let _ = configure_stealth_prompter(&window, default_opacity)?;
        window.show().map_err(|e| format!("show failed: {e}"))?;
    }
    let status = current_status(&window, default_opacity);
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
pub fn show_prompter(app: AppHandle, opacity: f32) -> Result<PrompterStatus, String> {
    let window = app
        .get_webview_window("prompter")
        .ok_or_else(|| "prompter window not found".to_string())?;
    position_prompter_top_center(&window)?;
    let _ = configure_stealth_prompter(&window, opacity)?;
    window.show().map_err(|e| format!("show failed: {e}"))?;
    let status = current_status(&window, opacity);
    let _ = app.emit("prompter:status", &status);
    Ok(status)
}

#[tauri::command]
pub fn hide_prompter(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("prompter")
        .ok_or_else(|| "prompter window not found".to_string())?;
    window.hide().map_err(|e| format!("hide failed: {e}"))?;
    let status = current_status(&window, 0.9);
    let _ = app.emit("prompter:status", &status);
    Ok(())
}

#[tauri::command]
pub fn set_prompter_opacity(app: AppHandle, opacity: f32) -> Result<f32, String> {
    let window = app
        .get_webview_window("prompter")
        .ok_or_else(|| "prompter window not found".to_string())?;
    let clamped = opacity.clamp(0.2, 1.0);
    #[cfg(target_os = "windows")]
    {
        let hwnd = get_hwnd(&window)?;
        unsafe {
            let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            if (ex_style & (WS_EX_LAYERED as isize)) == 0 {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex_style | (WS_EX_LAYERED as isize));
            }
            let alpha = (clamped * 255.0).round() as u8;
            SetLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA);
        }
    }
    Ok(clamped)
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
    Ok(current_status(&window, 0.9))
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
