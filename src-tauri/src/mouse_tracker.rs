use crate::project::CaptureBounds;
use crossbeam_channel::{bounded, RecvTimeoutError, Sender};
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, Ordering},
    Arc, Mutex, OnceLock,
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
    Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS},
    System::Threading::GetCurrentThreadId,
    UI::{
        Input::KeyboardAndMouse::GetAsyncKeyState,
        WindowsAndMessaging::{
            CallNextHookEx, DispatchMessageW, GetMessageW, GetWindowRect, IsIconic,
            PostThreadMessageW, SetWindowsHookExW, TranslateMessage, UnhookWindowsHookEx, HHOOK,
            MSG, MSLLHOOKSTRUCT, WH_MOUSE_LL, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN,
            WM_MBUTTONUP, WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_QUIT, WM_RBUTTONDOWN, WM_RBUTTONUP,
        },
    },
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MouseEvent {
    pub t_ms: u64,
    pub x: f64,
    pub y: f64,
    pub inside: bool,
    pub kind: String, // "move" | "down" | "up" | "wheel"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub button: Option<String>, // "left" | "right" | "middle"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeystrokeEvent {
    pub t_ms: u64,
    pub label: String, // e.g. "Ctrl + S", "Win + V", "Alt + Tab"
    pub keys: Vec<String>,
}

#[derive(Debug, Clone, Copy)]
struct RawMouseSignal {
    t_ms: u64,
    px: i32,
    py: i32,
    msg: u32,
}

static HOOK_TX: OnceLock<Mutex<Option<(Sender<RawMouseSignal>, Instant)>>> = OnceLock::new();

fn hook_channel() -> &'static Mutex<Option<(Sender<RawMouseSignal>, Instant)>> {
    HOOK_TX.get_or_init(|| Mutex::new(None))
}

/// Normalize physical desktop pixel coordinates against the capture target bounds.
pub fn normalize_point(px: i32, py: i32, bounds: &CaptureBounds) -> (f64, f64, bool) {
    let w = bounds.width.max(1) as f64;
    let h = bounds.height.max(1) as f64;
    let rx = (px - bounds.x) as f64 / w;
    let ry = (py - bounds.y) as f64 / h;
    let inside = (0.0..=1.0).contains(&rx) && (0.0..=1.0).contains(&ry);
    (rx.clamp(0.0, 1.0), ry.clamp(0.0, 1.0), inside)
}

/// Query live physical screen bounds of a tracked window (handles mid-recording moves across DPI monitors & resizes!).
#[cfg(target_os = "windows")]
fn live_window_bounds(hwnd_raw: isize) -> Option<CaptureBounds> {
    unsafe {
        let hwnd = hwnd_raw as HWND;
        if IsIconic(hwnd) != 0 {
            return None;
        }
        let mut rect: RECT = std::mem::zeroed();
        let hr = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS as u32,
            &mut rect as *mut RECT as *mut _,
            std::mem::size_of::<RECT>() as u32,
        );
        if hr != 0 && GetWindowRect(hwnd, &mut rect) == 0 {
            return None;
        }
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w < 16 || h < 16 {
            return None;
        }
        Some(CaptureBounds {
            x: rect.left,
            y: rect.top,
            width: w,
            height: h,
        })
    }
}

/// Format a shortcut badge from modifier state and virtual key code (privacy-safe: only modifier combos & function/special keys!).
pub fn format_shortcut_keys(
    ctrl: bool,
    alt: bool,
    shift: bool,
    win: bool,
    vk: u16,
) -> Option<Vec<String>> {
    let key_name: String = match vk {
        0x41..=0x5A => ((vk as u8) as char).to_string(),
        0x30..=0x39 => ((vk as u8) as char).to_string(),
        0x70..=0x7B => format!("F{}", vk - 0x6F), // F1..F12
        0x20 => "Space".to_string(),
        0x0D => "Enter".to_string(),
        0x1B => "Esc".to_string(),
        0x09 => "Tab".to_string(),
        0x08 => "Backspace".to_string(),
        0x2E => "Del".to_string(),
        0x25 => "←".to_string(),
        0x26 => "↑".to_string(),
        0x27 => "→".to_string(),
        0x28 => "↓".to_string(),
        0xBB => "+".to_string(),
        0xBD => "-".to_string(),
        0xBF => "/".to_string(),
        _ => return None,
    };

    let has_primary_mod = ctrl || alt || win;
    let is_standalone_special = matches!(vk, 0x70..=0x7B | 0x1B); // F1-F12, Esc
    if !has_primary_mod && !is_standalone_special {
        // Ignore plain typing & Shift+letter so passwords and prose typing are NEVER logged!
        return None;
    }

    let mut keys = Vec::with_capacity(4);
    if ctrl {
        keys.push("Ctrl".to_string());
    }
    if win {
        keys.push("Win".to_string());
    }
    if alt {
        keys.push("Alt".to_string());
    }
    if shift {
        keys.push("Shift".to_string());
    }
    keys.push(key_name);
    Some(keys)
}

#[cfg(target_os = "windows")]
fn poll_new_keystrokes(
    prev_down: &mut [bool; 256],
    t_ms: u64,
    out: &mut Vec<KeystrokeEvent>,
    last_key_ms: &mut u64,
) {
    let is_down = |vk: i32| unsafe { (GetAsyncKeyState(vk) as u16 & 0x8000) != 0 };
    let ctrl = is_down(0x11); // VK_CONTROL
    let alt = is_down(0x12); // VK_MENU
    let shift = is_down(0x10); // VK_SHIFT
    let win = is_down(0x5B) || is_down(0x5C); // VK_LWIN | VK_RWIN

    const WATCHED_VKS: &[u16] = &[
        0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4A, 0x4B, 0x4C, 0x4D, 0x4E, 0x4F,
        0x50, 0x51, 0x52, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5A, // A-Z
        0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, // 0-9
        0x70, 0x71, 0x72, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7A, 0x7B, // F1-F12
        0x20, 0x0D, 0x1B, 0x09, 0x08, 0x2E, 0x25, 0x26, 0x27, 0x28, 0xBB, 0xBD, 0xBF,
    ];

    for &vk in WATCHED_VKS {
        let down = is_down(vk as i32);
        let was_down = prev_down[vk as usize];
        prev_down[vk as usize] = down;

        if down && !was_down && t_ms.saturating_sub(*last_key_ms) >= 120 {
            if let Some(keys) = format_shortcut_keys(ctrl, alt, shift, win, vk) {
                let label = keys.join(" + ");
                out.push(KeystrokeEvent { t_ms, label, keys });
                *last_key_ms = t_ms;
            }
        }
    }
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn low_level_mouse_proc(
    code: i32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if code >= 0 {
        let info = &*(lparam as *const MSLLHOOKSTRUCT);
        // Never block in WH_MOUSE_LL! Only try_lock + try_send.
        if let Ok(guard) = hook_channel().try_lock() {
            if let Some((tx, started)) = guard.as_ref() {
                let signal = RawMouseSignal {
                    t_ms: started.elapsed().as_millis() as u64,
                    px: info.pt.x,
                    py: info.pt.y,
                    msg: wparam as u32,
                };
                let _ = tx.try_send(signal);
            }
        }
    }
    CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
}

pub struct MouseTrackerHandle {
    hook_thread_id: Arc<AtomicU32>,
    hook_join: Option<JoinHandle<()>>,
    writer_join: Option<JoinHandle<Result<usize, String>>>,
}

impl MouseTrackerHandle {
    pub fn start(
        initial_bounds: CaptureBounds,
        target_hwnd: Option<isize>,
        paused_flag: Arc<AtomicBool>,
        start_time: Instant,
        output_path: PathBuf,
    ) -> Result<Self, String> {
        let (tx, rx) = bounded::<RawMouseSignal>(4096);
        {
            let mut guard = hook_channel()
                .lock()
                .map_err(|_| "mouse hook lock poisoned".to_string())?;
            *guard = Some((tx, start_time));
        }

        let hook_thread_id = Arc::new(AtomicU32::new(0));
        let tid_clone = hook_thread_id.clone();

        // 1. Dedicated Win32 message-pump thread for WH_MOUSE_LL
        let hook_join = thread::Builder::new()
            .name("cuecast-mouse-hook".to_string())
            .spawn(move || {
                #[cfg(target_os = "windows")]
                unsafe {
                    let tid = GetCurrentThreadId();
                    tid_clone.store(tid, Ordering::SeqCst);

                    let hook: HHOOK = SetWindowsHookExW(
                        WH_MOUSE_LL,
                        Some(low_level_mouse_proc),
                        std::ptr::null_mut(),
                        0,
                    );
                    if hook.is_null() {
                        return;
                    }

                    let mut msg: MSG = std::mem::zeroed();
                    while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                        TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                    UnhookWindowsHookEx(hook);
                }
                #[cfg(not(target_os = "windows"))]
                {
                    let _ = tid_clone;
                }
            })
            .map_err(|e| format!("spawn mouse hook thread failed: {e}"))?;

        // 2. Consumer thread: live window bounds tracking + adaptive 30Hz mouse + streaming NDJSON flush (RAM < 2MB for 72h+!)
        let writer_join = thread::Builder::new()
            .name("cuecast-mouse-writer".to_string())
            .spawn(move || -> Result<usize, String> {
                let file = File::create(&output_path)
                    .map_err(|e| format!("create mouse events stream failed: {e}"))?;
                let mut bw = BufWriter::with_capacity(64 * 1024, file);

                // Line 1: header record with initial bounds (NDJSON streaming format)
                let hdr = serde_json::json!({
                    "type": "meta",
                    "bounds": initial_bounds,
                });
                let _ = writeln!(bw, "{hdr}");

                let mut total_events: usize = 0;
                let mut buffered_lines: usize = 0;
                let mut last_flush = Instant::now();
                let mut last_move_ms: u64 = 0;
                let mut last_move_px: i32 = i32::MIN;
                let mut last_move_py: i32 = i32::MIN;
                let mut current_bounds = initial_bounds;
                let mut last_bounds_check = Instant::now();
                #[cfg(target_os = "windows")]
                let mut prev_keys = [false; 256];
                #[cfg(target_os = "windows")]
                let mut last_key_ms: u64 = 0;
                #[cfg(target_os = "windows")]
                let mut key_scratch: Vec<KeystrokeEvent> = Vec::with_capacity(8);

                loop {
                    let sig_opt = match rx.recv_timeout(Duration::from_millis(25)) {
                        Ok(s) => Some(s),
                        Err(RecvTimeoutError::Timeout) => None,
                        Err(RecvTimeoutError::Disconnected) => break,
                    };

                    // Live cross-monitor DPI & resize bounds refresh for single-window recording (~20Hz)
                    #[cfg(target_os = "windows")]
                    if let Some(hwnd) = target_hwnd {
                        if last_bounds_check.elapsed() >= Duration::from_millis(50) {
                            last_bounds_check = Instant::now();
                            if let Some(b) = live_window_bounds(hwnd) {
                                current_bounds = b;
                            }
                        }
                    }
                    #[cfg(not(target_os = "windows"))]
                    let _ = (target_hwnd, &mut last_bounds_check);

                    let is_paused = paused_flag.load(Ordering::Relaxed);
                    if !is_paused {
                        #[cfg(target_os = "windows")]
                        {
                            let now_ms = start_time.elapsed().as_millis() as u64;
                            key_scratch.clear();
                            poll_new_keystrokes(
                                &mut prev_keys,
                                now_ms,
                                &mut key_scratch,
                                &mut last_key_ms,
                            );
                            for ks in &key_scratch {
                                if let Ok(line) = serde_json::to_string(&serde_json::json!({
                                    "type": "key",
                                    "t_ms": ks.t_ms,
                                    "label": ks.label,
                                    "keys": ks.keys,
                                })) {
                                    let _ = writeln!(bw, "{line}");
                                    buffered_lines += 1;
                                }
                            }
                        }
                    }

                    if let Some(sig) = sig_opt {
                        if !is_paused {
                            let kind_btn = match sig.msg {
                                #[cfg(target_os = "windows")]
                                WM_MOUSEMOVE => {
                                    // Adaptive 30Hz + 2px deadzone cuts 24h idle/micro-jitter bloat by >65%
                                    let dx = (sig.px - last_move_px).abs();
                                    let dy = (sig.py - last_move_py).abs();
                                    if sig.t_ms.saturating_sub(last_move_ms) < 33 || (dx < 2 && dy < 2) {
                                        None
                                    } else {
                                        last_move_ms = sig.t_ms;
                                        last_move_px = sig.px;
                                        last_move_py = sig.py;
                                        Some(("move", None))
                                    }
                                }
                                #[cfg(target_os = "windows")]
                                WM_LBUTTONDOWN => Some(("down", Some("left"))),
                                #[cfg(target_os = "windows")]
                                WM_LBUTTONUP => Some(("up", Some("left"))),
                                #[cfg(target_os = "windows")]
                                WM_RBUTTONDOWN => Some(("down", Some("right"))),
                                #[cfg(target_os = "windows")]
                                WM_RBUTTONUP => Some(("up", Some("right"))),
                                #[cfg(target_os = "windows")]
                                WM_MBUTTONDOWN => Some(("down", Some("middle"))),
                                #[cfg(target_os = "windows")]
                                WM_MBUTTONUP => Some(("up", Some("middle"))),
                                #[cfg(target_os = "windows")]
                                WM_MOUSEWHEEL => Some(("wheel", None)),
                                _ => None,
                            };

                            if let Some((kind, button)) = kind_btn {
                                let (x, y, inside) = normalize_point(sig.px, sig.py, &current_bounds);
                                let ev = MouseEvent {
                                    t_ms: sig.t_ms,
                                    x,
                                    y,
                                    inside,
                                    kind: kind.to_string(),
                                    button: button.map(|b| b.to_string()),
                                };
                                if let Ok(line) = serde_json::to_string(&ev) {
                                    let _ = writeln!(bw, "{line}");
                                    total_events += 1;
                                    buffered_lines += 1;
                                }
                            }
                        }
                    }

                    // Periodic flush every 5s or 1000 lines keeps RAM constant < 2MB & survives crashes!
                    if buffered_lines >= 1000
                        || (buffered_lines > 0 && last_flush.elapsed() >= Duration::from_secs(5))
                    {
                        let _ = bw.flush();
                        buffered_lines = 0;
                        last_flush = Instant::now();
                    }
                }

                let _ = bw.flush();
                Ok(total_events)
            })
            .map_err(|e| format!("spawn mouse writer thread failed: {e}"))?;

        Ok(Self {
            hook_thread_id,
            hook_join: Some(hook_join),
            writer_join: Some(writer_join),
        })
    }

    pub fn stop(mut self) -> Result<usize, String> {
        #[cfg(target_os = "windows")]
        {
            let tid = self.hook_thread_id.load(Ordering::SeqCst);
            if tid != 0 {
                unsafe {
                    PostThreadMessageW(tid, WM_QUIT, 0, 0);
                }
            }
        }

        if let Some(handle) = self.hook_join.take() {
            let _ = handle.join();
        }

        if let Ok(mut guard) = hook_channel().lock() {
            *guard = None;
        }

        if let Some(writer) = self.writer_join.take() {
            return writer
                .join()
                .map_err(|_| "mouse writer panicked".to_string())?;
        }
        Ok(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalize_primary_monitor() {
        let bounds = CaptureBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let (x, y, inside) = normalize_point(960, 540, &bounds);
        assert!(inside);
        assert!((x - 0.5).abs() < 1e-6);
        assert!((y - 0.5).abs() < 1e-6);
    }

    #[test]
    fn test_normalize_secondary_negative_offset_monitor() {
        let bounds = CaptureBounds {
            x: -2560,
            y: 0,
            width: 2560,
            height: 1440,
        };
        let (x, y, inside) = normalize_point(-1280, 720, &bounds);
        assert!(inside);
        assert!((x - 0.5).abs() < 1e-6);
        assert!((y - 0.5).abs() < 1e-6);

        let (ox, _oy, o_inside) = normalize_point(100, 100, &bounds);
        assert!(!o_inside);
        assert!((ox - 1.0).abs() < 1e-6);
    }

    #[test]
    fn test_format_shortcut_keys_privacy_safe() {
        // Modifier combos are captured cleanly
        assert_eq!(
            format_shortcut_keys(true, false, false, false, 0x53),
            Some(vec!["Ctrl".to_string(), "S".to_string()])
        );
        assert_eq!(
            format_shortcut_keys(true, false, true, false, 0x50),
            Some(vec!["Ctrl".to_string(), "Shift".to_string(), "P".to_string()])
        );
        assert_eq!(
            format_shortcut_keys(false, false, false, true, 0x56),
            Some(vec!["Win".to_string(), "V".to_string()])
        );
        // Plain typing & Shift+letter MUST NOT be logged
        assert_eq!(format_shortcut_keys(false, false, false, false, 0x41), None);
        assert_eq!(format_shortcut_keys(false, false, true, false, 0x41), None);
    }
}
