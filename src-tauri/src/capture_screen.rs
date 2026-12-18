use crate::capture_audio::{
    stop_audio_meter_internal, AudioCaptureHandle, AudioMeterState, PreparedAudioCapture,
};
use crate::log_diagnostic;
use crate::mouse_tracker::MouseTrackerHandle;
use crate::project::{
    create_project_dirs_with_suffix, query_disk_free_mb, save_manifest, CaptureBounds, PausedRange,
    ProjectManifest,
};
use crate::region_frame::{hide_hollow_frame, set_hollow_frame_recording, show_hollow_frame};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::Local;
use serde::{Deserialize, Serialize};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc, Arc, Mutex,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State};

use windows_capture::{
    capture::{CaptureControl, Context, GraphicsCaptureApiHandler},
    encoder::{AudioSettingsBuilder, ContainerSettingsBuilder, VideoEncoder, VideoSettingsBuilder},
    frame::Frame,
    graphics_capture_api::InternalCaptureControl,
    monitor::Monitor,
    settings::{
        ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
    },
    window::Window,
};

#[cfg(target_os = "windows")]
use windows_sys::Win32::{
    Foundation::{CloseHandle, BOOL, HWND, LPARAM, RECT},
    Graphics::{
        Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS},
        Gdi::{
            BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC,
            GetMonitorInfoW, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
            DIB_RGB_COLORS, HMONITOR, MONITORINFO, SRCCOPY,
        },
    },
    Storage::Xps::PrintWindow,
    System::Threading::{
        AttachThreadInput, GetCurrentThreadId, OpenProcess, QueryFullProcessImageNameW,
        PROCESS_QUERY_LIMITED_INFORMATION,
    },
    UI::WindowsAndMessaging::{
        BringWindowToTop, EnumWindows, GetForegroundWindow, GetWindowLongPtrW, GetWindowPlacement,
        GetWindowRect, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
        IsWindowVisible, SetForegroundWindow, ShowWindow, GWL_EXSTYLE, SW_RESTORE, SW_SHOW,
        WINDOWPLACEMENT, WS_EX_TOOLWINDOW,
    },
};

#[derive(Debug, Clone, Serialize)]
pub struct MonitorInfo {
    pub index: usize,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub refresh_rate: u32,
    pub bounds: CaptureBounds,
}

#[derive(Debug, Clone, Serialize)]
pub struct WindowInfo {
    pub hwnd: isize,
    pub title: String,
    pub process_name: String,
    pub bounds: CaptureBounds,
    pub is_minimized: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct RegionSelectorInitPayload {
    pub monitor_index: usize,
    pub monitor_bounds: CaptureBounds,
    pub snapshot_path: Option<String>,
    pub snapshot_nonce: u64,
}

#[derive(Debug, Deserialize)]
pub struct StartRecordingConfig {
    pub target_kind: String, // "monitor" | "window" | "region"
    pub monitor_index: Option<usize>,
    pub window_hwnd: Option<isize>,
    pub crop_rect: Option<CaptureBounds>,
    pub hide_cursor: bool,
    pub hide_border: bool,
    pub minimize_studio: Option<bool>,
    pub capture_mic: bool,
    pub capture_system_audio: bool,
    pub mic_device_id: Option<String>,
    pub system_device_id: Option<String>,
    pub fps: Option<u32>,
    pub bitrate: Option<u32>,
    pub session_group_id: Option<String>,
    pub segment_index: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ActiveRecordingInfo {
    pub project_id: String,
    pub project_dir: String,
    pub started_at_unix_ms: u64,
    pub bounds: CaptureBounds,
    pub target_name: String,
}

pub struct SessionFlags {
    output_path: PathBuf,
    width: u32,
    height: u32,
    fps: u32,
    bitrate: u32,
    frame_counter: Arc<AtomicU64>,
    paused_flag: Arc<AtomicBool>,
}

pub struct SessionCapture {
    encoder: Option<VideoEncoder>,
    frame_counter: Arc<AtomicU64>,
    paused_flag: Arc<AtomicBool>,
    error_count: u32,
}

impl GraphicsCaptureApiHandler for SessionCapture {
    type Flags = SessionFlags;
    type Error = Box<dyn std::error::Error + Send + Sync>;

    fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
        let flags = ctx.flags;
        let enc_w = ((flags.width / 2) * 2).max(2);
        let enc_h = ((flags.height / 2) * 2).max(2);

        log_diagnostic(&format!(
            "SessionCapture::new {}x{} @ {}fps bitrate={}",
            enc_w, enc_h, flags.fps, flags.bitrate
        ));

        let video_settings = VideoSettingsBuilder::new(enc_w, enc_h)
            .frame_rate(flags.fps)
            .bitrate(flags.bitrate);

        let encoder = VideoEncoder::new(
            video_settings,
            AudioSettingsBuilder::default().disabled(true),
            ContainerSettingsBuilder::default(),
            &flags.output_path,
        )?;

        Ok(Self {
            encoder: Some(encoder),
            frame_counter: flags.frame_counter,
            paused_flag: flags.paused_flag,
            error_count: 0,
        })
    }

    fn on_frame_arrived(
        &mut self,
        frame: &mut Frame,
        _capture_control: InternalCaptureControl,
    ) -> Result<(), Self::Error> {
        if self.paused_flag.load(Ordering::Relaxed) {
            return Ok(());
        }
        if let Some(encoder) = self.encoder.as_mut() {
            let res = catch_unwind(AssertUnwindSafe(|| encoder.send_frame(frame)));
            match res {
                Ok(Ok(())) => {
                    self.frame_counter.fetch_add(1, Ordering::Relaxed);
                }
                Ok(Err(e)) => {
                    self.error_count += 1;
                    if self.error_count <= 5 {
                        log_diagnostic(&format!(
                            "on_frame_arrived send_frame error #{}: {e}",
                            self.error_count
                        ));
                    }
                    // Do NOT kill the entire capture session on transient/resize frame errors
                }
                Err(_) => {
                    self.error_count += 1;
                    log_diagnostic("on_frame_arrived PANIC caught inside VideoEncoder::send_frame; disabling encoder cleanly");
                    self.encoder = None;
                }
            }
        }
        Ok(())
    }

    fn on_closed(&mut self) -> Result<(), Self::Error> {
        if let Some(encoder) = self.encoder.take() {
            let res = catch_unwind(AssertUnwindSafe(|| encoder.finish()));
            match res {
                Ok(Ok(())) => log_diagnostic("VideoEncoder::finish succeeded"),
                Ok(Err(e)) => log_diagnostic(&format!("VideoEncoder::finish error: {e}")),
                Err(_) => log_diagnostic("VideoEncoder::finish PANIC caught"),
            }
        }
        Ok(())
    }
}

struct ActiveSession {
    project_id: String,
    project_dir: PathBuf,
    target_kind: String,
    target_name: String,
    bounds: CaptureBounds,
    crop_rect: Option<CaptureBounds>,
    screen_path: PathBuf,
    mouse_events_path: PathBuf,
    started_at: Instant,
    frame_counter: Arc<AtomicU64>,
    paused_flag: Arc<AtomicBool>,
    pause_started_ms: Option<u64>,
    paused_ranges: Vec<PausedRange>,
    session_group_id: Option<String>,
    segment_index: Option<u32>,
    watchdog_stop: Arc<AtomicBool>,
    watchdog_join: Option<std::thread::JoinHandle<()>>,
    capture_control: CaptureControl<SessionCapture, Box<dyn std::error::Error + Send + Sync>>,
    audio_handle: AudioCaptureHandle,
    mouse_handle: MouseTrackerHandle,
}

pub struct RecordingState {
    active: Mutex<Option<ActiveSession>>,
}

impl Default for RecordingState {
    fn default() -> Self {
        Self {
            active: Mutex::new(None),
        }
    }
}

/// Clamp a user-selected relative crop rectangle safely inside monitor dimensions with even width/height.
pub fn clamp_crop_rect(crop: CaptureBounds, mon_w: i32, mon_h: i32) -> CaptureBounds {
    let x = crop.x.clamp(0, (mon_w - 64).max(0));
    let y = crop.y.clamp(0, (mon_h - 64).max(0));
    let max_w = (mon_w - x).max(2);
    let max_h = (mon_h - y).max(2);
    let w = ((crop.width.clamp(64.min(max_w), max_w) / 2) * 2).max(2);
    let h = ((crop.height.clamp(64.min(max_h), max_h) / 2) * 2).max(2);
    CaptureBounds {
        x,
        y,
        width: w,
        height: h,
    }
}

fn monitor_bounds(mon: &Monitor) -> CaptureBounds {
    let fallback_w = mon.width().unwrap_or(1920) as i32;
    let fallback_h = mon.height().unwrap_or(1080) as i32;
    #[cfg(target_os = "windows")]
    unsafe {
        let mut info: MONITORINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if GetMonitorInfoW(mon.as_raw_hmonitor() as HMONITOR, &mut info) != 0 {
            let r = info.rcMonitor;
            return CaptureBounds {
                x: r.left,
                y: r.top,
                width: (r.right - r.left).max(2),
                height: (r.bottom - r.top).max(2),
            };
        }
    }
    CaptureBounds {
        x: 0,
        y: 0,
        width: fallback_w,
        height: fallback_h,
    }
}

/// Capture an exact pixel-accurate desktop snapshot of the target monitor via Win32 GDI BitBlt.
#[cfg(target_os = "windows")]
fn capture_monitor_snapshot_png(bounds: CaptureBounds, out_path: &PathBuf) -> Result<(), String> {
    let w = bounds.width.max(2) as u32;
    let h = bounds.height.max(2) as u32;
    unsafe {
        let screen_dc = GetDC(std::ptr::null_mut());
        if screen_dc.is_null() {
            return Err("GetDC failed".to_string());
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_null() {
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err("CreateCompatibleDC failed".to_string());
        }

        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w as i32,
                biHeight: -(h as i32), // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [std::mem::zeroed()],
        };

        let mut bits: *mut std::ffi::c_void = std::ptr::null_mut();
        let hbm = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, std::ptr::null_mut(), 0);
        if hbm.is_null() || bits.is_null() {
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err("CreateDIBSection failed".to_string());
        }

        let old = SelectObject(mem_dc, hbm);
        let ok = BitBlt(
            mem_dc,
            0,
            0,
            w as i32,
            h as i32,
            screen_dc,
            bounds.x,
            bounds.y,
            SRCCOPY,
        );

        let result = if ok != 0 {
            let src = std::slice::from_raw_parts(bits as *const u8, (w * h * 4) as usize);
            let mut rgb = vec![0u8; (w * h * 3) as usize];
            for i in 0..(w * h) as usize {
                rgb[i * 3] = src[i * 4 + 2];
                rgb[i * 3 + 1] = src[i * 4 + 1];
                rgb[i * 3 + 2] = src[i * 4];
            }
            let file = std::fs::File::create(out_path)
                .map_err(|e| format!("create snapshot file failed: {e}"))?;
            let bw = std::io::BufWriter::new(file);
            let mut encoder = png::Encoder::new(bw, w, h);
            encoder.set_color(png::ColorType::Rgb);
            encoder.set_depth(png::BitDepth::Eight);
            encoder.set_compression(png::Compression::Fast);
            let mut writer = encoder
                .write_header()
                .map_err(|e| format!("png header failed: {e}"))?;
            writer
                .write_image_data(&rgb)
                .map_err(|e| format!("png write failed: {e}"))?;
            Ok(())
        } else {
            Err("BitBlt failed".to_string())
        };

        SelectObject(mem_dc, old);
        DeleteObject(hbm);
        DeleteDC(mem_dc);
        ReleaseDC(std::ptr::null_mut(), screen_dc);
        result
    }
}

/// Prefer DWMWA_EXTENDED_FRAME_BOUNDS to exclude Win11 invisible ~7px drop-shadow border.
#[cfg(target_os = "windows")]
fn exact_window_bounds(hwnd_raw: isize) -> Option<CaptureBounds> {
    let hwnd = hwnd_raw as HWND;
    unsafe {
        if IsIconic(hwnd) != 0 {
            let mut wp: WINDOWPLACEMENT = std::mem::zeroed();
            wp.length = std::mem::size_of::<WINDOWPLACEMENT>() as u32;
            if GetWindowPlacement(hwnd, &mut wp) != 0 {
                let r = wp.rcNormalPosition;
                let w = (r.right - r.left).max(160);
                let h = (r.bottom - r.top).max(120);
                return Some(CaptureBounds {
                    x: r.left,
                    y: r.top,
                    width: w,
                    height: h,
                });
            }
            return Some(CaptureBounds {
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
            });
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
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        if width < 80 || height < 60 {
            return None;
        }
        Some(CaptureBounds {
            x: rect.left,
            y: rect.top,
            width,
            height,
        })
    }
}

#[cfg(target_os = "windows")]
fn process_name_for_hwnd(hwnd: HWND) -> String {
    unsafe {
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 {
            return "App".to_string();
        }
        let hproc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if hproc.is_null() {
            return "App".to_string();
        }
        let mut buf = [0u16; 512];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(hproc, 0, buf.as_mut_ptr(), &mut len);
        CloseHandle(hproc);
        if ok != 0 && len > 0 {
            let full = String::from_utf16_lossy(&buf[..len as usize]);
            if let Some(stem) = std::path::Path::new(&full)
                .file_stem()
                .and_then(|s| s.to_str())
            {
                return stem.to_string();
            }
        }
        "App".to_string()
    }
}

#[cfg(target_os = "windows")]
pub fn focus_window_internal(hwnd_raw: isize) {
    let hwnd = hwnd_raw as HWND;
    unsafe {
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        } else {
            ShowWindow(hwnd, SW_SHOW);
        }

        let fg = GetForegroundWindow();
        let cur_tid = GetCurrentThreadId();
        let fg_tid = if !fg.is_null() {
            GetWindowThreadProcessId(fg, std::ptr::null_mut())
        } else {
            0
        };
        let target_tid = GetWindowThreadProcessId(hwnd, std::ptr::null_mut());

        if fg_tid != 0 && fg_tid != cur_tid {
            AttachThreadInput(cur_tid, fg_tid, 1);
        }
        if target_tid != 0 && target_tid != cur_tid {
            AttachThreadInput(cur_tid, target_tid, 1);
        }

        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);

        if fg_tid != 0 && fg_tid != cur_tid {
            AttachThreadInput(cur_tid, fg_tid, 0);
        }
        if target_tid != 0 && target_tid != cur_tid {
            AttachThreadInput(cur_tid, target_tid, 0);
        }
    }
}

#[tauri::command]
pub fn focus_window(hwnd: isize) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    focus_window_internal(hwnd);
    #[cfg(not(target_os = "windows"))]
    let _ = hwnd;
    Ok(())
}

/// Capture real desktop image of target monitor and open fullscreen Snipaste-style region selector.
#[tauri::command]
pub async fn open_region_selector(app: AppHandle, monitor_index: usize) -> Result<(), String> {
    let monitors = Monitor::enumerate().map_err(|e| format!("Monitor::enumerate failed: {e}"))?;
    let mon = monitors
        .into_iter()
        .nth(monitor_index)
        .ok_or_else(|| format!("显示器 #{monitor_index} 不存在"))?;
    let bounds = monitor_bounds(&mon);

    // Hide any previous hollow frame and briefly hide main window so user sees their REAL desktop underneath!
    hide_hollow_frame();
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.hide();
    }

    let snapshot_path = tauri::async_runtime::spawn_blocking(move || -> Option<String> {
        // Give Windows DWM 140ms to finish hiding the CueCast window before BitBlt
        std::thread::sleep(Duration::from_millis(140));
        #[cfg(target_os = "windows")]
        {
            let tmp_path = std::env::temp_dir().join("cuecast_region_bg.png");
            if capture_monitor_snapshot_png(bounds, &tmp_path).is_ok() {
                return Some(tmp_path.to_string_lossy().into_owned());
            }
        }
        None
    })
    .await
    .unwrap_or(None);

    let win = app
        .get_webview_window("region")
        .ok_or_else(|| "region selector window not found".to_string())?;

    let _ = win.set_content_protected(true);
    let _ = win.set_position(PhysicalPosition::new(bounds.x, bounds.y));
    let _ = win.set_size(PhysicalSize::new(bounds.width as u32, bounds.height as u32));

    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let _ = app.emit(
        "region:init",
        RegionSelectorInitPayload {
            monitor_index,
            monitor_bounds: bounds,
            snapshot_path,
            snapshot_nonce: nonce,
        },
    );
    win.show()
        .map_err(|e| format!("show region selector failed: {e}"))?;
    let _ = win.set_focus();
    Ok(())
}

#[tauri::command]
pub fn close_region_selector(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("region") {
        let _ = win.hide();
    }
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }
    Ok(())
}

/// Show the persistent, always-on-top, hollow movable/resizable recording frame on the live desktop.
#[tauri::command]
pub fn show_region_frame(
    app: AppHandle,
    monitor_index: usize,
    crop_rect: CaptureBounds,
) -> Result<(), String> {
    let monitors = Monitor::enumerate().map_err(|e| format!("Monitor::enumerate failed: {e}"))?;
    let mon = monitors
        .into_iter()
        .nth(monitor_index)
        .ok_or_else(|| format!("显示器 #{monitor_index} 不存在"))?;
    let bounds = monitor_bounds(&mon);
    show_hollow_frame(&app, monitor_index, bounds, crop_rect, false);
    Ok(())
}

#[tauri::command]
pub fn hide_region_frame() -> Result<(), String> {
    hide_hollow_frame();
    Ok(())
}

/// Capture a downscaled PNG data-URL preview of a target window via Win32 PrintWindow off the IPC thread.
#[tauri::command]
pub async fn capture_window_thumbnail(hwnd: isize) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
        #[cfg(target_os = "windows")]
        unsafe {
            let h = hwnd as HWND;
            if IsIconic(h) != 0 {
                return Ok(None);
            }
            let mut rect: RECT = std::mem::zeroed();
            if GetWindowRect(h, &mut rect) == 0 {
                return Ok(None);
            }
            let src_w = (rect.right - rect.left).max(0) as u32;
            let src_h = (rect.bottom - rect.top).max(0) as u32;
            if src_w < 64 || src_h < 64 || src_w > 8192 || src_h > 8192 {
                return Ok(None);
            }

            let screen_dc = GetDC(std::ptr::null_mut());
            if screen_dc.is_null() {
                return Ok(None);
            }
            let mem_dc = CreateCompatibleDC(screen_dc);
            if mem_dc.is_null() {
                ReleaseDC(std::ptr::null_mut(), screen_dc);
                return Ok(None);
            }

            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: src_w as i32,
                    biHeight: -(src_h as i32), // top-down DIB
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB,
                    biSizeImage: 0,
                    biXPelsPerMeter: 0,
                    biYPelsPerMeter: 0,
                    biClrUsed: 0,
                    biClrImportant: 0,
                },
                bmiColors: [std::mem::zeroed()],
            };

            let mut bits: *mut std::ffi::c_void = std::ptr::null_mut();
            let hbm =
                CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, std::ptr::null_mut(), 0);
            if hbm.is_null() || bits.is_null() {
                DeleteDC(mem_dc);
                ReleaseDC(std::ptr::null_mut(), screen_dc);
                return Ok(None);
            }

            const PW_RENDERFULLCONTENT: u32 = 2;
            let old = SelectObject(mem_dc, hbm);
            let ok = PrintWindow(h, mem_dc, PW_RENDERFULLCONTENT);
            let mut png_data_url: Option<String> = None;

            if ok != 0 {
                let src_slice =
                    std::slice::from_raw_parts(bits as *const u8, (src_w * src_h * 4) as usize);

                let max_w: u32 = 420;
                let (dst_w, dst_h) = if src_w > max_w {
                    let scale = max_w as f64 / src_w as f64;
                    (max_w, ((src_h as f64 * scale).round() as u32).max(1))
                } else {
                    (src_w, src_h)
                };

                let mut rgba = vec![0u8; (dst_w * dst_h * 4) as usize];
                for y in 0..dst_h {
                    let sy =
                        ((y as u64 * src_h as u64) / dst_h as u64).min((src_h - 1) as u64) as u32;
                    for x in 0..dst_w {
                        let sx = ((x as u64 * src_w as u64) / dst_w as u64)
                            .min((src_w - 1) as u64) as u32;
                        let si = ((sy * src_w + sx) * 4) as usize;
                        let di = ((y * dst_w + x) * 4) as usize;
                        rgba[di] = src_slice[si + 2];
                        rgba[di + 1] = src_slice[si + 1];
                        rgba[di + 2] = src_slice[si];
                        rgba[di + 3] = 255;
                    }
                }

                let mut png_bytes = Vec::new();
                let encoded_ok = {
                    let mut encoder = png::Encoder::new(&mut png_bytes, dst_w, dst_h);
                    encoder.set_color(png::ColorType::Rgba);
                    encoder.set_depth(png::BitDepth::Eight);
                    match encoder.write_header() {
                        Ok(mut writer) => writer.write_image_data(&rgba).is_ok(),
                        Err(_) => false,
                    }
                };
                if encoded_ok {
                    png_data_url =
                        Some(format!("data:image/png;base64,{}", BASE64.encode(&png_bytes)));
                }
            }

            SelectObject(mem_dc, old);
            DeleteObject(hbm);
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            Ok(png_data_url)
        }

        #[cfg(not(target_os = "windows"))]
        {
            let _ = hwnd;
            Ok(None)
        }
    })
    .await
    .map_err(|e| format!("capture_window_thumbnail join error: {e}"))?
}

#[tauri::command]
pub async fn list_monitors() -> Result<Vec<MonitorInfo>, String> {
    tauri::async_runtime::spawn_blocking(|| -> Result<Vec<MonitorInfo>, String> {
        let monitors =
            Monitor::enumerate().map_err(|e| format!("Monitor::enumerate failed: {e}"))?;
        let mut list = Vec::with_capacity(monitors.len());
        for (index, mon) in monitors.into_iter().enumerate() {
            let name = mon
                .name()
                .unwrap_or_else(|_| format!("Monitor {}", index + 1));
            let bounds = monitor_bounds(&mon);
            let width = mon.width().unwrap_or(bounds.width as u32);
            let height = mon.height().unwrap_or(bounds.height as u32);
            let refresh_rate = mon.refresh_rate().unwrap_or(60);
            list.push(MonitorInfo {
                index,
                name,
                width,
                height,
                refresh_rate,
                bounds,
            });
        }
        Ok(list)
    })
    .await
    .map_err(|e| format!("list_monitors join error: {e}"))?
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn enum_windows_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let list = &mut *(lparam as *mut Vec<WindowInfo>);
    if IsWindowVisible(hwnd) == 0 {
        return 1;
    }

    let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    if (ex_style & (WS_EX_TOOLWINDOW as isize)) != 0 {
        return 1;
    }

    let mut cloaked: u32 = 0;
    let hr = DwmGetWindowAttribute(
        hwnd,
        DWMWA_CLOAKED as u32,
        &mut cloaked as *mut u32 as *mut _,
        std::mem::size_of::<u32>() as u32,
    );
    if hr == 0 && cloaked != 0 {
        return 1;
    }

    let len = GetWindowTextLengthW(hwnd);
    if len <= 0 {
        return 1;
    }
    let mut title_buf = vec![0u16; (len + 1) as usize];
    let copied = GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32);
    if copied <= 0 {
        return 1;
    }
    let title = String::from_utf16_lossy(&title_buf[..copied as usize])
        .trim()
        .to_string();
    if title.is_empty()
        || title == "Program Manager"
        || title.contains("CueCast Stealth Prompter")
        || title.contains("CueCast Region Selector")
        || title.contains("CueCast Region Frame")
        || title.contains("CueCast Live Monitor")
    {
        return 1;
    }

    let is_minimized = IsIconic(hwnd) != 0;
    let hwnd_raw = hwnd as isize;
    let Some(bounds) = exact_window_bounds(hwnd_raw) else {
        return 1;
    };
    let process_name = process_name_for_hwnd(hwnd);

    list.push(WindowInfo {
        hwnd: hwnd_raw,
        title,
        process_name,
        bounds,
        is_minimized,
    });
    1
}

/// Enumerate ALL visible top-level application windows off the IPC thread.
#[tauri::command]
pub async fn list_windows() -> Result<Vec<WindowInfo>, String> {
    tauri::async_runtime::spawn_blocking(|| -> Result<Vec<WindowInfo>, String> {
        let mut list: Vec<WindowInfo> = Vec::new();
        #[cfg(target_os = "windows")]
        unsafe {
            let ptr = &mut list as *mut Vec<WindowInfo> as LPARAM;
            EnumWindows(Some(enum_windows_cb), ptr);
        }
        list.sort_by(|a, b| {
            a.is_minimized
                .cmp(&b.is_minimized)
                .then(
                    a.process_name
                        .to_lowercase()
                        .cmp(&b.process_name.to_lowercase()),
                )
                .then(a.title.cmp(&b.title))
        });
        Ok(list)
    })
    .await
    .map_err(|e| format!("list_windows join error: {e}"))?
}

#[tauri::command]
pub fn is_recording(state: State<'_, RecordingState>) -> bool {
    state.active.lock().map(|g| g.is_some()).unwrap_or(false)
}

#[tauri::command]
pub fn start_recording(
    app: AppHandle,
    state: State<'_, RecordingState>,
    meter_state: State<'_, AudioMeterState>,
    config: StartRecordingConfig,
) -> Result<ActiveRecordingInfo, String> {
    let mut guard = state
        .active
        .lock()
        .map_err(|_| "RecordingState lock poisoned".to_string())?;
    if guard.is_some() {
        return Err("已经正在录制中，请先停止当前录制".to_string());
    }

    log_diagnostic(&format!(
        "start_recording kind={} monitor={:?} hwnd={:?} mic={} sys={}",
        config.target_kind,
        config.monitor_index,
        config.window_hwnd,
        config.capture_mic,
        config.capture_system_audio
    ));

    stop_audio_meter_internal(&meter_state);

    let suffix = config
        .segment_index
        .filter(|&i| i >= 1)
        .map(|i| format!("p{i:02}"));
    let (project_id, project_dir, raw_dir) =
        create_project_dirs_with_suffix(&app, suffix.as_deref())?;
    let screen_path = raw_dir.join("screen.mp4");
    let mic_path = raw_dir.join("mic.wav");
    let system_path = raw_dir.join("system.wav");
    let mouse_events_path = raw_dir.join("mouse_events.ndjson");

    // Pre-flight disk check: refuse to start if target drive has < 500 MB free
    if let Some(free_mb) = query_disk_free_mb(&project_dir) {
        if free_mb < 500 {
            let _ = std::fs::remove_dir_all(&project_dir);
            return Err(format!(
                "目标磁盘剩余空间仅剩 {free_mb} MB（不足 500 MB），请先清理磁盘或更改存储目录后再开始录制"
            ));
        }
    }

    let paused_flag = Arc::new(AtomicBool::new(false));
    let prepared_audio = PreparedAudioCapture::prepare(
        config.capture_mic,
        config.capture_system_audio,
        config.mic_device_id.clone(),
        config.system_device_id.clone(),
        mic_path,
        system_path,
        paused_flag.clone(),
        None,
    )?;

    let cursor_setting = if config.hide_cursor {
        CursorCaptureSettings::WithoutCursor
    } else {
        CursorCaptureSettings::WithCursor
    };
    let border_setting = if config.hide_border {
        DrawBorderSettings::WithoutBorder
    } else {
        DrawBorderSettings::Default
    };

    // Default 30fps / 4.5Mbps (sharp 1080p UI text while cutting raw disk usage ~45%)
    let fps = config.fps.unwrap_or(30).clamp(24, 60);
    let bitrate = config.bitrate.unwrap_or(4_500_000);
    let frame_counter = Arc::new(AtomicU64::new(0));

    // 1. Always exclude CueCast main window from WGC capture AND remove it from bottom Windows taskbar
    //    while recording — even if the user manually pops CueCast open from the tray mid-recording!
    // 2. When minimize_studio is enabled, hide main window directly to system tray immediately!
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.set_content_protected(true);
        let _ = main_win.set_skip_taskbar(true);
        if config.minimize_studio.unwrap_or(false) {
            let _ = main_win.hide();
            std::thread::sleep(Duration::from_millis(140));
        }
    }

    let (target_kind, target_name, bounds, crop_rect, tracked_hwnd, capture_control) =
        if config.target_kind == "window" {
            hide_hollow_frame();
            let hwnd = config
                .window_hwnd
                .ok_or_else(|| "未选择目标窗口".to_string())?;

            #[cfg(target_os = "windows")]
            {
                focus_window_internal(hwnd);
                std::thread::sleep(Duration::from_millis(180));
            }

            let win = Window::from_raw_hwnd(hwnd as *mut std::ffi::c_void);
            let title = win.title().unwrap_or_else(|_| "Window".to_string());
            #[cfg(target_os = "windows")]
            let bounds =
                exact_window_bounds(hwnd).ok_or_else(|| "获取目标窗口可视尺寸失败".to_string())?;
            #[cfg(not(target_os = "windows"))]
            let bounds = CaptureBounds {
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
            };

            let flags = SessionFlags {
                output_path: screen_path.clone(),
                width: bounds.width as u32,
                height: bounds.height as u32,
                fps,
                bitrate,
                frame_counter: frame_counter.clone(),
                paused_flag: paused_flag.clone(),
            };
            let settings = Settings::new(
                win,
                cursor_setting,
                border_setting,
                SecondaryWindowSettings::Default,
                MinimumUpdateIntervalSettings::Default,
                DirtyRegionSettings::Default,
                ColorFormat::Rgba8,
                flags,
            );
            let control = SessionCapture::start_free_threaded(settings)
                .map_err(|e| format!("启动窗口 WGC 录屏失败: {e}"))?;
            ("window".to_string(), title, bounds, None, Some(hwnd), control)
        } else {
            let idx = config.monitor_index.unwrap_or(0);
            let monitors =
                Monitor::enumerate().map_err(|e| format!("Monitor::enumerate failed: {e}"))?;
            let mon = monitors
                .into_iter()
                .nth(idx)
                .ok_or_else(|| format!("显示器 #{idx} 不存在"))?;
            let name = mon
                .name()
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| format!("显示器 {}", idx + 1));
            let mon_bounds = monitor_bounds(&mon);
            let enc_w = mon.width().unwrap_or(mon_bounds.width as u32);
            let enc_h = mon.height().unwrap_or(mon_bounds.height as u32);

            let (kind, final_name, final_bounds, final_crop) =
                if config.target_kind == "region" {
                    let raw_crop = config
                        .crop_rect
                        .ok_or_else(|| "未框选录制区域，请先点击「框选区域」".to_string())?;
                    let clamped = clamp_crop_rect(raw_crop, enc_w as i32, enc_h as i32);
                    // Keep stealth hollow frame visible (red recording border, invisible to WGC!)
                    show_hollow_frame(&app, idx, mon_bounds, clamped, true);
                    let region_screen_bounds = CaptureBounds {
                        x: mon_bounds.x + clamped.x,
                        y: mon_bounds.y + clamped.y,
                        width: clamped.width,
                        height: clamped.height,
                    };
                    (
                        "region".to_string(),
                        format!("区域 {}×{} ({})", clamped.width, clamped.height, name),
                        region_screen_bounds,
                        Some(clamped),
                    )
                } else {
                    hide_hollow_frame();
                    ("monitor".to_string(), name, mon_bounds, None)
                };

            let flags = SessionFlags {
                output_path: screen_path.clone(),
                width: enc_w,
                height: enc_h,
                fps,
                bitrate,
                frame_counter: frame_counter.clone(),
                paused_flag: paused_flag.clone(),
            };
            let settings = Settings::new(
                mon,
                cursor_setting,
                border_setting,
                SecondaryWindowSettings::Default,
                MinimumUpdateIntervalSettings::Default,
                DirtyRegionSettings::Default,
                ColorFormat::Rgba8,
                flags,
            );
            let control = SessionCapture::start_free_threaded(settings)
                .map_err(|e| format!("启动显示器 WGC 录屏失败: {e}"))?;
            (kind, final_name, final_bounds, final_crop, None, control)
        };

    let started_at = Instant::now();
    let started_at_unix_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let audio_handle = prepared_audio.trigger_start(started_at);
    let mouse_handle = MouseTrackerHandle::start(
        bounds,
        tracked_hwnd,
        paused_flag.clone(),
        started_at,
        mouse_events_path.clone(),
    )?;

    let info = ActiveRecordingInfo {
        project_id: project_id.clone(),
        project_dir: project_dir.to_string_lossy().into_owned(),
        started_at_unix_ms,
        bounds,
        target_name: target_name.clone(),
    };

    // 24H+ Long-Duration Watchdog Thread:
    // 1) Prevents Windows sleep/display-off via SetThreadExecutionState while recording
    // 2) Polls free disk space every 10s (<2GB warning, <500MB graceful auto-stop)
    let watchdog_stop = Arc::new(AtomicBool::new(false));
    let wd_stop_clone = watchdog_stop.clone();
    let wd_app = app.clone();
    let wd_dir = project_dir.clone();
    let watchdog_join = std::thread::Builder::new()
        .name("cuecast-long-rec-watchdog".to_string())
        .spawn(move || {
            #[cfg(target_os = "windows")]
            unsafe {
                use windows_sys::Win32::System::Power::{
                    SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED,
                };
                SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED);
            }

            let mut warned_low = false;
            let mut ticks: u32 = 0;
            while !wd_stop_clone.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(500));
                ticks = ticks.wrapping_add(1);
                if ticks % 20 == 0 {
                    // Every 10 seconds
                    if let Some(free_mb) = query_disk_free_mb(&wd_dir) {
                        if free_mb < 500 {
                            log_diagnostic(&format!(
                                "CRITICAL: Disk space critically low ({free_mb} MB) — triggering graceful auto-stop!"
                            ));
                            let _ = wd_app.emit("studio:low-disk-autostop", free_mb);
                            break;
                        } else if free_mb < 2048 && !warned_low {
                            warned_low = true;
                            log_diagnostic(&format!(
                                "WARNING: Disk space below 2 GB ({free_mb} MB remaining)"
                            ));
                            let _ = wd_app.emit("studio:storage-warning", free_mb);
                        }
                    }
                }
            }

            #[cfg(target_os = "windows")]
            unsafe {
                use windows_sys::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS};
                SetThreadExecutionState(ES_CONTINUOUS);
            }
        })
        .ok();

    *guard = Some(ActiveSession {
        project_id,
        project_dir,
        target_kind,
        target_name,
        bounds,
        crop_rect,
        screen_path,
        mouse_events_path,
        started_at,
        frame_counter,
        paused_flag,
        pause_started_ms: None,
        paused_ranges: Vec::new(),
        session_group_id: config.session_group_id,
        segment_index: config.segment_index,
        watchdog_stop,
        watchdog_join,
        capture_control,
        audio_handle,
        mouse_handle,
    });

    log_diagnostic(&format!("start_recording active project={}", info.project_id));
    Ok(info)
}

#[tauri::command]
pub fn pause_recording(app: AppHandle, state: State<'_, RecordingState>) -> Result<bool, String> {
    let mut guard = state
        .active
        .lock()
        .map_err(|_| "RecordingState lock poisoned".to_string())?;
    let Some(sess) = guard.as_mut() else {
        return Err("当前没有进行中的录制".to_string());
    };
    if !sess.paused_flag.swap(true, Ordering::SeqCst) {
        let now_ms = sess.started_at.elapsed().as_millis() as u64;
        sess.pause_started_ms = Some(now_ms);
        log_diagnostic(&format!("pause_recording @ {now_ms}ms"));
        let _ = app.emit("studio:pause-state", true);
    }
    Ok(true)
}

#[tauri::command]
pub fn resume_recording(app: AppHandle, state: State<'_, RecordingState>) -> Result<bool, String> {
    let mut guard = state
        .active
        .lock()
        .map_err(|_| "RecordingState lock poisoned".to_string())?;
    let Some(sess) = guard.as_mut() else {
        return Err("当前没有进行中的录制".to_string());
    };
    if sess.paused_flag.swap(false, Ordering::SeqCst) {
        let now_ms = sess.started_at.elapsed().as_millis() as u64;
        if let Some(p_start) = sess.pause_started_ms.take() {
            if now_ms > p_start + 100 {
                sess.paused_ranges.push(PausedRange {
                    start_ms: p_start,
                    end_ms: now_ms,
                });
            }
        }
        log_diagnostic(&format!("resume_recording @ {now_ms}ms"));
        let _ = app.emit("studio:pause-state", false);
    }
    Ok(false)
}

#[tauri::command]
pub async fn stop_recording(
    app: AppHandle,
    state: State<'_, RecordingState>,
    restore_window: Option<bool>,
) -> Result<ProjectManifest, String> {
    let session = {
        let mut guard = state
            .active
            .lock()
            .map_err(|_| "RecordingState lock poisoned".to_string())?;
        guard
            .take()
            .ok_or_else(|| "当前没有进行中的录制".to_string())?
    };

    // Stop keep-awake & disk watchdog cleanly
    session.watchdog_stop.store(true, Ordering::SeqCst);
    let wd_join = session.watchdog_join;

    let should_restore = restore_window.unwrap_or(true);
    if should_restore {
        // Switch hollow region frame back from red recording state to movable cyan state
        set_hollow_frame_recording(false);
        if let Some(main_win) = app.get_webview_window("main") {
            let _ = main_win.set_content_protected(false);
            let _ = main_win.set_skip_taskbar(false);
        }
        crate::restore_main_window(&app);
    }

    tauri::async_runtime::spawn_blocking(move || -> Result<ProjectManifest, String> {
        let duration_ms = session.started_at.elapsed().as_millis() as u64;
        let mut paused_ranges = session.paused_ranges;
        if let Some(p_start) = session.pause_started_ms {
            if duration_ms > p_start + 100 {
                paused_ranges.push(PausedRange {
                    start_ms: p_start,
                    end_ms: duration_ms,
                });
            }
        }
        log_diagnostic(&format!(
            "stop_recording project={} elapsed_ms={} pauses={}",
            session.project_id,
            duration_ms,
            paused_ranges.len()
        ));

        // 1. Stop WGC capture on a dedicated thread with a 6s safety timeout so a stalled GPU encoder
        // can NEVER block audio/mouse finalization or hang the app!
        let (stop_tx, stop_rx) = mpsc::channel();
        let cap_ctrl = session.capture_control;
        let _ = std::thread::Builder::new()
            .name("cuecast-wgc-stop".to_string())
            .spawn(move || {
                let res = catch_unwind(AssertUnwindSafe(|| cap_ctrl.stop()));
                match res {
                    Ok(Ok(())) => log_diagnostic("capture_control.stop() succeeded"),
                    Ok(Err(e)) => log_diagnostic(&format!("capture_control.stop() error: {e}")),
                    Err(_) => log_diagnostic("capture_control.stop() PANIC caught"),
                }
                let _ = stop_tx.send(());
            });

        // 2. Finalize audio WAVs and mouse_events.json IMMEDIATELY in parallel!
        let (mic_path, system_audio_path) = session.audio_handle.stop();
        let mouse_event_count = session.mouse_handle.stop().unwrap_or(0);

        // 3. Wait for Media Foundation to finish writing screen.mp4 moov atom.
        // Scale timeout dynamically with recording duration (15s base + 10s/hr, capped at 60s) so multi-hour MP4s never truncate!
        let captured_frames = session.frame_counter.load(Ordering::Relaxed);
        let hours = duration_ms / 3_600_000;
        let wait_secs = if captured_frames < 60 {
            15
        } else {
            (15 + hours * 10).min(60)
        };
        if stop_rx.recv_timeout(Duration::from_secs(wait_secs)).is_err() {
            log_diagnostic(&format!(
                "WARNING: capture_control.stop() timed out after {wait_secs}s; continuing safely"
            ));
        }

        if let Some(h) = wd_join {
            let _ = h.join();
        }

        let display_name = match session.segment_index.filter(|&i| i >= 1) {
            Some(idx) => format!("录制 {} · 第 {:02} 段", Local::now().format("%m-%d %H:%M"), idx),
            None => format!("录制 {}", Local::now().format("%m-%d %H:%M")),
        };

        let manifest = ProjectManifest {
            id: session.project_id.clone(),
            name: display_name,
            created_at: Local::now().to_rfc3339(),
            target_kind: session.target_kind,
            target_name: session.target_name,
            bounds: session.bounds,
            crop_rect: session.crop_rect,
            duration_ms,
            screen_frames: session.frame_counter.load(Ordering::Relaxed),
            mouse_event_count,
            project_dir: session.project_dir.to_string_lossy().into_owned(),
            screen_path: session.screen_path.to_string_lossy().into_owned(),
            camera_path: None,
            mic_path,
            system_audio_path,
            mouse_events_path: session.mouse_events_path.to_string_lossy().into_owned(),
            export_path: None,
            camera_offset_ms: 0,
            raw_size_bytes: 0,
            total_size_bytes: 0,
            raw_cleaned: false,
            external_source: false,
            paused_ranges,
            session_group_id: session.session_group_id,
            segment_index: session.segment_index,
            thumbnail_path: None,
        };

        save_manifest(&manifest)?;
        log_diagnostic(&format!(
            "stop_recording complete project={} frames={} mouse={}",
            manifest.id, manifest.screen_frames, manifest.mouse_event_count
        ));
        Ok(manifest)
    })
    .await
    .map_err(|e| format!("stop_recording join error: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_clamp_crop_rect_even_and_bounded() {
        let clamped = clamp_crop_rect(
            CaptureBounds {
                x: -20,
                y: 100,
                width: 801,
                height: 605,
            },
            1920,
            1080,
        );
        assert_eq!(clamped.x, 0);
        assert_eq!(clamped.y, 100);
        assert_eq!(clamped.width, 800);
        assert_eq!(clamped.height, 604);
    }
}
