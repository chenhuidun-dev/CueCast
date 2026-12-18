use crate::log_diagnostic;
use crate::wav_io::Rf64WavWriter;
use serde::Serialize;
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Mutex,
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

#[cfg(target_os = "windows")]
use wasapi::{
    get_default_device_for_role, initialize_mta, Device, DeviceCollection, Direction, Role,
    SampleType, StreamMode, WaveFormat,
};

pub const TARGET_SAMPLE_RATE: u32 = 48_000;
pub const TARGET_CHANNELS: u16 = 2;

/// Phase 2 hook: receives 16kHz mono f32 PCM frames.
pub type AudioTap = Arc<dyn Fn(&[f32]) + Send + Sync>;

#[derive(Debug, Clone, Serialize)]
pub struct AudioDeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct AudioDeviceLists {
    pub mic_devices: Vec<AudioDeviceInfo>,
    pub system_devices: Vec<AudioDeviceInfo>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AudioLevelsPayload {
    pub mic_level: f32,
    pub system_level: f32,
}

/// Compute silence frames needed ONLY for genuine WASAPI loopback silence gaps
/// (large tolerance prevents injecting mid-music zero cracks).
pub fn compute_silence_frames_needed(
    written_frames: u64,
    elapsed: Duration,
    sample_rate: u32,
    tolerance_frames: u64,
) -> u64 {
    let expected = (elapsed.as_secs_f64() * sample_rate as f64).floor() as u64;
    if expected > written_frames + tolerance_frames {
        expected - written_frames
    } else {
        0
    }
}

/// 7-tap windowed-sinc anti-aliasing FIR filter + 3:1 decimation (48kHz stereo -> 16kHz mono)
/// Prevents high-frequency aliasing distortion for cleaner Chinese/English ASR consonants.
pub fn downsample_48k_stereo_to_16k_mono(interleaved_stereo: &[f32]) -> Vec<f32> {
    const KERNEL: [f32; 7] = [0.036, 0.111, 0.216, 0.274, 0.216, 0.111, 0.036];
    let frames = interleaved_stereo.len() / 2;
    if frames < 3 {
        return Vec::new();
    }
    let out_len = frames / 3;
    let mut out = Vec::with_capacity(out_len);

    let mono_at = |idx: isize| -> f32 {
        let clamped = idx.clamp(0, (frames - 1) as isize) as usize;
        0.5 * (interleaved_stereo[clamped * 2] + interleaved_stereo[clamped * 2 + 1])
    };

    for i in 0..out_len {
        let center = (i * 3 + 1) as isize;
        let mut acc = 0.0f32;
        for (k, &w) in KERNEL.iter().enumerate() {
            acc += mono_at(center + (k as isize - 3)) * w;
        }
        out.push(acc);
    }
    out
}

/// Sample-accurate cross-packet fade-in gain (prevents sawtooth buzz when WASAPI packets < fade length!).
pub fn next_fade_in_gain(fade_in_remaining: &mut usize, fade_total: usize) -> f32 {
    if *fade_in_remaining == 0 || fade_total == 0 {
        return 1.0;
    }
    let done = fade_total.saturating_sub(*fade_in_remaining);
    let gain = done as f32 / fade_total as f32;
    *fade_in_remaining -= 1;
    gain
}

fn f32_to_i16(s: f32) -> i16 {
    let clamped = s.clamp(-1.0, 1.0);
    (clamped * i16::MAX as f32).round() as i16
}

#[cfg(target_os = "windows")]
pub fn open_wasapi_device(direction: Direction, device_id: Option<&str>) -> Result<Device, String> {
    if let Some(target_id) = device_id.filter(|s| !s.trim().is_empty()) {
        if let Ok(coll) = DeviceCollection::new(&direction) {
            if let Ok(count) = coll.get_nbr_devices() {
                for i in 0..count {
                    if let Ok(dev) = coll.get_device_at_index(i) {
                        if dev.get_id().ok().as_deref() == Some(target_id) {
                            return Ok(dev);
                        }
                    }
                }
            }
        }
    }
    // Prefer Multimedia role (used by music players & browsers), fallback to Console
    get_default_device_for_role(&direction, &Role::Multimedia)
        .or_else(|_| get_default_device_for_role(&direction, &Role::Console))
        .map_err(|e| format!("无法打开默认音频设备 ({direction}): {e}"))
}

#[tauri::command]
pub fn list_audio_devices() -> Result<AudioDeviceLists, String> {
    #[cfg(target_os = "windows")]
    {
        let _ = initialize_mta();
        let list_dir = |dir: Direction| -> Vec<AudioDeviceInfo> {
            let default_id = get_default_device_for_role(&dir, &Role::Multimedia)
                .or_else(|_| get_default_device_for_role(&dir, &Role::Console))
                .ok()
                .and_then(|d| d.get_id().ok());

            let mut out = Vec::new();
            if let Ok(coll) = DeviceCollection::new(&dir) {
                if let Ok(count) = coll.get_nbr_devices() {
                    for i in 0..count {
                        if let Ok(dev) = coll.get_device_at_index(i) {
                            let id = dev.get_id().unwrap_or_else(|_| format!("{i}"));
                            let name = dev
                                .get_friendlyname()
                                .unwrap_or_else(|_| format!("音频设备 #{}", i + 1));
                            let is_default = default_id.as_deref() == Some(id.as_str());
                            out.push(AudioDeviceInfo {
                                id,
                                name,
                                is_default,
                            });
                        }
                    }
                }
            }
            // Put default device first
            out.sort_by(|a, b| b.is_default.cmp(&a.is_default).then(a.name.cmp(&b.name)));
            out
        };

        Ok(AudioDeviceLists {
            mic_devices: list_dir(Direction::Capture),
            system_devices: list_dir(Direction::Render),
        })
    }
    #[cfg(not(target_os = "windows"))]
    Ok(AudioDeviceLists {
        mic_devices: Vec::new(),
        system_devices: Vec::new(),
    })
}

/// Real-time pre-recording VU meter so users can verify mic & music signal before recording.
pub struct AudioMeterState {
    stop_flag: Mutex<Option<Arc<AtomicBool>>>,
    join: Mutex<Option<JoinHandle<()>>>,
}

impl Default for AudioMeterState {
    fn default() -> Self {
        Self {
            stop_flag: Mutex::new(None),
            join: Mutex::new(None),
        }
    }
}

pub fn stop_audio_meter_internal(state: &AudioMeterState) {
    if let Ok(mut guard) = state.stop_flag.lock() {
        if let Some(flag) = guard.take() {
            flag.store(true, Ordering::SeqCst);
        }
    }
    if let Ok(mut jg) = state.join.lock() {
        if let Some(h) = jg.take() {
            let _ = h.join();
        }
    }
}

#[tauri::command]
pub fn start_audio_meter(
    app: AppHandle,
    state: State<'_, AudioMeterState>,
    mic_device_id: Option<String>,
    system_device_id: Option<String>,
) -> Result<(), String> {
    stop_audio_meter_internal(&state);

    let stop_flag = Arc::new(AtomicBool::new(false));
    let flag_clone = stop_flag.clone();

    let handle = thread::Builder::new()
        .name("cuecast-audio-meter".to_string())
        .spawn(move || {
            #[cfg(target_os = "windows")]
            {
                let _ = initialize_mta();
                let open_client = |dir: Direction, id: Option<&str>| {
                    let dev = open_wasapi_device(dir, id).ok()?;
                    let mut ac = dev.get_iaudioclient().ok()?;
                    let fmt = WaveFormat::new(
                        32,
                        32,
                        &SampleType::Float,
                        TARGET_SAMPLE_RATE as usize,
                        TARGET_CHANNELS as usize,
                        None,
                    );
                    let mode = StreamMode::PollingShared {
                        autoconvert: true,
                        buffer_duration_hns: 400_000,
                    };
                    ac.initialize_client(&fmt, &Direction::Capture, &mode).ok()?;
                    let cc = ac.get_audiocaptureclient().ok()?;
                    ac.start_stream().ok()?;
                    Some((ac, cc))
                };

                let mic_pair = open_client(Direction::Capture, mic_device_id.as_deref());
                let sys_pair = open_client(Direction::Render, system_device_id.as_deref());

                let mut mic_q: VecDeque<u8> = VecDeque::with_capacity(32768);
                let mut sys_q: VecDeque<u8> = VecDeque::with_capacity(32768);

                let compute_rms = |q: &mut VecDeque<u8>| -> f32 {
                    let frames = q.len() / 8;
                    if frames == 0 {
                        return 0.0;
                    }
                    let mut sum_sq = 0.0f64;
                    for _ in 0..frames {
                        let mut b0 = [0u8; 4];
                        let mut b1 = [0u8; 4];
                        for b in &mut b0 {
                            *b = q.pop_front().unwrap_or(0);
                        }
                        for b in &mut b1 {
                            *b = q.pop_front().unwrap_or(0);
                        }
                        let m = 0.5 * (f32::from_le_bytes(b0) + f32::from_le_bytes(b1));
                        sum_sq += (m as f64) * (m as f64);
                    }
                    let rms = (sum_sq / frames as f64).sqrt() as f32;
                    // Gentle visual boost for VU readability
                    (rms * 3.2).clamp(0.0, 1.0)
                };

                while !flag_clone.load(Ordering::Relaxed) {
                    if let Some((_, ref cc)) = mic_pair {
                        let _ = cc.read_from_device_to_deque(&mut mic_q);
                    }
                    if let Some((_, ref cc)) = sys_pair {
                        let _ = cc.read_from_device_to_deque(&mut sys_q);
                    }
                    let mic_level = compute_rms(&mut mic_q);
                    let system_level = compute_rms(&mut sys_q);
                    let _ = app.emit(
                        "audio:levels",
                        AudioLevelsPayload {
                            mic_level,
                            system_level,
                        },
                    );
                    thread::sleep(Duration::from_millis(75));
                }

                if let Some((ac, _)) = mic_pair {
                    let _ = ac.stop_stream();
                }
                if let Some((ac, _)) = sys_pair {
                    let _ = ac.stop_stream();
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = (app, flag_clone, mic_device_id, system_device_id);
            }
        })
        .map_err(|e| format!("spawn audio meter failed: {e}"))?;

    if let Ok(mut g) = state.stop_flag.lock() {
        *g = Some(stop_flag);
    }
    if let Ok(mut g) = state.join.lock() {
        *g = Some(handle);
    }
    Ok(())
}

#[tauri::command]
pub fn stop_audio_meter(state: State<'_, AudioMeterState>) {
    stop_audio_meter_internal(&state);
}

fn spawn_wasapi_track(
    name: &'static str,
    is_loopback: bool,
    device_id: Option<String>,
    output_path: PathBuf,
    ready_tx: mpsc::SyncSender<Result<(), String>>,
    go_rx: mpsc::Receiver<Instant>,
    stop_flag: Arc<AtomicBool>,
    paused_flag: Arc<AtomicBool>,
    tap: Option<AudioTap>,
) -> Result<JoinHandle<Result<PathBuf, String>>, String> {
    thread::Builder::new()
        .name(name.to_string())
        .spawn(move || -> Result<PathBuf, String> {
            #[cfg(target_os = "windows")]
            {
                let _ = initialize_mta();
                let device_dir = if is_loopback {
                    Direction::Render
                } else {
                    Direction::Capture
                };
                let init_wasapi = |dev_id: Option<&str>| -> Result<(wasapi::AudioClient, wasapi::AudioCaptureClient), String> {
                    let device = open_wasapi_device(device_dir, dev_id)?;
                    let mut ac = device
                        .get_iaudioclient()
                        .map_err(|e| format!("{name}: get_iaudioclient failed: {e}"))?;
                    let desired_format = WaveFormat::new(
                        32,
                        32,
                        &SampleType::Float,
                        TARGET_SAMPLE_RATE as usize,
                        TARGET_CHANNELS as usize,
                        None,
                    );
                    let (def_period, _) = ac.get_device_period().unwrap_or((100_000, 100_000));
                    let buffer_hns = (def_period * 10).max(1_000_000);
                    let mode = StreamMode::PollingShared {
                        autoconvert: true,
                        buffer_duration_hns: buffer_hns,
                    };
                    ac.initialize_client(&desired_format, &Direction::Capture, &mode)
                        .map_err(|e| format!("{name}: initialize_client failed: {e}"))?;
                    let cc = ac
                        .get_audiocaptureclient()
                        .map_err(|e| format!("{name}: get_audiocaptureclient failed: {e}"))?;
                    ac.start_stream()
                        .map_err(|e| format!("{name}: start_stream failed: {e}"))?;
                    Ok((ac, cc))
                };

                let (mut audio_client, mut capture_client) = match init_wasapi(device_id.as_deref()) {
                    Ok(pair) => pair,
                    Err(msg) => {
                        let _ = ready_tx.send(Err(msg.clone()));
                        return Err(msg);
                    }
                };

                // Record microphone as 48kHz MONO (50% smaller file size, zero quality loss);
                // keep system loopback as 48kHz STEREO for full music fidelity.
                // Uses Rf64WavWriter: standard RIFF WAV < 4 GiB, auto-upgrades to 64-bit RF64 >= 4 GiB!
                let out_channels: u16 = if is_loopback { TARGET_CHANNELS } else { 1 };
                let mut writer = match Rf64WavWriter::create(&output_path, out_channels, TARGET_SAMPLE_RATE) {
                    Ok(w) => w,
                    Err(e) => {
                        let _ = audio_client.stop_stream();
                        let msg = format!("{name}: create wav failed: {e}");
                        let _ = ready_tx.send(Err(msg.clone()));
                        return Err(msg);
                    }
                };

                // Signal that hardware stream is initialized and warm!
                let _ = ready_tx.send(Ok(()));

                // Wait for synchronized start signal `t0`
                let Ok(start_time) = go_rx.recv() else {
                    let _ = audio_client.stop_stream();
                    return Err(format!("{name}: cancelled before start"));
                };

                // Flush any stale pre-roll buffered samples before t0
                let mut drain_q: VecDeque<u8> = VecDeque::with_capacity(32768);
                let _ = capture_client.read_from_device_to_deque(&mut drain_q);

                let mut byte_queue: VecDeque<u8> = VecDeque::with_capacity(65536);
                let mut float_scratch: Vec<f32> = Vec::with_capacity(8192);
                let mut written_frames: u64 = 0;

                // Loopback tolerance = 160ms so normal scheduling jitter NEVER injects mid-music zeros.
                // Microphone NEVER injects mid-stream zeros during normal capture (eliminating click/pop cracks!).
                let loopback_tolerance_frames = (TARGET_SAMPLE_RATE as u64 * 160) / 1000;
                let fade_total: usize = if is_loopback { 480 } else { 960 }; // 10ms loopback / 20ms mic smooth ramp
                let mut fade_in_remaining: usize = if is_loopback { 0 } else { fade_total };
                let mut was_paused = false;
                let mut mic_warmup_active = !is_loopback;
                let mut last_header_flush = Instant::now();
                let mut consecutive_read_errs: u32 = 0;
                let mut last_reconnect_attempt = Instant::now() - Duration::from_secs(10);

                while !stop_flag.load(Ordering::Relaxed) {
                    let is_paused = paused_flag.load(Ordering::Relaxed);
                    // On pause -> resume transition: drop any stale buffered frames & start clean 20ms fade-in
                    if was_paused && !is_paused {
                        let _ = capture_client.read_from_device_to_deque(&mut byte_queue);
                        byte_queue.clear();
                        fade_in_remaining = fade_total;
                        was_paused = false;
                        thread::sleep(Duration::from_millis(6));
                        continue;
                    }
                    if is_paused {
                        was_paused = true;
                    }

                    // Periodic 30-second header flush so even abrupt power loss keeps all prior audio playable!
                    if last_header_flush.elapsed() >= Duration::from_secs(30) {
                        let _ = writer.flush_header();
                        last_header_flush = Instant::now();
                    }

                    match capture_client.read_from_device_to_deque(&mut byte_queue) {
                        Ok(_) => {
                            consecutive_read_errs = 0;
                        }
                        Err(e) => {
                            consecutive_read_errs = consecutive_read_errs.saturating_add(1);
                            if consecutive_read_errs >= 8
                                && last_reconnect_attempt.elapsed() >= Duration::from_secs(2)
                            {
                                last_reconnect_attempt = Instant::now();
                                log_diagnostic(&format!(
                                    "{name}: WASAPI read error ({e}), attempting auto-reconnect to default device..."
                                ));
                                let _ = audio_client.stop_stream();
                                // Try original device first, then fallback to current Windows default device
                                let reinit = init_wasapi(device_id.as_deref())
                                    .or_else(|_| init_wasapi(None));
                                match reinit {
                                    Ok((new_ac, new_cc)) => {
                                        audio_client = new_ac;
                                        capture_client = new_cc;
                                        byte_queue.clear();
                                        consecutive_read_errs = 0;
                                        fade_in_remaining = fade_total;
                                        // Pad elapsed gap during device outage so A/V sync stays aligned
                                        let gap = compute_silence_frames_needed(
                                            written_frames,
                                            start_time.elapsed(),
                                            TARGET_SAMPLE_RATE,
                                            loopback_tolerance_frames,
                                        );
                                        if gap > 0 {
                                            for _ in 0..(gap * out_channels as u64) {
                                                let _ = writer.write_sample_i16(0i16);
                                            }
                                            written_frames += gap;
                                        }
                                        log_diagnostic(&format!(
                                            "{name}: WASAPI auto-reconnect succeeded!"
                                        ));
                                    }
                                    Err(re_err) => {
                                        log_diagnostic(&format!(
                                            "{name}: WASAPI auto-reconnect retry pending: {re_err}"
                                        ));
                                    }
                                }
                            }
                        }
                    }

                    let avail_frames = byte_queue.len() / 8;
                    if avail_frames > 0 {
                        // Only loopback catches up genuine long speaker silence before writing new music
                        if is_loopback {
                            let gap = compute_silence_frames_needed(
                                written_frames + avail_frames as u64,
                                start_time.elapsed(),
                                TARGET_SAMPLE_RATE,
                                loopback_tolerance_frames,
                            );
                            if gap > 0 {
                                for _ in 0..(gap * TARGET_CHANNELS as u64) {
                                    let _ = writer.write_sample_i16(0i16);
                                }
                                written_frames += gap;
                                fade_in_remaining = fade_total;
                            }
                        }

                        float_scratch.clear();
                        let mut peak_abs = 0.0f32;
                        for _ in 0..avail_frames {
                            let mut b0 = [0u8; 4];
                            let mut b1 = [0u8; 4];
                            for b in &mut b0 {
                                *b = byte_queue.pop_front().unwrap_or(0);
                            }
                            for b in &mut b1 {
                                *b = byte_queue.pop_front().unwrap_or(0);
                            }
                            let l = f32::from_le_bytes(b0);
                            let r = f32::from_le_bytes(b1);
                            peak_abs = peak_abs.max(l.abs()).max(r.abs());
                            float_scratch.push(l);
                            float_scratch.push(r);
                        }

                        // Skip tiny all-zero hardware warm-up packets at the very beginning (<150ms) of mic capture
                        if mic_warmup_active {
                            if peak_abs < 1e-6 && start_time.elapsed() < Duration::from_millis(150) {
                                thread::sleep(Duration::from_millis(6));
                                continue;
                            }
                            mic_warmup_active = false;
                        }

                        for frame_idx in 0..avail_frames {
                            let mut l = if is_paused {
                                0.0
                            } else {
                                float_scratch[frame_idx * 2]
                            };
                            let mut r = if is_paused {
                                0.0
                            } else {
                                float_scratch[frame_idx * 2 + 1]
                            };

                            if !is_paused && fade_in_remaining > 0 {
                                let g = next_fade_in_gain(&mut fade_in_remaining, fade_total);
                                l *= g;
                                r *= g;
                                float_scratch[frame_idx * 2] = l;
                                float_scratch[frame_idx * 2 + 1] = r;
                            }
                            if out_channels == 1 {
                                let mono = 0.5 * (l + r);
                                let _ = writer.write_sample_i16(f32_to_i16(mono));
                            } else {
                                let _ = writer.write_sample_i16(f32_to_i16(l));
                                let _ = writer.write_sample_i16(f32_to_i16(r));
                            }
                        }
                        if is_paused {
                            fade_in_remaining = fade_total;
                        }
                        written_frames += avail_frames as u64;

                        if let Some(ref cb) = tap {
                            let mono16k = downsample_48k_stereo_to_16k_mono(&float_scratch);
                            if !mono16k.is_empty() {
                                cb(&mono16k);
                            }
                        }
                    } else if is_loopback {
                        // Loopback silent period: only pad if genuinely behind by >160ms
                        let gap = compute_silence_frames_needed(
                            written_frames,
                            start_time.elapsed(),
                            TARGET_SAMPLE_RATE,
                            loopback_tolerance_frames,
                        );
                        if gap > 0 {
                            for _ in 0..(gap * TARGET_CHANNELS as u64) {
                                let _ = writer.write_sample_i16(0i16);
                            }
                            written_frames += gap;
                            fade_in_remaining = fade_total;
                        }
                    }

                    thread::sleep(Duration::from_millis(6));
                }

                // Final tail pad for loopback if silent at the end
                if is_loopback {
                    let tail_gap = compute_silence_frames_needed(
                        written_frames,
                        start_time.elapsed(),
                        TARGET_SAMPLE_RATE,
                        0,
                    );
                    for _ in 0..(tail_gap * TARGET_CHANNELS as u64) {
                        let _ = writer.write_sample_i16(0i16);
                    }
                }

                let _ = audio_client.stop_stream();
                writer
                    .finalize()
                    .map_err(|e| format!("{name}: wav finalize failed: {e}"))?;
                Ok(output_path)
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = (is_loopback, device_id, ready_tx, go_rx, stop_flag, paused_flag, tap);
                Ok(output_path)
            }
        })
        .map_err(|e| format!("spawn {name} failed: {e}"))
}

pub struct PreparedAudioCapture {
    stop_flag: Arc<AtomicBool>,
    go_senders: Vec<mpsc::Sender<Instant>>,
    mic_join: Option<JoinHandle<Result<PathBuf, String>>>,
    sys_join: Option<JoinHandle<Result<PathBuf, String>>>,
}

impl PreparedAudioCapture {
    /// Pre-initialize selected WASAPI devices and wait until streams are warm before t0.
    pub fn prepare(
        capture_mic: bool,
        capture_system: bool,
        mic_device_id: Option<String>,
        system_device_id: Option<String>,
        mic_path: PathBuf,
        system_path: PathBuf,
        paused_flag: Arc<AtomicBool>,
        mic_tap: Option<AudioTap>,
    ) -> Result<Self, String> {
        let stop_flag = Arc::new(AtomicBool::new(false));
        let mut go_senders = Vec::new();
        let mut ready_receivers = Vec::new();

        let mic_join = if capture_mic {
            let (r_tx, r_rx) = mpsc::sync_channel(1);
            let (g_tx, g_rx) = mpsc::channel();
            let h = spawn_wasapi_track(
                "cuecast-mic",
                false,
                mic_device_id,
                mic_path,
                r_tx,
                g_rx,
                stop_flag.clone(),
                paused_flag.clone(),
                mic_tap,
            )?;
            go_senders.push(g_tx);
            ready_receivers.push(r_rx);
            Some(h)
        } else {
            None
        };

        let sys_join = if capture_system {
            let (r_tx, r_rx) = mpsc::sync_channel(1);
            let (g_tx, g_rx) = mpsc::channel();
            let h = spawn_wasapi_track(
                "cuecast-system-audio",
                true,
                system_device_id,
                system_path,
                r_tx,
                g_rx,
                stop_flag.clone(),
                paused_flag,
                None,
            )?;
            go_senders.push(g_tx);
            ready_receivers.push(r_rx);
            Some(h)
        } else {
            None
        };

        // Wait up to 3s for all audio devices to warm up before recording starts
        for rx in ready_receivers {
            match rx.recv_timeout(Duration::from_secs(3)) {
                Ok(Ok(())) => {}
                Ok(Err(e)) => {
                    stop_flag.store(true, Ordering::SeqCst);
                    return Err(e);
                }
                Err(_) => {
                    stop_flag.store(true, Ordering::SeqCst);
                    return Err("音频设备初始化超时".to_string());
                }
            }
        }

        Ok(Self {
            stop_flag,
            go_senders,
            mic_join,
            sys_join,
        })
    }

    /// Release all warmed audio streams simultaneously at the exact synchronized t0.
    pub fn trigger_start(self, t0: Instant) -> AudioCaptureHandle {
        for tx in self.go_senders {
            let _ = tx.send(t0);
        }
        AudioCaptureHandle {
            stop_flag: self.stop_flag,
            mic_join: self.mic_join,
            sys_join: self.sys_join,
        }
    }
}

pub struct AudioCaptureHandle {
    stop_flag: Arc<AtomicBool>,
    mic_join: Option<JoinHandle<Result<PathBuf, String>>>,
    sys_join: Option<JoinHandle<Result<PathBuf, String>>>,
}

impl AudioCaptureHandle {
    pub fn stop(mut self) -> (Option<String>, Option<String>) {
        self.stop_flag.store(true, Ordering::SeqCst);

        let mic_res = self.mic_join.take().and_then(|h| match h.join() {
            Ok(Ok(path)) => Some(path.to_string_lossy().into_owned()),
            _ => None,
        });
        let sys_res = self.sys_join.take().and_then(|h| match h.join() {
            Ok(Ok(path)) => Some(path.to_string_lossy().into_owned()),
            _ => None,
        });

        (mic_res, sys_res)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_silence_padding_prevents_loopback_drift() {
        let gap = compute_silence_frames_needed(12_000, Duration::from_millis(1000), 48_000, 7680);
        assert_eq!(gap, 36_000);

        // Within 160ms loopback tolerance (7680 frames): never injects cracking zeros
        let no_gap =
            compute_silence_frames_needed(44_000, Duration::from_millis(1000), 48_000, 7680);
        assert_eq!(no_gap, 0);
    }

    #[test]
    fn test_downsample_48k_stereo_to_16k_mono() {
        // Constant DC signal should preserve exact DC amplitude through normalized 7-tap FIR
        let input = vec![0.5f32; 18]; // 9 stereo frames -> 3 output mono samples
        let out = downsample_48k_stereo_to_16k_mono(&input);
        assert_eq!(out.len(), 3);
        for v in out {
            assert!((v - 0.5).abs() < 1e-4);
        }
    }

    #[test]
    fn test_fade_in_is_monotonic_across_small_wasapi_packets() {
        // Simulates 4 small 288-frame WASAPI packets (6ms each) across a 960-frame (20ms) fade-in.
        // Previously, small packets caused repeated 0->0.6 resets producing sawtooth buzz!
        let fade_total = 960;
        let mut remaining = fade_total;
        let mut prev = -1.0f32;
        for _pkt in 0..4 {
            for _frame in 0..288 {
                let y = next_fade_in_gain(&mut remaining, fade_total);
                assert!(y >= prev, "fade-in dropped backward: {y} < {prev}");
                prev = y;
            }
        }
        assert_eq!(remaining, 0);
        assert!((prev - 1.0).abs() < 1e-6);
    }
}
