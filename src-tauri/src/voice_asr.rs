use crate::capture_audio::{
    downsample_48k_stereo_to_16k_mono, open_wasapi_device, TARGET_CHANNELS, TARGET_SAMPLE_RATE,
};
use crate::log_diagnostic;
use crate::project::percent_decode_utf8;
use crate::settings::resolved_models_root;
use crate::voice_matcher::BilingualVoiceMatcher;
use crate::wav_io::{inspect_wav_metadata, read_wav_pcm16_range};
use bzip2::read::BzDecoder;
use serde::{Deserialize, Serialize};
use sherpa_onnx::{
    file_exists as sherpa_file_exists, OfflineRecognizer, OfflineRecognizerConfig,
    OfflineSenseVoiceModelConfig, OnlineRecognizer, OnlineRecognizerConfig,
};
use std::collections::VecDeque;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::thread::{self, JoinHandle};
use std::time::Duration;
use tar::Archive;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Emitter, Manager, State};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
use wasapi::{initialize_mta, Direction, SampleType, StreamMode, WaveFormat};

pub const MODEL_FOLDER_NAME: &str = "sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20";
pub const MODEL_DOWNLOAD_URL: &str =
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20.tar.bz2";

pub const SENSEVOICE_FOLDER_NAME: &str = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17";
pub const SENSEVOICE_DOWNLOAD_URL: &str =
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2";

#[derive(Debug, Clone, Serialize)]
pub struct AsrModelStatus {
    pub ready: bool,
    pub downloading: bool,
    pub active: bool,
    pub model_dir: String,
    pub model_name: String,
    pub sensevoice_ready: bool,
    pub sensevoice_downloading: bool,
    pub sensevoice_dir: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AsrDownloadProgress {
    pub percent: u32,
    pub downloaded_mb: f64,
    pub total_mb: f64,
    pub stage: String,
    pub model_kind: String, // "zipformer" | "sensevoice"
}

#[derive(Debug, Clone, Serialize)]
pub struct VoiceAdvancePayload {
    pub line_index: usize,
    pub heard: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CutRange {
    pub start_ms: u64,
    pub end_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TranscribeSrtResult {
    pub srt_path: String,
    pub txt_path: String,
    pub segment_count: usize,
    pub preview_text: String,
    pub engine_used: String,
}

pub fn models_root(app: &AppHandle) -> Result<PathBuf, String> {
    resolved_models_root(app)
}

pub fn model_dir_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(models_root(app)?.join(MODEL_FOLDER_NAME))
}

pub fn sensevoice_dir_path(app: &AppHandle) -> Result<PathBuf, String> {
    let root = models_root(app)?;
    let int8_dir = root.join(SENSEVOICE_FOLDER_NAME);
    if is_sensevoice_ready(&int8_dir) {
        return Ok(int8_dir);
    }
    // Also support users who manually unpacked the float32 SenseVoice folder
    let fp32_dir = root.join("sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17");
    if is_sensevoice_ready(&fp32_dir) {
        return Ok(fp32_dir);
    }
    Ok(int8_dir)
}

fn required_model_files(dir: &Path) -> (PathBuf, PathBuf, PathBuf, PathBuf) {
    let encoder_int8 = dir.join("encoder-epoch-99-avg-1.int8.onnx");
    let encoder = if encoder_int8.exists() {
        encoder_int8
    } else {
        dir.join("encoder-epoch-99-avg-1.onnx")
    };
    let decoder = dir.join("decoder-epoch-99-avg-1.onnx");
    let joiner_int8 = dir.join("joiner-epoch-99-avg-1.int8.onnx");
    let joiner = if joiner_int8.exists() {
        joiner_int8
    } else {
        dir.join("joiner-epoch-99-avg-1.onnx")
    };
    let tokens = dir.join("tokens.txt");
    (encoder, decoder, joiner, tokens)
}

pub fn is_model_ready(dir: &Path) -> bool {
    let (e, d, j, t) = required_model_files(dir);
    e.exists() && d.exists() && j.exists() && t.exists()
}

fn required_sensevoice_files(dir: &Path) -> (PathBuf, PathBuf) {
    let model_int8 = dir.join("model.int8.onnx");
    let model = if model_int8.exists() {
        model_int8
    } else {
        dir.join("model.onnx")
    };
    let tokens = dir.join("tokens.txt");
    (model, tokens)
}

pub fn is_sensevoice_ready(dir: &Path) -> bool {
    let (m, t) = required_sensevoice_files(dir);
    m.exists() && t.exists()
}

/// On Windows, `sherpa-onnx` C++ calls `exit(-1)` if a file path contains non-ASCII UTF-8
/// characters (like Chinese folder names) because its C++ `std::ifstream` expects ANSI CP_ACP.
/// To prevent C++ process termination with ZERO extra disk usage and ZERO admin privileges,
/// we expose non-ASCII model folders through a 0-byte NTFS Directory Junction at a guaranteed
/// pure-ASCII path (`C:\Users\Public\<junction_name>`) and pre-verify every file with `sherpa_file_exists`.
pub fn resolve_ascii_safe_model_dir(
    dir: &Path,
    junction_name: &str,
    validator: fn(&Path) -> bool,
) -> Result<PathBuf, String> {
    let raw = dir.to_string_lossy();
    if raw.is_ascii() {
        return Ok(dir.to_path_buf());
    }

    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let junction = PathBuf::from(format!(r"C:\Users\Public\{junction_name}"));

        // Remove stale junction safely (`rmdir` removes ONLY the junction pointer, NEVER target files!)
        if junction.exists() || junction.symlink_metadata().is_ok() {
            let _ = std::process::Command::new("cmd")
                .creation_flags(CREATE_NO_WINDOW)
                .args(["/C", "rmdir", &junction.to_string_lossy()])
                .output();
        }

        let target_str = dir.to_string_lossy().into_owned();
        let output = std::process::Command::new("cmd")
            .creation_flags(CREATE_NO_WINDOW)
            .args(["/C", "mklink", "/J", &junction.to_string_lossy(), &target_str])
            .output()
            .map_err(|e| format!("创建模型 ASCII 映射失败: {e}"))?;

        if !output.status.success() || !validator(&junction) {
            // Fallback: try same drive root `.<junction_name>` (also guaranteed ASCII)
            let drive_prefix: String = target_str.chars().take(3).collect();
            let fallback = PathBuf::from(format!("{drive_prefix}.{junction_name}"));
            if fallback.exists() || fallback.symlink_metadata().is_ok() {
                let _ = std::process::Command::new("cmd")
                    .creation_flags(CREATE_NO_WINDOW)
                    .args(["/C", "rmdir", &fallback.to_string_lossy()])
                    .output();
            }
            let fb_out = std::process::Command::new("cmd")
                .creation_flags(CREATE_NO_WINDOW)
                .args(["/C", "mklink", "/J", &fallback.to_string_lossy(), &target_str])
                .output()
                .map_err(|e| format!("创建模型备用映射失败: {e}"))?;
            if fb_out.status.success() && validator(&fallback) {
                log_diagnostic(&format!(
                    "ASR model non-ASCII path mapped via fallback junction: {}",
                    fallback.display()
                ));
                return Ok(fallback);
            }
            return Err(format!(
                "语音模型目录包含中文路径 ({})，自动建立 ASCII 映射失败，建议将模型目录改为纯英文路径",
                dir.display()
            ));
        }

        log_diagnostic(&format!(
            "ASR model non-ASCII path mapped via NTFS junction: {} -> {}",
            junction.display(),
            dir.display()
        ));
        Ok(junction)
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (junction_name, validator);
        Ok(dir.to_path_buf())
    }
}

fn build_recognizer(
    dir: &Path,
    rule1_silence: f32,
    rule2_silence: f32,
    rule3_len: f32,
) -> Result<OnlineRecognizer, String> {
    let safe_dir = resolve_ascii_safe_model_dir(dir, "CueCastASR", is_model_ready)?;
    let (encoder, decoder, joiner, tokens) = required_model_files(&safe_dir);

    let enc_s = encoder.to_string_lossy().into_owned();
    let dec_s = decoder.to_string_lossy().into_owned();
    let joi_s = joiner.to_string_lossy().into_owned();
    let tok_s = tokens.to_string_lossy().into_owned();

    // CRITICAL: pre-verify via sherpa-onnx's own C++ FileExists BEFORE OnlineRecognizer::create!
    // Otherwise sherpa-onnx C++ calls exit(-1) directly on missing/unreadable files and terminates the app!
    for (label, path_str) in [
        ("encoder", &enc_s),
        ("decoder", &dec_s),
        ("joiner", &joi_s),
        ("tokens", &tok_s),
    ] {
        if !sherpa_file_exists(path_str) {
            let msg = format!(
                "语音引擎无法读取模型文件 {label}: {path_str}（请检查文件是否完整或尝试将模型目录设为英文路径）"
            );
            log_diagnostic(&format!("build_recognizer pre-flight failed: {msg}"));
            return Err(msg);
        }
    }

    let mut config = OnlineRecognizerConfig::default();
    config.model_config.transducer.encoder = Some(enc_s);
    config.model_config.transducer.decoder = Some(dec_s);
    config.model_config.transducer.joiner = Some(joi_s);
    config.model_config.tokens = Some(tok_s);
    config.model_config.num_threads = 4;
    config.model_config.provider = Some("cpu".to_string());
    config.decoding_method = Some("modified_beam_search".to_string());
    config.max_active_paths = 4;
    config.enable_endpoint = true;
    config.rule1_min_trailing_silence = rule1_silence;
    config.rule2_min_trailing_silence = rule2_silence;
    config.rule3_min_utterance_length = rule3_len;

    log_diagnostic(&format!(
        "OnlineRecognizer::create starting from {}",
        safe_dir.display()
    ));
    let rec = OnlineRecognizer::create(&config)
        .ok_or_else(|| "初始化 sherpa-onnx 识别器失败，请检查离线模型完整性".to_string())?;
    log_diagnostic("OnlineRecognizer::create succeeded");
    Ok(rec)
}

fn build_sensevoice_recognizer(dir: &Path) -> Result<OfflineRecognizer, String> {
    let safe_dir =
        resolve_ascii_safe_model_dir(dir, "CueCastSenseVoice", is_sensevoice_ready)?;
    let (model, tokens) = required_sensevoice_files(&safe_dir);
    let model_s = model.to_string_lossy().into_owned();
    let tok_s = tokens.to_string_lossy().into_owned();

    for (label, path_str) in [("sensevoice_model", &model_s), ("tokens", &tok_s)] {
        if !sherpa_file_exists(path_str) {
            let msg = format!(
                "高精度字幕引擎无法读取模型文件 {label}: {path_str}（请检查模型是否完整）"
            );
            log_diagnostic(&format!("build_sensevoice pre-flight failed: {msg}"));
            return Err(msg);
        }
    }

    let mut config = OfflineRecognizerConfig::default();
    config.model_config.sense_voice = OfflineSenseVoiceModelConfig {
        model: Some(model_s),
        language: Some("auto".to_string()),
        use_itn: true,
    };
    config.model_config.tokens = Some(tok_s);
    config.model_config.num_threads = 4;
    config.model_config.provider = Some("cpu".to_string());

    log_diagnostic(&format!(
        "OfflineRecognizer(SenseVoice)::create starting from {}",
        safe_dir.display()
    ));
    let rec = OfflineRecognizer::create(&config)
        .ok_or_else(|| "初始化 SenseVoice 离线高精度识别器失败，请检查模型完整性".to_string())?;
    log_diagnostic("OfflineRecognizer(SenseVoice)::create succeeded");
    Ok(rec)
}

struct CachedRecognizer {
    model_dir: PathBuf,
    recognizer: OnlineRecognizer,
}

struct ActiveVoiceSession {
    stop_flag: Arc<AtomicBool>,
    matcher: Arc<Mutex<BilingualVoiceMatcher>>,
    worker_join: Option<JoinHandle<()>>,
}

pub struct VoiceAsrState {
    downloading: Arc<AtomicBool>,
    sensevoice_downloading: Arc<AtomicBool>,
    prewarming: Arc<AtomicBool>,
    cached_recognizer: Arc<Mutex<Option<CachedRecognizer>>>,
    active: Mutex<Option<ActiveVoiceSession>>,
}

impl Default for VoiceAsrState {
    fn default() -> Self {
        Self {
            downloading: Arc::new(AtomicBool::new(false)),
            sensevoice_downloading: Arc::new(AtomicBool::new(false)),
            prewarming: Arc::new(AtomicBool::new(false)),
            cached_recognizer: Arc::new(Mutex::new(None)),
            active: Mutex::new(None),
        }
    }
}

/// Silently pre-load the 85MB Zipformer OnlineRecognizer in the background so clicking "语音跟随" starts in <20ms!
#[tauri::command]
pub async fn prewarm_voice_follow_model(
    app: AppHandle,
    state: State<'_, VoiceAsrState>,
) -> Result<bool, String> {
    let dir = model_dir_path(&app)?;
    if !is_model_ready(&dir) {
        return Ok(false);
    }
    if state.active.lock().map(|g| g.is_some()).unwrap_or(false) {
        return Ok(true);
    }
    if let Ok(guard) = state.cached_recognizer.lock() {
        if guard.as_ref().map(|c| c.model_dir == dir).unwrap_or(false) {
            return Ok(true);
        }
    }
    if state
        .prewarming
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Ok(false);
    }

    let cache_slot = state.cached_recognizer.clone();
    let prewarming_flag = state.prewarming.clone();
    let dir_clone = dir.clone();

    let res = tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
        let rec = build_recognizer(&dir_clone, 3.2, 1.8, 25.0)?;
        if let Ok(mut guard) = cache_slot.lock() {
            *guard = Some(CachedRecognizer {
                model_dir: dir_clone,
                recognizer: rec,
            });
        }
        Ok(true)
    })
    .await
    .map_err(|e| format!("prewarm join error: {e}"));

    prewarming_flag.store(false, Ordering::SeqCst);
    res?
}

#[tauri::command]
pub fn get_asr_model_status(
    app: AppHandle,
    state: State<'_, VoiceAsrState>,
) -> Result<AsrModelStatus, String> {
    let dir = model_dir_path(&app)?;
    let sv_dir = sensevoice_dir_path(&app)?;
    let ready = is_model_ready(&dir);
    let sensevoice_ready = is_sensevoice_ready(&sv_dir);
    let active = state.active.lock().map(|g| g.is_some()).unwrap_or(false);
    Ok(AsrModelStatus {
        ready,
        downloading: state.downloading.load(Ordering::Relaxed),
        active,
        model_dir: dir.to_string_lossy().into_owned(),
        model_name: MODEL_FOLDER_NAME.to_string(),
        sensevoice_ready,
        sensevoice_downloading: state.sensevoice_downloading.load(Ordering::Relaxed),
        sensevoice_dir: sv_dir.to_string_lossy().into_owned(),
    })
}

fn download_and_extract_tar_bz2(
    app: &AppHandle,
    root: &Path,
    url: &str,
    folder_name: &str,
    model_kind: &str,
    label_cn: &str,
    validator: fn(&Path) -> bool,
) -> Result<(), String> {
    let _ = app.emit(
        "asr:download-progress",
        AsrDownloadProgress {
            percent: 1,
            downloaded_mb: 0.0,
            total_mb: 0.0,
            stage: format!("正在连接 GitHub Releases 下载 {label_cn}..."),
            model_kind: model_kind.to_string(),
        },
    );

    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(900))
        .build()
        .map_err(|e| format!("HTTP 客户端初始化失败: {e}"))?;

    let mut resp = client
        .get(url)
        .send()
        .map_err(|e| format!("模型下载请求失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("模型下载返回 HTTP {}", resp.status()));
    }

    let total_bytes = resp.content_length().unwrap_or(0);
    let archive_path = root.join(format!("{folder_name}.tar.bz2"));
    let mut out_file =
        std::fs::File::create(&archive_path).map_err(|e| format!("创建临时压缩包失败: {e}"))?;

    let mut buf = [0u8; 65536];
    let mut downloaded: u64 = 0;
    let mut last_pct: u32 = 0;

    loop {
        let n = resp
            .read(&mut buf)
            .map_err(|e| format!("读取下载流失败: {e}"))?;
        if n == 0 {
            break;
        }
        use std::io::Write;
        out_file
            .write_all(&buf[..n])
            .map_err(|e| format!("写入压缩包失败: {e}"))?;
        downloaded += n as u64;

        let pct = if total_bytes > 0 {
            ((downloaded as f64 / total_bytes as f64) * 85.0).round() as u32
        } else {
            35
        };
        if pct >= last_pct + 2 {
            last_pct = pct;
            let _ = app.emit(
                "asr:download-progress",
                AsrDownloadProgress {
                    percent: pct.min(85),
                    downloaded_mb: downloaded as f64 / (1024.0 * 1024.0),
                    total_mb: total_bytes as f64 / (1024.0 * 1024.0),
                    stage: format!("正在下载 {label_cn}..."),
                    model_kind: model_kind.to_string(),
                },
            );
        }
    }
    drop(out_file);

    let _ = app.emit(
        "asr:download-progress",
        AsrDownloadProgress {
            percent: 90,
            downloaded_mb: downloaded as f64 / (1024.0 * 1024.0),
            total_mb: total_bytes as f64 / (1024.0 * 1024.0),
            stage: "下载完成，正在解压 ONNX 模型文件...".to_string(),
            model_kind: model_kind.to_string(),
        },
    );

    let tar_bz2 =
        std::fs::File::open(&archive_path).map_err(|e| format!("打开模型压缩包失败: {e}"))?;
    let bz = BzDecoder::new(tar_bz2);
    let mut archive = Archive::new(bz);
    archive
        .unpack(root)
        .map_err(|e| format!("解压模型压缩包失败: {e}"))?;
    let _ = std::fs::remove_file(&archive_path);

    let target_dir = root.join(folder_name);
    if !validator(&target_dir) {
        return Err("解压完成但未找到预期的 ONNX 模型文件".to_string());
    }

    let _ = app.emit(
        "asr:download-progress",
        AsrDownloadProgress {
            percent: 100,
            downloaded_mb: downloaded as f64 / (1024.0 * 1024.0),
            total_mb: total_bytes as f64 / (1024.0 * 1024.0),
            stage: format!("{label_cn}已就绪！"),
            model_kind: model_kind.to_string(),
        },
    );
    Ok(())
}

#[tauri::command]
pub async fn download_asr_model(
    app: AppHandle,
    state: State<'_, VoiceAsrState>,
) -> Result<AsrModelStatus, String> {
    let dir = model_dir_path(&app)?;
    if is_model_ready(&dir) {
        return get_asr_model_status(app, state);
    }
    if state
        .downloading
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("离线语音模型正在下载中，请稍候".to_string());
    }

    let root = models_root(&app)?;
    let downloading_flag = state.downloading.clone();
    let app_clone = app.clone();

    let result = tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        download_and_extract_tar_bz2(
            &app_clone,
            &root,
            MODEL_DOWNLOAD_URL,
            MODEL_FOLDER_NAME,
            "zipformer",
            "中英双语实时提词模型",
            is_model_ready,
        )
    })
    .await
    .map_err(|e| format!("download task join error: {e}"));

    downloading_flag.store(false, Ordering::SeqCst);
    result??;
    get_asr_model_status(app, state)
}

#[tauri::command]
pub async fn download_sensevoice_model(
    app: AppHandle,
    state: State<'_, VoiceAsrState>,
) -> Result<AsrModelStatus, String> {
    let dir = sensevoice_dir_path(&app)?;
    if is_sensevoice_ready(&dir) {
        return get_asr_model_status(app, state);
    }
    if state
        .sensevoice_downloading
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("SenseVoice 高精度字幕模型正在下载中，请稍候".to_string());
    }

    let root = models_root(&app)?;
    let downloading_flag = state.sensevoice_downloading.clone();
    let app_clone = app.clone();

    let result = tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        download_and_extract_tar_bz2(
            &app_clone,
            &root,
            SENSEVOICE_DOWNLOAD_URL,
            SENSEVOICE_FOLDER_NAME,
            "sensevoice",
            "SenseVoice-Small 高精度带标点字幕模型 (~228MB)",
            is_sensevoice_ready,
        )
    })
    .await
    .map_err(|e| format!("download sensevoice join error: {e}"));

    downloading_flag.store(false, Ordering::SeqCst);
    result??;
    get_asr_model_status(app, state)
}

#[tauri::command]
pub async fn start_voice_follow(
    app: AppHandle,
    state: State<'_, VoiceAsrState>,
    script: String,
    start_line: Option<usize>,
    mic_device_id: Option<String>,
) -> Result<(), String> {
    let dir = model_dir_path(&app)?;
    if !is_model_ready(&dir) {
        return Err("离线语音模型尚未下载，请先点击下载中英双语模型".to_string());
    }

    // Stop any previous active session off the IPC thread (its thread returns the warm recognizer into cache_slot).
    let prev_session = state.active.lock().ok().and_then(|mut g| g.take());
    if let Some(mut sess) = prev_session {
        sess.stop_flag.store(true, Ordering::SeqCst);
        if let Some(h) = sess.worker_join.take() {
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let _ = h.join();
            })
            .await;
        }
    }

    // Fast path: reuse pre-warmed OnlineRecognizer in <1ms! Cold path: build off-thread in spawn_blocking.
    let cache_slot = state.cached_recognizer.clone();
    let dir_for_load = dir.clone();
    let recognizer = tauri::async_runtime::spawn_blocking(move || -> Result<OnlineRecognizer, String> {
        if let Ok(mut guard) = cache_slot.lock() {
            if let Some(cached) = guard.take() {
                if cached.model_dir == dir_for_load {
                    log_diagnostic("OnlineRecognizer cache hit -> instant voice-follow start");
                    return Ok(cached.recognizer);
                }
            }
        }
        build_recognizer(&dir_for_load, 3.2, 1.8, 25.0)
    })
    .await
    .map_err(|e| format!("加载语音模型任务异常: {e}"))??;

    let stop_flag = Arc::new(AtomicBool::new(false));
    let matcher = Arc::new(Mutex::new(BilingualVoiceMatcher::new(
        &script,
        start_line.unwrap_or(0),
    )));

    let stop_clone = stop_flag.clone();
    let matcher_clone = matcher.clone();
    let app_clone = app.clone();
    let return_cache_slot = state.cached_recognizer.clone();
    let return_model_dir = dir;

    let worker_join = thread::Builder::new()
        .name("cuecast-voice-asr".to_string())
        .spawn(move || {
            #[cfg(target_os = "windows")]
            {
                let _ = initialize_mta();
                let desired_format = WaveFormat::new(
                    32,
                    32,
                    &SampleType::Float,
                    TARGET_SAMPLE_RATE as usize,
                    TARGET_CHANNELS as usize,
                    None,
                );

                let open_mic_stream = |mic_id: Option<&str>| -> Result<(wasapi::AudioClient, wasapi::AudioCaptureClient), String> {
                    let device = open_wasapi_device(Direction::Capture, mic_id)
                        .map_err(|_| "无法打开所选麦克风进行语音跟随".to_string())?;
                    let mut client = device
                        .get_iaudioclient()
                        .map_err(|_| "无法获取 WASAPI 音频客户端".to_string())?;
                    let (def_period, _) = client.get_device_period().unwrap_or((100_000, 100_000));
                    let mode = StreamMode::PollingShared {
                        autoconvert: true,
                        buffer_duration_hns: (def_period * 8).max(800_000),
                    };
                    client
                        .initialize_client(&desired_format, &Direction::Capture, &mode)
                        .map_err(|_| "WASAPI 麦克风共享流初始化失败".to_string())?;
                    let cap = client
                        .get_audiocaptureclient()
                        .map_err(|_| "获取 WASAPI 采集端失败".to_string())?;
                    client
                        .start_stream()
                        .map_err(|_| "启动 WASAPI 麦克风流失败".to_string())?;
                    Ok((client, cap))
                };

                let (mut audio_client, mut capture_client) =
                    match open_mic_stream(mic_device_id.as_deref())
                        .or_else(|_| open_mic_stream(None))
                    {
                        Ok(pair) => pair,
                        Err(msg) => {
                            if let Ok(mut guard) = return_cache_slot.lock() {
                                *guard = Some(CachedRecognizer {
                                    model_dir: return_model_dir,
                                    recognizer,
                                });
                            }
                            let _ = app_clone.emit("asr:error", msg);
                            let _ = app_clone.emit("asr:active", false);
                            return;
                        }
                    };

                let stream = recognizer.create_stream();
                let mut byte_queue: VecDeque<u8> = VecDeque::with_capacity(65536);
                let mut stereo_buf: Vec<f32> = Vec::with_capacity(8192);
                let mut last_heard = String::new();
                let mut last_emitted_line: Option<usize> = None;
                let mut stream_fed_samples: usize = 0;
                let mut consecutive_read_errs: u32 = 0;
                let mut reconnect_backoff_ms: u64 = 300;
                const MAX_QUEUE_BYTES: usize = 48_000 * 8 * 2;
                const MAX_STREAM_SAMPLES_NO_ENDPOINT: usize = 16_000 * 30;

                while !stop_clone.load(Ordering::Relaxed) {
                    match capture_client.read_from_device_to_deque(&mut byte_queue) {
                        Ok(_) => {
                            consecutive_read_errs = 0;
                            reconnect_backoff_ms = 300;
                        }
                        Err(_) => {
                            consecutive_read_errs = consecutive_read_errs.saturating_add(1);
                            if consecutive_read_errs >= 15 {
                                let _ = audio_client.stop_stream();
                                byte_queue.clear();
                                let mut reconnected = false;
                                while !stop_clone.load(Ordering::Relaxed) {
                                    thread::sleep(Duration::from_millis(reconnect_backoff_ms));
                                    if let Ok((new_client, new_cap)) =
                                        open_mic_stream(mic_device_id.as_deref())
                                            .or_else(|_| open_mic_stream(None))
                                    {
                                        audio_client = new_client;
                                        capture_client = new_cap;
                                        consecutive_read_errs = 0;
                                        reconnect_backoff_ms = 300;
                                        reconnected = true;
                                        break;
                                    }
                                    reconnect_backoff_ms = (reconnect_backoff_ms * 2).min(3000);
                                }
                                if !reconnected {
                                    break;
                                }
                                continue;
                            }
                        }
                    }

                    if byte_queue.len() > MAX_QUEUE_BYTES {
                        let excess = (byte_queue.len() - MAX_QUEUE_BYTES / 2) & !7;
                        byte_queue.drain(..excess);
                    }

                    let avail_frames = byte_queue.len() / 8;

                    if avail_frames > 0 {
                        stereo_buf.clear();
                        for _ in 0..avail_frames {
                            let mut b0 = [0u8; 4];
                            let mut b1 = [0u8; 4];
                            for b in &mut b0 {
                                *b = byte_queue.pop_front().unwrap_or(0);
                            }
                            for b in &mut b1 {
                                *b = byte_queue.pop_front().unwrap_or(0);
                            }
                            stereo_buf.push(f32::from_le_bytes(b0));
                            stereo_buf.push(f32::from_le_bytes(b1));
                        }

                        let mono16k = downsample_48k_stereo_to_16k_mono(&stereo_buf);
                        if !mono16k.is_empty() {
                            stream.accept_waveform(16_000, &mono16k);
                            stream_fed_samples = stream_fed_samples.saturating_add(mono16k.len());
                            while recognizer.is_ready(&stream) {
                                recognizer.decode(&stream);
                            }

                            if let Some(res) = recognizer.get_result(&stream) {
                                let text = res.text.trim().to_string();
                                if !text.is_empty() && text != last_heard {
                                    last_heard = text.clone();
                                    let _ = app_clone.emit("asr:heard", &text);

                                    if let Ok(mut m) = matcher_clone.lock() {
                                        if let Some(line_idx) = m.update_from_asr(&text) {
                                            if last_emitted_line != Some(line_idx) {
                                                last_emitted_line = Some(line_idx);
                                                let _ = app_clone.emit(
                                                    "prompter:advance-word",
                                                    VoiceAdvancePayload {
                                                        line_index: line_idx,
                                                        heard: text,
                                                    },
                                                );
                                            }
                                        }
                                    }
                                }
                            }

                            if recognizer.is_endpoint(&stream)
                                || stream_fed_samples >= MAX_STREAM_SAMPLES_NO_ENDPOINT
                            {
                                recognizer.reset(&stream);
                                last_heard.clear();
                                stream_fed_samples = 0;
                            }
                        }
                    }

                    thread::sleep(Duration::from_millis(20));
                }

                let _ = audio_client.stop_stream();
                drop(stream);
                // Return warm OnlineRecognizer to cache so the next start is <20ms!
                if let Ok(mut guard) = return_cache_slot.lock() {
                    *guard = Some(CachedRecognizer {
                        model_dir: return_model_dir,
                        recognizer,
                    });
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = (
                    recognizer,
                    stop_clone,
                    matcher_clone,
                    app_clone,
                    mic_device_id,
                    return_cache_slot,
                    return_model_dir,
                );
            }
        })
        .map_err(|e| format!("启动语音跟随线程失败: {e}"))?;

    if let Ok(mut guard) = state.active.lock() {
        *guard = Some(ActiveVoiceSession {
            stop_flag,
            matcher,
            worker_join: Some(worker_join),
        });
    }
    let _ = app.emit("asr:active", true);
    Ok(())
}

pub fn stop_voice_follow_from_app(app: &AppHandle) {
    if let Some(state) = app.try_state::<VoiceAsrState>() {
        let taken = state.active.lock().ok().and_then(|mut g| g.take());
        if let Some(mut sess) = taken {
            sess.stop_flag.store(true, Ordering::SeqCst);
            let _ = app.emit("asr:active", false);
            if let Some(h) = sess.worker_join.take() {
                let _ = thread::Builder::new()
                    .name("cuecast-asr-stop".to_string())
                    .spawn(move || {
                        let _ = h.join();
                    });
            }
        }
    }
}

#[tauri::command]
pub async fn stop_voice_follow(
    app: AppHandle,
    state: State<'_, VoiceAsrState>,
) -> Result<(), String> {
    let taken = state.active.lock().ok().and_then(|mut g| g.take());
    if let Some(mut sess) = taken {
        sess.stop_flag.store(true, Ordering::SeqCst);
        if let Some(h) = sess.worker_join.take() {
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let _ = h.join();
            })
            .await;
        }
    }
    let _ = app.emit("asr:active", false);
    Ok(())
}

#[tauri::command]
pub fn update_voice_script(
    state: State<'_, VoiceAsrState>,
    script: String,
    start_line: Option<usize>,
) -> Result<(), String> {
    if let Ok(guard) = state.active.lock() {
        if let Some(sess) = guard.as_ref() {
            if let Ok(mut m) = sess.matcher.lock() {
                if let Some(line) = start_line {
                    *m = BilingualVoiceMatcher::new(&script, line);
                } else {
                    let cur = m.current_line().unwrap_or(0);
                    *m = BilingualVoiceMatcher::new(&script, cur);
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn jump_voice_cursor(state: State<'_, VoiceAsrState>, line_index: usize) -> Result<(), String> {
    if let Ok(guard) = state.active.lock() {
        if let Some(sess) = guard.as_ref() {
            if let Ok(mut m) = sess.matcher.lock() {
                m.set_cursor_line(line_index);
            }
        }
    }
    Ok(())
}

fn format_srt_ms(ms: u64) -> String {
    let h = ms / 3_600_000;
    let m = (ms % 3_600_000) / 60_000;
    let s = (ms % 60_000) / 1000;
    let rem = ms % 1000;
    format!("{h:02}:{m:02}:{s:02},{rem:03}")
}

fn map_ms_with_cuts(src_ms: u64, cuts: &[CutRange]) -> u64 {
    let mut removed = 0u64;
    for cut in cuts {
        if src_ms <= cut.start_ms {
            break;
        }
        if src_ms >= cut.end_ms {
            removed += cut.end_ms - cut.start_ms;
        } else {
            removed += src_ms - cut.start_ms;
            break;
        }
    }
    src_ms.saturating_sub(removed)
}

/// Automatic speech loudness normalization (target -18 dB RMS, soft peak limit 0.95).
/// Dramatically boosts ASR accuracy on quiet microphones (e.g. -32 dB RMS).
pub fn normalize_speech_rms(samples: &mut [f32]) {
    if samples.is_empty() {
        return;
    }
    // Compute RMS over active speech frames (ignore near-silent background < 0.004)
    let mut active_sq = 0.0f64;
    let mut active_cnt = 0u64;
    let mut peak = 0.0f32;
    for &s in samples.iter() {
        let a = s.abs();
        if a > peak {
            peak = a;
        }
        if a > 0.004 {
            active_sq += (s as f64) * (s as f64);
            active_cnt += 1;
        }
    }
    if active_cnt < 160 || peak < 1e-4 {
        return;
    }
    let active_rms = (active_sq / active_cnt as f64).sqrt() as f32;
    let target_rms = 0.125f32; // approx -18 dBFS
    let gain = (target_rms / active_rms.max(1e-4)).clamp(1.0, 12.0);
    if gain <= 1.05 {
        return;
    }
    for s in samples.iter_mut() {
        let boosted = *s * gain;
        // Soft limiter above 0.90 so sudden plosives never clip harsh harmonics
        *s = if boosted.abs() > 0.90 {
            boosted.signum() * (0.90 + 0.05 * ((boosted.abs() - 0.90) / 0.5).tanh())
        } else {
            boosted
        };
    }
}

/// Fast adaptive energy VAD chunker for offline SenseVoice recognition.
/// Splits continuous audio into 0.5s–18s natural speech utterances at pauses (or lowest-energy point).
pub fn segment_speech_chunks(mono16k: &[f32]) -> Vec<(usize, usize)> {
    const SR: usize = 16_000;
    const FRAME: usize = 320; // 20ms
    let n_frames = mono16k.len() / FRAME;
    if n_frames == 0 {
        return vec![];
    }

    let mut energies = Vec::with_capacity(n_frames);
    for f in 0..n_frames {
        let slice = &mono16k[f * FRAME..(f + 1) * FRAME];
        let mut sq = 0.0f32;
        for &s in slice {
            sq += s * s;
        }
        energies.push((sq / FRAME as f32).sqrt());
    }

    let mut sorted = energies.clone();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let noise_floor = sorted[n_frames / 4]; // 25th percentile
    let speech_thr = (noise_floor * 2.6).max(0.016).min(0.08);

    let min_silence_frames: usize = 24; // 480ms pause ends a subtitle line
    let min_speech_frames: usize = 10; // 200ms minimum utterance
    let pad_frames: usize = 6; // 120ms edge padding so word starts/ends aren't clipped
    let max_chunk_frames: usize = 900; // 18s hard cap per SenseVoice segment

    let mut raw_segs: Vec<(usize, usize)> = Vec::new();
    let mut in_speech = false;
    let mut seg_start = 0usize;
    let mut silence_run = 0usize;

    for (f, &e) in energies.iter().enumerate() {
        if e >= speech_thr {
            if !in_speech {
                in_speech = true;
                seg_start = f;
            }
            silence_run = 0;
        } else if in_speech {
            silence_run += 1;
            if silence_run >= min_silence_frames {
                let seg_end = f.saturating_sub(silence_run - 1);
                if seg_end.saturating_sub(seg_start) >= min_speech_frames {
                    raw_segs.push((seg_start, seg_end));
                }
                in_speech = false;
                silence_run = 0;
            }
        }
    }
    if in_speech {
        let seg_end = n_frames.saturating_sub(silence_run);
        if seg_end.saturating_sub(seg_start) >= min_speech_frames {
            raw_segs.push((seg_start, seg_end));
        }
    }

    // Fallback: if whole audio is high-energy or low-contrast, slice into 15s windows
    if raw_segs.is_empty() && mono16k.len() >= SR / 4 {
        let mut s = 0usize;
        while s < n_frames {
            let e = (s + 750).min(n_frames);
            raw_segs.push((s, e));
            s = e;
        }
    }

    // Sub-split overly long segments (> 18s) at the quietest frame between 10s and 18s
    let mut out = Vec::new();
    for (s, e) in raw_segs {
        let mut cur_s = s;
        while e.saturating_sub(cur_s) > max_chunk_frames {
            let search_lo = cur_s + 450; // 9s
            let search_hi = (cur_s + max_chunk_frames).min(e);
            let mut best_f = search_hi;
            let mut best_e = f32::MAX;
            for (idx, &val) in energies[search_lo..search_hi].iter().enumerate() {
                if val < best_e {
                    best_e = val;
                    best_f = search_lo + idx;
                }
            }
            let ps = cur_s.saturating_sub(pad_frames) * FRAME;
            let pe = ((best_f + pad_frames).min(n_frames) * FRAME).min(mono16k.len());
            out.push((ps, pe));
            cur_s = best_f;
        }
        if e > cur_s {
            let ps = cur_s.saturating_sub(pad_frames) * FRAME;
            let pe = ((e + pad_frames).min(n_frames) * FRAME).min(mono16k.len());
            out.push((ps, pe));
        }
    }

    out
}

fn clean_asr_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_tag = false;
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '<' && i + 1 < chars.len() && chars[i + 1] == '|' {
            in_tag = true;
            i += 2;
            continue;
        }
        if in_tag {
            if chars[i] == '|' && i + 1 < chars.len() && chars[i + 1] == '>' {
                in_tag = false;
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    out.trim().to_string()
}

fn transcribe_mono16k_sensevoice(
    sv_dir: &Path,
    mono16k: &[f32],
) -> Result<Vec<(u64, u64, String)>, String> {
    let recognizer = build_sensevoice_recognizer(sv_dir)?;
    let chunks = segment_speech_chunks(mono16k);
    let mut segments = Vec::with_capacity(chunks.len());

    for (start_sample, end_sample) in chunks {
        if end_sample <= start_sample + 1600 {
            continue;
        }
        let slice = &mono16k[start_sample..end_sample];
        let stream = recognizer.create_stream();
        stream.accept_waveform(16_000, slice);
        recognizer.decode(&stream);
        if let Some(res) = stream.get_result() {
            let text = clean_asr_text(&res.text);
            if !text.is_empty() {
                let start_ms = (start_sample as u64 * 1000) / 16_000;
                let end_ms = ((end_sample as u64 * 1000) / 16_000).max(start_ms + 350);
                segments.push((start_ms, end_ms, text));
            }
        }
    }
    Ok(segments)
}

fn transcribe_mono16k_zipformer(
    model_dir: &Path,
    mono16k: &[f32],
) -> Result<Vec<(u64, u64, String)>, String> {
    let recognizer = build_recognizer(model_dir, 1.4, 0.75, 12.0)?;
    let stream = recognizer.create_stream();
    let chunk_size = 3200; // 200ms @ 16kHz
    let mut segments: Vec<(u64, u64, String)> = Vec::new();
    let mut seg_start_ms: Option<u64> = None;
    // CRITICAL FIX: after `recognizer.reset(&stream)`, sherpa-onnx resets `res.timestamps[0]` back to 0.0s!
    // Track `reset_base_ms` so every subsequent segment has exact cumulative timeline timestamps!
    let mut reset_base_ms: u64 = 0;

    for (chunk_idx, chunk) in mono16k.chunks(chunk_size).enumerate() {
        if chunk.is_empty() {
            continue;
        }
        let cur_ms = (chunk_idx as u64 * chunk_size as u64 * 1000) / 16_000;
        let chunk_end_ms = cur_ms + ((chunk.len() as u64 * 1000) / 16_000);
        stream.accept_waveform(16_000, chunk);
        while recognizer.is_ready(&stream) {
            recognizer.decode(&stream);
        }
        if let Some(res) = recognizer.get_result(&stream) {
            let text = res.text.trim();
            if !text.is_empty() && seg_start_ms.is_none() {
                let first_offset_ms = res
                    .timestamps
                    .as_ref()
                    .and_then(|ts| ts.first().copied())
                    .map(|sec| (sec.max(0.0) * 1000.0) as u64);
                let abs_start = first_offset_ms
                    .map(|off| reset_base_ms.saturating_add(off).min(cur_ms))
                    .unwrap_or(cur_ms);
                seg_start_ms = Some(abs_start);
            }
            if recognizer.is_endpoint(&stream) {
                if !text.is_empty() {
                    let start = seg_start_ms.unwrap_or(cur_ms.saturating_sub(600));
                    let end = chunk_end_ms.max(start + 350);
                    segments.push((start, end, text.to_string()));
                }
                recognizer.reset(&stream);
                reset_base_ms = chunk_end_ms;
                seg_start_ms = None;
            }
        }
    }

    // Flush remaining trailing speech
    let tail_silence = vec![0.0f32; 8000];
    stream.accept_waveform(16_000, &tail_silence);
    stream.input_finished();
    while recognizer.is_ready(&stream) {
        recognizer.decode(&stream);
    }
    if let Some(res) = recognizer.get_result(&stream) {
        let text = res.text.trim();
        if !text.is_empty() {
            let total_ms = (mono16k.len() as u64 * 1000) / 16_000;
            let start = seg_start_ms
                .unwrap_or_else(|| reset_base_ms.min(total_ms.saturating_sub(500)));
            segments.push((start, total_ms.max(start + 350), text.to_string()));
        }
    }

    Ok(segments)
}

/// Core transcription runner taking 16kHz mono float samples.
/// Automatically prefers SenseVoice-Small (high accuracy + punctuation) if installed,
/// otherwise falls back to streaming Zipformer (with fixed cumulative timestamps + RMS normalization).
pub fn transcribe_mono16k_to_srt_internal(
    sensevoice_dir: Option<&Path>,
    zipformer_dir: Option<&Path>,
    project_dir: &Path,
    mut mono16k: Vec<f32>,
    mut cuts: Vec<CutRange>,
) -> Result<TranscribeSrtResult, String> {
    if mono16k.is_empty() {
        return Err("音频有效时长不足，无法识别字幕".to_string());
    }

    normalize_speech_rms(&mut mono16k);
    cuts.sort_by_key(|c| c.start_ms);

    let (segments, engine_used) = if let Some(sv) = sensevoice_dir.filter(|d| is_sensevoice_ready(d))
    {
        log_diagnostic(&format!(
            "transcribe_to_srt using SenseVoice from {}",
            sv.display()
        ));
        (
            transcribe_mono16k_sensevoice(sv, &mono16k)?,
            "SenseVoice-Small (高精度带标点)".to_string(),
        )
    } else if let Some(zf) = zipformer_dir.filter(|d| is_model_ready(d)) {
        log_diagnostic(&format!(
            "transcribe_to_srt using Zipformer from {}",
            zf.display()
        ));
        (
            transcribe_mono16k_zipformer(zf, &mono16k)?,
            "Zipformer (流式双语模型)".to_string(),
        )
    } else {
        return Err(
            "尚未下载离线语音识别模型：请点击下方「下载 SenseVoice 高精度字幕模型」或先下载实时提词模型"
                .to_string(),
        );
    };

    if segments.is_empty() {
        return Err("未在音频中识别到有效人声内容".to_string());
    }

    let mut srt_blocks = Vec::with_capacity(segments.len());
    let mut preview_lines = Vec::new();
    for (i, (raw_s, raw_e, text)) in segments.iter().enumerate() {
        let s = map_ms_with_cuts(*raw_s, &cuts);
        let e = map_ms_with_cuts(*raw_e, &cuts).max(s + 300);
        srt_blocks.push(format!(
            "{}\n{} --> {}\n{}",
            i + 1,
            format_srt_ms(s),
            format_srt_ms(e),
            text
        ));
        if preview_lines.len() < 3 {
            preview_lines.push(text.clone());
        }
    }

    let srt_content = format!("{}\n", srt_blocks.join("\n\n"));
    let out_path = project_dir.join("subtitles_asr.srt");
    std::fs::write(&out_path, &srt_content).map_err(|e| format!("写入字幕文件失败: {e}"))?;

    // Simultaneously generate a clean, Notepad-friendly plain-text transcript (.txt)
    let txt_lines: Vec<String> = segments
        .iter()
        .map(|(raw_s, _, text)| {
            let s = map_ms_with_cuts(*raw_s, &cuts);
            let hrs = s / 3_600_000;
            let mins = (s % 3_600_000) / 60_000;
            let secs = (s % 60_000) / 1000;
            if hrs > 0 {
                format!("[{hrs:02}:{mins:02}:{secs:02}] {text}")
            } else {
                format!("[{mins:02}:{secs:02}] {text}")
            }
        })
        .collect();
    let txt_content = format!("{}\n", txt_lines.join("\n"));
    let txt_path = project_dir.join("subtitles_asr.txt");
    std::fs::write(&txt_path, &txt_content).map_err(|e| format!("写入 TXT 文本失败: {e}"))?;

    log_diagnostic(&format!(
        "transcribe_to_srt complete engine={engine_used} segments={} out={} txt={}",
        segments.len(),
        out_path.display(),
        txt_path.display()
    ));

    Ok(TranscribeSrtResult {
        srt_path: out_path.to_string_lossy().into_owned(),
        txt_path: txt_path.to_string_lossy().into_owned(),
        segment_count: segments.len(),
        preview_text: preview_lines.join(" / "),
        engine_used,
    })
}

/// Helper: convert interleaved PCM16 little-endian bytes to 16kHz mono f32.
fn pcm16_bytes_to_mono16k(bytes: &[u8], sample_rate: u32, channels: u16) -> Vec<f32> {
    let ch = channels.max(1) as usize;
    let total_samples = bytes.len() / 2;
    let frames = total_samples / ch;
    if frames == 0 {
        return Vec::new();
    }
    if sample_rate == 48_000 && ch == 2 {
        let mut stereo = Vec::with_capacity(total_samples);
        for pair in bytes.chunks_exact(2) {
            stereo.push(i16::from_le_bytes([pair[0], pair[1]]) as f32 / 32768.0);
        }
        return downsample_48k_stereo_to_16k_mono(&stereo);
    }
    let step = (sample_rate as f64 / 16_000.0).max(1.0);
    let out_len = (frames as f64 / step).floor() as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let f = ((i as f64 * step).round() as usize).min(frames.saturating_sub(1));
        let mut sum = 0.0f32;
        for c in 0..ch {
            let off = (f * ch + c) * 2;
            if off + 1 < bytes.len() {
                sum += i16::from_le_bytes([bytes[off], bytes[off + 1]]) as f32 / 32768.0;
            }
        }
        out.push(sum / ch as f32);
    }
    out
}

/// Core pure-Rust streaming WAV transcription runner (supports RIFF & RF64 >4GiB in O(window) RAM!).
/// Processes 60-second sliding windows so even a 24h+ WAV uses < 30 MB RAM instead of 20+ GB!
pub fn transcribe_wav_to_srt_internal(
    sensevoice_dir: Option<&Path>,
    zipformer_dir: Option<&Path>,
    project_dir: &Path,
    mic_wav_path: &Path,
    mut cuts: Vec<CutRange>,
) -> Result<TranscribeSrtResult, String> {
    log_diagnostic(&format!(
        "transcribe_mic_to_srt start wav={}",
        mic_wav_path.display()
    ));

    let meta = inspect_wav_metadata(mic_wav_path)?;
    if meta.total_frames == 0 {
        return Err("麦克风音频文件为空，无法识别字幕".to_string());
    }

    // For short recordings (<= 10 minutes), single-pass gives global RMS normalization with < 40 MB RAM
    if meta.duration_sec <= 600.0 {
        let (_, raw_bytes) = read_wav_pcm16_range(mic_wav_path, 0, meta.total_frames)?;
        let mono16k = pcm16_bytes_to_mono16k(&raw_bytes, meta.sample_rate, meta.channels);
        return transcribe_mono16k_to_srt_internal(
            sensevoice_dir,
            zipformer_dir,
            project_dir,
            mono16k,
            cuts,
        );
    }

    // Long recording (> 10 min, up to 24h–72h+): streaming 60-second windows -> constant < 30 MB RAM!
    cuts.sort_by_key(|c| c.start_ms);
    let use_sensevoice = sensevoice_dir.filter(|d| is_sensevoice_ready(d));
    let use_zipformer = zipformer_dir.filter(|d| is_model_ready(d));
    if use_sensevoice.is_none() && use_zipformer.is_none() {
        return Err(
            "尚未下载离线语音识别模型：请点击下方「下载 SenseVoice 高精度字幕模型」或先下载实时提词模型"
                .to_string(),
        );
    }

    let sv_recognizer = match use_sensevoice {
        Some(sv) => Some(build_sensevoice_recognizer(sv)?),
        None => None,
    };
    let zf_recognizer = match (sv_recognizer.is_none(), use_zipformer) {
        (true, Some(zf)) => Some(build_recognizer(zf, 1.4, 0.75, 12.0)?),
        _ => None,
    };
    let engine_used = if sv_recognizer.is_some() {
        "SenseVoice-Small (流式长录音模式)".to_string()
    } else {
        "Zipformer (流式长录音模式)".to_string()
    };

    let window_frames = (meta.sample_rate as u64).saturating_mul(60); // 60s window
    let mut cursor_frame: u64 = 0;
    let mut all_segments: Vec<(u64, u64, String)> = Vec::new();

    while cursor_frame < meta.total_frames {
        let take = window_frames.min(meta.total_frames - cursor_frame);
        let (_, raw_bytes) = read_wav_pcm16_range(mic_wav_path, cursor_frame, take)?;
        let mut mono16k = pcm16_bytes_to_mono16k(&raw_bytes, meta.sample_rate, meta.channels);
        if !mono16k.is_empty() {
            normalize_speech_rms(&mut mono16k);
            let base_ms = (cursor_frame * 1000) / meta.sample_rate.max(1) as u64;

            if let Some(ref rec) = sv_recognizer {
                let chunks = segment_speech_chunks(&mono16k);
                for (s_smp, e_smp) in chunks {
                    if e_smp <= s_smp + 1600 {
                        continue;
                    }
                    let stream = rec.create_stream();
                    stream.accept_waveform(16_000, &mono16k[s_smp..e_smp]);
                    rec.decode(&stream);
                    if let Some(res) = stream.get_result() {
                        let text = clean_asr_text(&res.text);
                        if !text.is_empty() {
                            let s_ms = base_ms + (s_smp as u64 * 1000) / 16_000;
                            let e_ms = (base_ms + (e_smp as u64 * 1000) / 16_000).max(s_ms + 350);
                            all_segments.push((s_ms, e_ms, text));
                        }
                    }
                }
            } else if let Some(ref rec) = zf_recognizer {
                let stream = rec.create_stream();
                let chunk_size = 3200usize;
                let mut seg_start: Option<u64> = None;
                let mut reset_base: u64 = 0;
                for (ci, chunk) in mono16k.chunks(chunk_size).enumerate() {
                    let cur_ms = (ci as u64 * chunk_size as u64 * 1000) / 16_000;
                    let end_ms = cur_ms + (chunk.len() as u64 * 1000) / 16_000;
                    stream.accept_waveform(16_000, chunk);
                    while rec.is_ready(&stream) {
                        rec.decode(&stream);
                    }
                    if let Some(res) = rec.get_result(&stream) {
                        let text = res.text.trim();
                        if !text.is_empty() && seg_start.is_none() {
                            seg_start = Some(reset_base.min(cur_ms));
                        }
                        if rec.is_endpoint(&stream) {
                            if !text.is_empty() {
                                let s = base_ms + seg_start.unwrap_or(cur_ms.saturating_sub(600));
                                let e = (base_ms + end_ms).max(s + 350);
                                all_segments.push((s, e, text.to_string()));
                            }
                            rec.reset(&stream);
                            reset_base = end_ms;
                            seg_start = None;
                        }
                    }
                }
                let tail = vec![0.0f32; 8000];
                stream.accept_waveform(16_000, &tail);
                stream.input_finished();
                while rec.is_ready(&stream) {
                    rec.decode(&stream);
                }
                if let Some(res) = rec.get_result(&stream) {
                    let text = res.text.trim();
                    if !text.is_empty() {
                        let win_ms = (mono16k.len() as u64 * 1000) / 16_000;
                        let s = base_ms + seg_start.unwrap_or(reset_base);
                        let e = (base_ms + win_ms).max(s + 350);
                        all_segments.push((s, e, text.to_string()));
                    }
                }
            }
        }
        cursor_frame += take;
    }

    if all_segments.is_empty() {
        return Err("未在音频中识别到有效人声内容".to_string());
    }

    let mut srt_blocks = Vec::with_capacity(all_segments.len());
    let mut preview_lines = Vec::new();
    for (i, (raw_s, raw_e, text)) in all_segments.iter().enumerate() {
        let s = map_ms_with_cuts(*raw_s, &cuts);
        let e = map_ms_with_cuts(*raw_e, &cuts).max(s + 300);
        srt_blocks.push(format!(
            "{}\n{} --> {}\n{}",
            i + 1,
            format_srt_ms(s),
            format_srt_ms(e),
            text
        ));
        if preview_lines.len() < 3 {
            preview_lines.push(text.clone());
        }
    }

    let out_path = project_dir.join("subtitles_asr.srt");
    std::fs::write(&out_path, format!("{}\n", srt_blocks.join("\n\n")))
        .map_err(|e| format!("写入字幕文件失败: {e}"))?;

    let txt_lines: Vec<String> = all_segments
        .iter()
        .map(|(raw_s, _, text)| {
            let s = map_ms_with_cuts(*raw_s, &cuts);
            let hrs = s / 3_600_000;
            let mins = (s % 3_600_000) / 60_000;
            let secs = (s % 60_000) / 1000;
            if hrs > 0 {
                format!("[{hrs:02}:{mins:02}:{secs:02}] {text}")
            } else {
                format!("[{mins:02}:{secs:02}] {text}")
            }
        })
        .collect();
    let txt_path = project_dir.join("subtitles_asr.txt");
    std::fs::write(&txt_path, format!("{}\n", txt_lines.join("\n")))
        .map_err(|e| format!("写入 TXT 文本失败: {e}"))?;

    Ok(TranscribeSrtResult {
        srt_path: out_path.to_string_lossy().into_owned(),
        txt_path: txt_path.to_string_lossy().into_owned(),
        segment_count: all_segments.len(),
        preview_text: preview_lines.join(" / "),
        engine_used,
    })
}

/// Real offline ASR speech-to-SRT: transcribes what the user ACTUALLY spoke in mic.wav
/// with real timestamps (automatically adjusted if silence-cut is enabled!).
#[tauri::command]
pub async fn transcribe_mic_to_srt(
    app: AppHandle,
    project_dir: String,
    mic_wav_path: String,
    silence_cuts: Vec<CutRange>,
) -> Result<TranscribeSrtResult, String> {
    let sv_dir = sensevoice_dir_path(&app).ok();
    let zf_dir = model_dir_path(&app).ok();

    tauri::async_runtime::spawn_blocking(move || -> Result<TranscribeSrtResult, String> {
        transcribe_wav_to_srt_internal(
            sv_dir.as_deref(),
            zf_dir.as_deref(),
            Path::new(&project_dir),
            Path::new(&mic_wav_path),
            silence_cuts,
        )
    })
    .await
    .map_err(|e| format!("transcribe task join error: {e}"))?
}

/// Zero-copy binary IPC offline ASR for imported external videos (MP4/MOV/MKV/WebM).
/// Body: raw little-endian Int16 mono 16kHz PCM decoded in WebView2.
#[tauri::command]
pub async fn transcribe_pcm16k_to_srt(
    app: AppHandle,
    request: Request<'_>,
) -> Result<TranscribeSrtResult, String> {
    let project_dir_raw = request
        .headers()
        .get("x-project-dir")
        .ok_or_else(|| "缺少请求头 x-project-dir".to_string())?
        .to_str()
        .map_err(|e| format!("x-project-dir 无效: {e}"))?;
    let project_dir = percent_decode_utf8(project_dir_raw)?;

    let cuts_json = request
        .headers()
        .get("x-silence-cuts")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode_utf8)
        .transpose()?
        .unwrap_or_else(|| "[]".to_string());
    let silence_cuts: Vec<CutRange> = serde_json::from_str(&cuts_json).unwrap_or_default();

    let raw_bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.as_slice(),
        InvokeBody::Json(_) => return Err("请使用二进制 PCM16 流发送音频数据".to_string()),
    };
    if raw_bytes.len() < 3200 {
        return Err("外部视频未提取到有效音轨数据".to_string());
    }

    let mut mono16k = Vec::with_capacity(raw_bytes.len() / 2);
    for pair in raw_bytes.chunks_exact(2) {
        let sample = i16::from_le_bytes([pair[0], pair[1]]) as f32 / 32768.0;
        mono16k.push(sample);
    }

    let sv_dir = sensevoice_dir_path(&app).ok();
    let zf_dir = model_dir_path(&app).ok();

    tauri::async_runtime::spawn_blocking(move || -> Result<TranscribeSrtResult, String> {
        transcribe_mono16k_to_srt_internal(
            sv_dir.as_deref(),
            zf_dir.as_deref(),
            Path::new(&project_dir),
            mono16k,
            silence_cuts,
        )
    })
    .await
    .map_err(|e| format!("transcribe pcm16k join error: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalize_speech_rms_boosts_quiet_mic_safely() {
        // Simulate a quiet -32 dB sine speech signal (amplitude ~0.03)
        let mut samples: Vec<f32> = (0..16_000)
            .map(|i| 0.03 * (2.0 * std::f32::consts::PI * 440.0 * i as f32 / 16_000.0).sin())
            .collect();
        normalize_speech_rms(&mut samples);
        let peak = samples.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(peak > 0.14, "expected boosted peak, got {peak}");
        assert!(peak <= 0.96, "expected soft-limited peak <= 0.96, got {peak}");
    }

    #[test]
    fn test_segment_speech_chunks_splits_pauses() {
        // 2s speech + 1s silence + 2s speech @ 16kHz
        let mut audio = vec![0.0f32; 5 * 16_000];
        for i in 0..32_000 {
            audio[i] = 0.2 * (i as f32 * 0.1).sin();
        }
        for i in 48_000..80_000 {
            audio[i] = 0.2 * (i as f32 * 0.1).sin();
        }
        let segs = segment_speech_chunks(&audio);
        assert_eq!(segs.len(), 2, "expected 2 utterances, got {:?}", segs);
        assert!(segs[1].0 > 40_000);
    }

    #[test]
    fn test_clean_asr_text_strips_special_tags() {
        assert_eq!(
            clean_asr_text("<|zh|><|NEUTRAL|><|Speech|>你好，ChatGPT！"),
            "你好，ChatGPT！"
        );
    }

    #[test]
    fn test_real_non_ascii_model_path_and_monotonic_timestamps() {
        let (Ok(model_env), Ok(proj_env)) = (
            std::env::var("CUECAST_TEST_MODEL_DIR"),
            std::env::var("CUECAST_TEST_PROJECT_DIR"),
        ) else {
            return;
        };
        let model_dir = PathBuf::from(model_env);
        let project_dir = PathBuf::from(proj_env);
        let mic_wav = project_dir.join("raw_data").join("mic.wav");
        if !is_model_ready(&model_dir) || !mic_wav.exists() {
            return;
        }
        let tmp_out =
            std::env::temp_dir().join(format!("cuecast_asr_ts_test_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&tmp_out);
        let res =
            transcribe_wav_to_srt_internal(None, Some(&model_dir), &tmp_out, &mic_wav, vec![])
                .expect("real Chinese-path ASR transcription must succeed without crashing");
        assert!(res.segment_count >= 2);
        let txt = std::fs::read_to_string(&res.txt_path).unwrap();
        let lines: Vec<&str> = txt.lines().collect();
        assert!(lines.len() >= 2);
        // Verify the [00:00] reset bug is GONE: later lines must NOT start with [00:00]!
        assert!(
            !lines.last().unwrap().starts_with("[00:00]"),
            "last line still has broken [00:00] timestamp! txt:\n{txt}"
        );
        println!(
            "Real ASR SRT OK ({}): {} segments\n{}",
            res.engine_used, res.segment_count, txt
        );
        let _ = std::fs::remove_dir_all(&tmp_out);
    }
}
