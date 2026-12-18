use crate::capture_screen::clamp_crop_rect;
use crate::project::CaptureBounds;
use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, AtomicIsize, Ordering},
    Mutex, OnceLock,
};
use tauri::{AppHandle, Emitter};

#[cfg(target_os = "windows")]
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
    Graphics::Gdi::{
        BeginPaint, CombineRgn, CreateFontW, CreateRectRgn, CreateSolidBrush, DeleteObject,
        DrawTextW, EndPaint, FillRect, InvalidateRect, SelectObject, SetBkMode, SetTextColor,
        SetWindowRgn, DT_CENTER, DT_SINGLELINE, DT_VCENTER, FW_SEMIBOLD, PAINTSTRUCT, RGN_DIFF,
        TRANSPARENT,
    },
    System::LibraryLoader::GetModuleHandleW,
    UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, GetWindowRect,
        LoadCursorW, PostMessageW, RegisterClassExW, SetWindowDisplayAffinity, SetWindowPos,
        ShowWindow, TranslateMessage, CS_HREDRAW, CS_VREDRAW, HTBOTTOM, HTBOTTOMLEFT,
        HTBOTTOMRIGHT, HTCAPTION, HTCLIENT, HTLEFT, HTRIGHT, HWND_TOPMOST, IDC_ARROW, MINMAXINFO,
        SWP_NOACTIVATE, SWP_SHOWWINDOW, SW_HIDE, WDA_EXCLUDEFROMCAPTURE, WM_ERASEBKGND,
        WM_EXITSIZEMOVE, WM_GETMINMAXINFO, WM_LBUTTONUP, WM_NCHITTEST, WM_PAINT, WM_SIZE,
        WNDCLASSEXW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
    },
};

const BORDER: i32 = 4;
const HEADER_H: i32 = 26;
const WM_CUECAST_UPDATE: u32 = 0x8000 + 41; // WM_APP + 41
const WM_CUECAST_HIDE: u32 = 0x8000 + 42;

#[derive(Debug, Clone, Serialize)]
pub struct RegionUpdatedPayload {
    pub monitor_index: usize,
    pub crop_rect: CaptureBounds,
}

#[derive(Debug, Clone)]
struct FrameSharedState {
    monitor_index: usize,
    monitor_bounds: CaptureBounds,
    crop_rect: CaptureBounds,
    is_recording: bool,
    visible: bool,
    app: Option<AppHandle>,
}

impl Default for FrameSharedState {
    fn default() -> Self {
        Self {
            monitor_index: 0,
            monitor_bounds: CaptureBounds {
                x: 0,
                y: 0,
                width: 1920,
                height: 1080,
            },
            crop_rect: CaptureBounds {
                x: 200,
                y: 150,
                width: 960,
                height: 600,
            },
            is_recording: false,
            visible: false,
            app: None,
        }
    }
}

static FRAME_STATE: OnceLock<Mutex<FrameSharedState>> = OnceLock::new();
static FRAME_HWND: AtomicIsize = AtomicIsize::new(0);
static THREAD_STARTED: AtomicBool = AtomicBool::new(false);

fn shared_state() -> &'static Mutex<FrameSharedState> {
    FRAME_STATE.get_or_init(|| Mutex::new(FrameSharedState::default()))
}

/// Convert a recording crop rectangle into outer hollow-frame window coordinates.
pub fn crop_to_outer_window_rect(mon: CaptureBounds, crop: CaptureBounds) -> (i32, i32, i32, i32) {
    let rx = mon.x + crop.x;
    let ry = mon.y + crop.y;
    let win_x = rx - BORDER;
    let win_y = ry - HEADER_H;
    let win_w = crop.width + BORDER * 2;
    let win_h = crop.height + HEADER_H + BORDER;
    (win_x, win_y, win_w, win_h)
}

/// Convert outer hollow-frame window coordinates back into a clamped monitor-relative crop rect.
pub fn outer_window_rect_to_crop(
    mon: CaptureBounds,
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
) -> CaptureBounds {
    let rx = left + BORDER;
    let ry = top + HEADER_H;
    let rw = (right - left) - BORDER * 2;
    let rh = (bottom - top) - HEADER_H - BORDER;
    let raw = CaptureBounds {
        x: rx - mon.x,
        y: ry - mon.y,
        width: rw,
        height: rh,
    };
    clamp_crop_rect(raw, mon.width, mon.height)
}

#[cfg(target_os = "windows")]
unsafe fn apply_hollow_region(hwnd: HWND, win_w: i32, win_h: i32) {
    if win_w <= BORDER * 2 || win_h <= HEADER_H + BORDER {
        return;
    }
    let outer = CreateRectRgn(0, 0, win_w, win_h);
    let inner = CreateRectRgn(BORDER, HEADER_H, win_w - BORDER, win_h - BORDER);
    let combined = CreateRectRgn(0, 0, 0, 0);
    CombineRgn(combined, outer, inner, RGN_DIFF);
    DeleteObject(outer);
    DeleteObject(inner);
    // Windows owns `combined` after SetWindowRgn succeeds
    SetWindowRgn(hwnd, combined, 1);
}

#[cfg(target_os = "windows")]
fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn frame_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_ERASEBKGND => 1,
        WM_GETMINMAXINFO => {
            let mmi = &mut *(lparam as *mut MINMAXINFO);
            mmi.ptMinTrackSize.x = 120 + BORDER * 2;
            mmi.ptMinTrackSize.y = 80 + HEADER_H + BORDER;
            0
        }
        WM_SIZE => {
            let mut r: RECT = std::mem::zeroed();
            if GetWindowRect(hwnd, &mut r) != 0 {
                apply_hollow_region(hwnd, r.right - r.left, r.bottom - r.top);
                InvalidateRect(hwnd, std::ptr::null(), 0);
            }
            0
        }
        WM_NCHITTEST => {
            let mut r: RECT = std::mem::zeroed();
            if GetWindowRect(hwnd, &mut r) == 0 {
                return HTCLIENT as LRESULT;
            }
            let x = (lparam as i32) as i16 as i32;
            let y = ((lparam >> 16) as i32) as i16 as i32;
            let lx = x - r.left;
            let ly = y - r.top;
            let w = r.right - r.left;
            let h = r.bottom - r.top;

            let recording = shared_state()
                .lock()
                .map(|g| g.is_recording)
                .unwrap_or(false);

            // Top drag handle bar: right 28px is close button, rest drags the whole recording frame!
            if ly >= 0 && ly < HEADER_H {
                if !recording && lx >= w - 28 {
                    return HTCLIENT as LRESULT;
                }
                if recording {
                    return HTCLIENT as LRESULT;
                }
                return HTCAPTION as LRESULT;
            }

            if recording {
                return HTCLIENT as LRESULT;
            }

            // Border resize handles
            let grip = BORDER + 8;
            let on_left = lx < grip;
            let on_right = lx >= w - grip;
            let on_bottom = ly >= h - grip;

            if on_left && on_bottom {
                return HTBOTTOMLEFT as LRESULT;
            }
            if on_right && on_bottom {
                return HTBOTTOMRIGHT as LRESULT;
            }
            if on_left {
                return HTLEFT as LRESULT;
            }
            if on_right {
                return HTRIGHT as LRESULT;
            }
            if on_bottom {
                return HTBOTTOM as LRESULT;
            }
            HTCLIENT as LRESULT
        }
        WM_LBUTTONUP => {
            let mut r: RECT = std::mem::zeroed();
            if GetWindowRect(hwnd, &mut r) != 0 {
                let lx = (lparam as i32) as i16 as i32;
                let ly = ((lparam >> 16) as i32) as i16 as i32;
                let w = r.right - r.left;
                let recording = shared_state()
                    .lock()
                    .map(|g| g.is_recording)
                    .unwrap_or(false);
                if !recording && ly >= 0 && ly < HEADER_H && lx >= w - 28 {
                    if let Ok(mut g) = shared_state().lock() {
                        g.visible = false;
                    }
                    ShowWindow(hwnd, SW_HIDE);
                }
            }
            0
        }
        WM_EXITSIZEMOVE => {
            let mut r: RECT = std::mem::zeroed();
            if GetWindowRect(hwnd, &mut r) != 0 {
                let updated = if let Ok(mut g) = shared_state().lock() {
                    let clamped =
                        outer_window_rect_to_crop(g.monitor_bounds, r.left, r.top, r.right, r.bottom);
                    g.crop_rect = clamped;
                    Some((g.monitor_bounds, g.monitor_index, g.app.clone(), clamped))
                } else {
                    None
                };

                if let Some((mon, mon_idx, app_opt, clamped)) = updated {
                    // Snap window cleanly to clamped even pixel bounds
                    let (wx, wy, ww, wh) = crop_to_outer_window_rect(mon, clamped);
                    SetWindowPos(hwnd, HWND_TOPMOST, wx, wy, ww, wh, SWP_NOACTIVATE);
                    apply_hollow_region(hwnd, ww, wh);
                    InvalidateRect(hwnd, std::ptr::null(), 0);

                    if let Some(app) = app_opt {
                        let _ = app.emit(
                            "region:updated",
                            RegionUpdatedPayload {
                                monitor_index: mon_idx,
                                crop_rect: clamped,
                            },
                        );
                    }
                }
            }
            0
        }
        WM_PAINT => {
            let mut ps: PAINTSTRUCT = std::mem::zeroed();
            let hdc = BeginPaint(hwnd, &mut ps);
            let mut r: RECT = std::mem::zeroed();
            GetWindowRect(hwnd, &mut r);
            let w = r.right - r.left;
            let h = r.bottom - r.top;

            let (recording, crop) = shared_state()
                .lock()
                .map(|g| (g.is_recording, g.crop_rect))
                .unwrap_or((
                    false,
                    CaptureBounds {
                        x: 0,
                        y: 0,
                        width: 0,
                        height: 0,
                    },
                ));

            // BGR colorref: Cyan #06b6d4 = 0x00D4B606, Red #ef4444 = 0x004444EF
            let border_color: u32 = if recording { 0x004444EF } else { 0x00D4B606 };
            let bar_bg: u32 = if recording { 0x002626B9 } else { 0x002A1E11 };

            let border_brush = CreateSolidBrush(border_color);
            let bar_brush = CreateSolidBrush(bar_bg);

            // Fill entire border frame with bright accent color
            let full_rc = RECT {
                left: 0,
                top: 0,
                right: w,
                bottom: h,
            };
            FillRect(hdc, &full_rc, border_brush);

            // Fill top handle bar interior
            let bar_rc = RECT {
                left: 1,
                top: 1,
                right: (w - 1).max(1),
                bottom: HEADER_H - 1,
            };
            FillRect(hdc, &bar_rc, bar_brush);

            // Draw crisp label text on top drag handle
            SetBkMode(hdc, TRANSPARENT as i32);
            SetTextColor(hdc, 0x00FFFFFF);
            let font_name = to_wide("Segoe UI");
            let font = CreateFontW(
                15,
                0,
                0,
                0,
                FW_SEMIBOLD as i32,
                0,
                0,
                0,
                1,
                0,
                0,
                0,
                0,
                font_name.as_ptr(),
            );
            let old_font = SelectObject(hdc, font);

            let label = if recording {
                format!("● 正在录制此区域 · {} × {} px", crop.width, crop.height)
            } else {
                format!(
                    "✥ 拖动移动 / 拖拽边框调大小 · {} × {} px",
                    crop.width, crop.height
                )
            };
            let mut label_w = to_wide(&label);
            let mut text_rc = RECT {
                left: 8,
                top: 0,
                right: (w - 30).max(12),
                bottom: HEADER_H,
            };
            DrawTextW(
                hdc,
                label_w.as_mut_ptr(),
                -1,
                &mut text_rc,
                DT_CENTER | DT_VCENTER | DT_SINGLELINE,
            );

            if !recording && w > 60 {
                let mut close_w = to_wide("×");
                let mut close_rc = RECT {
                    left: w - 28,
                    top: 0,
                    right: w - 2,
                    bottom: HEADER_H,
                };
                DrawTextW(
                    hdc,
                    close_w.as_mut_ptr(),
                    -1,
                    &mut close_rc,
                    DT_CENTER | DT_VCENTER | DT_SINGLELINE,
                );
            }

            SelectObject(hdc, old_font);
            DeleteObject(font);
            DeleteObject(border_brush);
            DeleteObject(bar_brush);
            EndPaint(hwnd, &ps);
            0
        }
        WM_CUECAST_UPDATE => {
            let state_opt = shared_state()
                .lock()
                .ok()
                .map(|g| (g.monitor_bounds, g.crop_rect, g.visible));
            if let Some((mon, crop, visible)) = state_opt {
                if visible {
                    let (wx, wy, ww, wh) = crop_to_outer_window_rect(mon, crop);
                    SetWindowPos(
                        hwnd,
                        HWND_TOPMOST,
                        wx,
                        wy,
                        ww,
                        wh,
                        SWP_NOACTIVATE | SWP_SHOWWINDOW,
                    );
                    apply_hollow_region(hwnd, ww, wh);
                    SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
                    InvalidateRect(hwnd, std::ptr::null(), 0);
                } else {
                    ShowWindow(hwnd, SW_HIDE);
                }
            }
            0
        }
        WM_CUECAST_HIDE => {
            ShowWindow(hwnd, SW_HIDE);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

#[cfg(target_os = "windows")]
fn ensure_frame_window_thread() {
    if THREAD_STARTED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }

    let _ = std::thread::Builder::new()
        .name("cuecast-region-frame".to_string())
        .spawn(|| unsafe {
            let hinst = GetModuleHandleW(std::ptr::null());
            let class_name = to_wide("CueCastHollowRegionFrameV1");
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                style: CS_HREDRAW | CS_VREDRAW,
                lpfnWndProc: Some(frame_wnd_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: hinst,
                hIcon: std::ptr::null_mut(),
                hCursor: LoadCursorW(std::ptr::null_mut(), IDC_ARROW),
                hbrBackground: std::ptr::null_mut(),
                lpszMenuName: std::ptr::null(),
                lpszClassName: class_name.as_ptr(),
                hIconSm: std::ptr::null_mut(),
            };
            RegisterClassExW(&wc);

            let title = to_wide("CueCast Region Frame");
            let hwnd = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                class_name.as_ptr(),
                title.as_ptr(),
                WS_POPUP,
                100,
                100,
                400,
                300,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                hinst,
                std::ptr::null(),
            );
            if hwnd.is_null() {
                return;
            }
            // 100% invisible to WGC screen recording & screenshots, 100% visible to user's eyes!
            SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
            FRAME_HWND.store(hwnd as isize, Ordering::SeqCst);

            // Apply initial state if already requested before HWND became ready
            PostMessageW(hwnd, WM_CUECAST_UPDATE, 0, 0);

            let mut msg = std::mem::zeroed();
            while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        });
}

pub fn show_hollow_frame(
    app: &AppHandle,
    monitor_index: usize,
    monitor_bounds: CaptureBounds,
    crop_rect: CaptureBounds,
    is_recording: bool,
) {
    let clamped = clamp_crop_rect(crop_rect, monitor_bounds.width, monitor_bounds.height);
    if let Ok(mut g) = shared_state().lock() {
        g.monitor_index = monitor_index;
        g.monitor_bounds = monitor_bounds;
        g.crop_rect = clamped;
        g.is_recording = is_recording;
        g.visible = true;
        g.app = Some(app.clone());
    }
    #[cfg(target_os = "windows")]
    {
        ensure_frame_window_thread();
        // Wait briefly on first-ever creation so HWND is ready
        for _ in 0..30 {
            let raw = FRAME_HWND.load(Ordering::SeqCst);
            if raw != 0 {
                unsafe {
                    PostMessageW(raw as HWND, WM_CUECAST_UPDATE, 0, 0);
                }
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
}

pub fn set_hollow_frame_recording(is_recording: bool) {
    if let Ok(mut g) = shared_state().lock() {
        g.is_recording = is_recording;
    }
    #[cfg(target_os = "windows")]
    {
        let raw = FRAME_HWND.load(Ordering::SeqCst);
        if raw != 0 {
            unsafe {
                PostMessageW(raw as HWND, WM_CUECAST_UPDATE, 0, 0);
            }
        }
    }
}

pub fn hide_hollow_frame() {
    if let Ok(mut g) = shared_state().lock() {
        g.visible = false;
        g.is_recording = false;
    }
    #[cfg(target_os = "windows")]
    {
        let raw = FRAME_HWND.load(Ordering::SeqCst);
        if raw != 0 {
            unsafe {
                PostMessageW(raw as HWND, WM_CUECAST_HIDE, 0, 0);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_hollow_frame_roundtrip_coordinates() {
        let mon = CaptureBounds {
            x: 1920,
            y: 0,
            width: 2560,
            height: 1440,
        };
        let crop = CaptureBounds {
            x: 300,
            y: 200,
            width: 1280,
            height: 720,
        };
        let (wx, wy, ww, wh) = crop_to_outer_window_rect(mon, crop);
        let back = outer_window_rect_to_crop(mon, wx, wy, wx + ww, wy + wh);
        assert_eq!(back, crop);
    }
}
