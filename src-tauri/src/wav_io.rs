use serde::Serialize;
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::Path;

/// Standard RIFF 32-bit chunk size limit (~4 GiB minus header margin).
pub const RIFF_MAX_BYTES: u64 = 0xFFFF_F000;

/// Layout of our dual-mode RIFF / RF64 WAV header (fixed 80 bytes):
/// - [0..12]:  "RIFF" (or "RF64") + u32 riff_size (or 0xFFFFFFFF) + "WAVE"
/// - [12..48]: "JUNK" (36-byte chunk: 8-byte header + 28-byte payload)
///             -> upgraded in-place to "ds64" (8-byte header + 28-byte RF64 sizes) if file >= 4 GiB!
/// - [48..72]: "fmt " (24-byte chunk: 8-byte header + 16-byte PCM fmt)
/// - [72..80]: "data" + u32 data_size (or 0xFFFFFFFF in RF64 mode)
/// - [80..]:   raw interleaved 16-bit little-endian PCM samples
const HEADER_SIZE: u64 = 80;
const DS64_PAYLOAD_SIZE: u32 = 28;

pub struct Rf64WavWriter {
    writer: BufWriter<File>,
    channels: u16,
    sample_rate: u32,
    data_bytes: u64,
    rf64_threshold: u64,
    finalized: bool,
}

impl Rf64WavWriter {
    pub fn create(path: &Path, channels: u16, sample_rate: u32) -> Result<Self, String> {
        Self::create_with_threshold(path, channels, sample_rate, RIFF_MAX_BYTES)
    }

    pub fn create_with_threshold(
        path: &Path,
        channels: u16,
        sample_rate: u32,
        rf64_threshold: u64,
    ) -> Result<Self, String> {
        let file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(path)
            .map_err(|e| format!("create wav file failed: {e}"))?;
        let mut writer = BufWriter::with_capacity(64 * 1024, file);
        let placeholder = build_wav_header(channels, sample_rate, 0, rf64_threshold);
        writer
            .write_all(&placeholder)
            .map_err(|e| format!("write initial wav header failed: {e}"))?;
        Ok(Self {
            writer,
            channels,
            sample_rate,
            data_bytes: 0,
            rf64_threshold,
            finalized: false,
        })
    }

    #[inline]
    pub fn write_sample_i16(&mut self, sample: i16) -> Result<(), String> {
        self.writer
            .write_all(&sample.to_le_bytes())
            .map_err(|e| format!("wav write sample failed: {e}"))?;
        self.data_bytes += 2;
        Ok(())
    }

    /// Flush buffered PCM and rewrite header in-place so even sudden power loss leaves a playable WAV!
    pub fn flush_header(&mut self) -> Result<(), String> {
        self.writer
            .flush()
            .map_err(|e| format!("wav flush failed: {e}"))?;
        let file = self.writer.get_mut();
        let header = build_wav_header(
            self.channels,
            self.sample_rate,
            self.data_bytes,
            self.rf64_threshold,
        );
        file.seek(SeekFrom::Start(0))
            .map_err(|e| format!("wav seek start failed: {e}"))?;
        file.write_all(&header)
            .map_err(|e| format!("wav rewrite header failed: {e}"))?;
        file.seek(SeekFrom::End(0))
            .map_err(|e| format!("wav seek end failed: {e}"))?;
        Ok(())
    }

    pub fn finalize(mut self) -> Result<u64, String> {
        if !self.finalized {
            self.flush_header()?;
            let _ = self.writer.get_mut().sync_data();
            self.finalized = true;
        }
        Ok(self.data_bytes)
    }
}

impl Drop for Rf64WavWriter {
    fn drop(&mut self) {
        if !self.finalized {
            let _ = self.flush_header();
            self.finalized = true;
        }
    }
}

fn build_wav_header(
    channels: u16,
    sample_rate: u32,
    data_bytes: u64,
    rf64_threshold: u64,
) -> [u8; HEADER_SIZE as usize] {
    let mut h = [0u8; HEADER_SIZE as usize];
    let total_file_size = HEADER_SIZE + data_bytes;
    let riff_body_size = total_file_size.saturating_sub(8);
    let is_rf64 = riff_body_size >= rf64_threshold || data_bytes >= rf64_threshold;

    let block_align = channels.saturating_mul(2);
    let byte_rate = sample_rate.saturating_mul(block_align as u32);
    let total_frames = data_bytes / block_align.max(1) as u64;

    if is_rf64 {
        h[0..4].copy_from_slice(b"RF64");
        h[4..8].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
        h[8..12].copy_from_slice(b"WAVE");

        // ds64 chunk (36 bytes total)
        h[12..16].copy_from_slice(b"ds64");
        h[16..20].copy_from_slice(&DS64_PAYLOAD_SIZE.to_le_bytes());
        h[20..28].copy_from_slice(&riff_body_size.to_le_bytes());
        h[28..36].copy_from_slice(&data_bytes.to_le_bytes());
        h[36..44].copy_from_slice(&total_frames.to_le_bytes());
        h[44..48].copy_from_slice(&0u32.to_le_bytes()); // tableLength = 0
    } else {
        h[0..4].copy_from_slice(b"RIFF");
        h[4..8].copy_from_slice(&(riff_body_size as u32).to_le_bytes());
        h[8..12].copy_from_slice(b"WAVE");

        // Standard JUNK placeholder (36 bytes total) — valid in every standard RIFF WAV reader
        h[12..16].copy_from_slice(b"JUNK");
        h[16..20].copy_from_slice(&DS64_PAYLOAD_SIZE.to_le_bytes());
        // [20..48] stay zeroed
    }

    // fmt chunk (24 bytes total)
    h[48..52].copy_from_slice(b"fmt ");
    h[52..56].copy_from_slice(&16u32.to_le_bytes());
    h[56..58].copy_from_slice(&1u16.to_le_bytes()); // PCM
    h[58..60].copy_from_slice(&channels.to_le_bytes());
    h[60..64].copy_from_slice(&sample_rate.to_le_bytes());
    h[64..68].copy_from_slice(&byte_rate.to_le_bytes());
    h[68..70].copy_from_slice(&block_align.to_le_bytes());
    h[70..72].copy_from_slice(&16u16.to_le_bytes()); // bits_per_sample

    // data chunk header (8 bytes)
    h[72..76].copy_from_slice(b"data");
    if is_rf64 {
        h[76..80].copy_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
    } else {
        h[76..80].copy_from_slice(&(data_bytes as u32).to_le_bytes());
    }

    h
}

#[derive(Debug, Clone, Serialize)]
pub struct WavMetadata {
    pub sample_rate: u32,
    pub channels: u16,
    pub bits_per_sample: u16,
    pub is_float: bool,
    pub is_rf64: bool,
    pub data_offset: u64,
    pub data_bytes: u64,
    pub total_frames: u64,
    pub duration_sec: f64,
    pub file_size_bytes: u64,
}

/// Streaming header parser that supports BOTH standard RIFF WAV and 64-bit RF64 WAV (> 4 GiB).
/// Uses O(1) memory and never loads audio data.
pub fn inspect_wav_metadata(path: &Path) -> Result<WavMetadata, String> {
    let mut file = File::open(path).map_err(|e| format!("打开音频文件失败: {e}"))?;
    let file_size = file
        .metadata()
        .map_err(|e| format!("读取音频元数据失败: {e}"))?
        .len();
    if file_size < 44 {
        return Err("音频文件过短，无法解析 WAV 头".to_string());
    }

    let mut head = [0u8; 12];
    file.read_exact(&mut head)
        .map_err(|e| format!("读取 WAV 头失败: {e}"))?;
    let is_rf64 = &head[0..4] == b"RF64";
    let is_riff = &head[0..4] == b"RIFF";
    if (!is_riff && !is_rf64) || &head[8..12] != b"WAVE" {
        return Err("不是有效的 RIFF/RF64 WAVE 文件".to_string());
    }

    let mut channels: u16 = 2;
    let mut sample_rate: u32 = 48_000;
    let mut bits_per_sample: u16 = 16;
    let mut is_float = false;
    let mut ds64_data_size: Option<u64> = None;
    let mut data_offset: Option<u64> = None;
    let mut data_bytes: u64 = 0;

    let mut pos: u64 = 12;
    while pos + 8 <= file_size {
        file.seek(SeekFrom::Start(pos))
            .map_err(|e| format!("seek wav chunk failed: {e}"))?;
        let mut ch_hdr = [0u8; 8];
        if file.read_exact(&mut ch_hdr).is_err() {
            break;
        }
        let id = &ch_hdr[0..4];
        let raw_size = u32::from_le_bytes([ch_hdr[4], ch_hdr[5], ch_hdr[6], ch_hdr[7]]) as u64;
        let body_start = pos + 8;

        if id == b"ds64" && raw_size >= 24 && body_start + 24 <= file_size {
            let mut ds = [0u8; 24];
            file.read_exact(&mut ds)
                .map_err(|e| format!("read ds64 failed: {e}"))?;
            let data_sz = u64::from_le_bytes(ds[8..16].try_into().unwrap());
            ds64_data_size = Some(data_sz);
        } else if id == b"fmt " && raw_size >= 16 && body_start + 16 <= file_size {
            let mut fmt = [0u8; 16];
            file.read_exact(&mut fmt)
                .map_err(|e| format!("read fmt failed: {e}"))?;
            let audio_fmt = u16::from_le_bytes([fmt[0], fmt[1]]);
            is_float = audio_fmt == 3;
            channels = u16::from_le_bytes([fmt[2], fmt[3]]).max(1);
            sample_rate = u32::from_le_bytes([fmt[4], fmt[5], fmt[6], fmt[7]]).max(1);
            bits_per_sample = u16::from_le_bytes([fmt[14], fmt[15]]);
        } else if id == b"data" {
            data_offset = Some(body_start);
            let avail = file_size.saturating_sub(body_start);
            data_bytes = if raw_size == 0xFFFF_FFFF {
                ds64_data_size.unwrap_or(avail).min(avail)
            } else {
                // If unfinalized (raw_size == 0) due to abrupt power loss, fall back to actual bytes on disk!
                if raw_size == 0 {
                    avail
                } else {
                    raw_size.min(avail)
                }
            };
            break;
        }

        let padded = raw_size + (raw_size % 2);
        pos = body_start.saturating_add(padded);
    }

    let data_offset = data_offset.ok_or_else(|| "WAV 文件缺少 data 块".to_string())?;
    let bytes_per_sample = (bits_per_sample / 8).max(1) as u64;
    let block_align = bytes_per_sample * channels as u64;
    let total_frames = data_bytes / block_align.max(1);
    let duration_sec = total_frames as f64 / sample_rate as f64;

    Ok(WavMetadata {
        sample_rate,
        channels,
        bits_per_sample,
        is_float,
        is_rf64,
        data_offset,
        data_bytes,
        total_frames,
        duration_sec,
        file_size_bytes: file_size,
    })
}

/// Read an exact frame range `[start_frame, start_frame + frame_count)` from RIFF or RF64 WAV
/// and return interleaved little-endian i16 bytes (O(window_size) memory!).
pub fn read_wav_pcm16_range(
    path: &Path,
    start_frame: u64,
    frame_count: u64,
) -> Result<(WavMetadata, Vec<u8>), String> {
    let meta = inspect_wav_metadata(path)?;
    if start_frame >= meta.total_frames || frame_count == 0 {
        return Ok((meta, Vec::new()));
    }
    let actual_frames = frame_count.min(meta.total_frames - start_frame);
    let ch = meta.channels as u64;
    let bytes_per_sample = (meta.bits_per_sample / 8).max(1) as u64;
    let block_align = bytes_per_sample * ch;

    let mut file = File::open(path).map_err(|e| format!("打开 WAV 失败: {e}"))?;
    let byte_offset = meta.data_offset + start_frame * block_align;
    file.seek(SeekFrom::Start(byte_offset))
        .map_err(|e| format!("seek WAV 帧偏移失败: {e}"))?;

    let raw_len = (actual_frames * block_align) as usize;
    let mut raw = vec![0u8; raw_len];
    file.read_exact(&mut raw)
        .map_err(|e| format!("读取 WAV 分块失败: {e}"))?;

    if meta.bits_per_sample == 16 && !meta.is_float {
        return Ok((meta, raw));
    }

    if meta.bits_per_sample == 32 && meta.is_float {
        let samples = raw_len / 4;
        let mut out = Vec::with_capacity(samples * 2);
        for chunk in raw.chunks_exact(4) {
            let f = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]).clamp(-1.0, 1.0);
            let s = (f * i16::MAX as f32).round() as i16;
            out.extend_from_slice(&s.to_le_bytes());
        }
        return Ok((meta, out));
    }

    Err(format!(
        "暂不支持此 WAV 采样格式 ({}-bit, float={})",
        meta.bits_per_sample, meta.is_float
    ))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SilenceCutRange {
    pub start_ms: u64,
    pub end_ms: u64,
}

/// Streaming O(1)-RAM silence detector matching frontend `detectSilenceCuts` algorithm (20ms RMS windows).
/// Handles arbitrarily large (24h+ / >4GiB RF64) WAV files in seconds with < 2MB RAM!
pub fn detect_silence_cuts_streaming(
    path: &Path,
    threshold_db: f64,
    min_silence_ms: u64,
    padding_ms: u64,
) -> Result<Vec<SilenceCutRange>, String> {
    let meta = inspect_wav_metadata(path)?;
    if meta.total_frames == 0 {
        return Ok(Vec::new());
    }

    let threshold_lin = 10f64.powf(threshold_db / 20.0);
    let window_ms: u64 = 20;
    let window_frames = ((meta.sample_rate as u64 * window_ms) / 1000).max(1) as usize;
    let ch = meta.channels as usize;
    let bytes_per_sample = (meta.bits_per_sample / 8).max(1) as usize;
    let block_align = bytes_per_sample * ch;

    let mut file = File::open(path).map_err(|e| format!("打开 WAV 失败: {e}"))?;
    file.seek(SeekFrom::Start(meta.data_offset))
        .map_err(|e| format!("seek WAV data failed: {e}"))?;

    // Read 200 windows (~4 seconds) per chunk => ~768 KB buffer regardless of total duration!
    const WINDOWS_PER_CHUNK: usize = 200;
    let chunk_frames = window_frames * WINDOWS_PER_CHUNK;
    let mut buf = vec![0u8; chunk_frames * block_align];

    let mut cuts: Vec<SilenceCutRange> = Vec::new();
    let mut silent_start_win: Option<u64> = None;
    let mut global_win_idx: u64 = 0;
    let mut frames_remaining = meta.total_frames;

    while frames_remaining > 0 {
        let to_read_frames = (frames_remaining as usize).min(chunk_frames);
        let to_read_bytes = to_read_frames * block_align;
        let n = file
            .read(&mut buf[..to_read_bytes])
            .map_err(|e| format!("读取 WAV 流失败: {e}"))?;
        if n < block_align {
            break;
        }
        let read_frames = n / block_align;
        frames_remaining = frames_remaining.saturating_sub(read_frames as u64);

        let full_windows = read_frames / window_frames;
        for w in 0..full_windows {
            let f0 = w * window_frames;
            let f1 = f0 + window_frames;
            let mut sum_sq = 0.0f64;
            for f in f0..f1 {
                let mut mono = 0.0f64;
                for c in 0..ch {
                    let off = (f * ch + c) * bytes_per_sample;
                    let s = if meta.is_float && bytes_per_sample == 4 {
                        f32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
                            as f64
                    } else {
                        i16::from_le_bytes([buf[off], buf[off + 1]]) as f64 / 32768.0
                    };
                    mono += s;
                }
                mono /= ch as f64;
                sum_sq += mono * mono;
            }
            let rms = (sum_sq / window_frames as f64).sqrt();
            let is_silent = rms < threshold_lin;

            if is_silent {
                if silent_start_win.is_none() {
                    silent_start_win = Some(global_win_idx);
                }
            } else if let Some(s_win) = silent_start_win.take() {
                let raw_start = s_win * window_ms;
                let raw_end = global_win_idx * window_ms;
                if raw_end.saturating_sub(raw_start) >= min_silence_ms {
                    let cut_start = raw_start + padding_ms;
                    let cut_end = raw_end.saturating_sub(padding_ms);
                    if cut_end > cut_start + 80 {
                        cuts.push(SilenceCutRange {
                            start_ms: cut_start,
                            end_ms: cut_end,
                        });
                    }
                }
            }
            global_win_idx += 1;
        }
    }

    if let Some(s_win) = silent_start_win {
        let raw_start = s_win * window_ms;
        let raw_end = ((meta.total_frames as f64 / meta.sample_rate as f64) * 1000.0).round() as u64;
        if raw_end.saturating_sub(raw_start) >= min_silence_ms {
            let cut_start = raw_start + padding_ms;
            let cut_end = raw_end;
            if cut_end > cut_start + 120 {
                cuts.push(SilenceCutRange {
                    start_ms: cut_start,
                    end_ms: cut_end,
                });
            }
        }
    }

    Ok(cuts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_rf64_wav_writer_upgrades_beyond_threshold_and_reads_back() {
        let tmp = std::env::temp_dir().join(format!("cuecast_rf64_test_{}.wav", std::process::id()));
        // Trigger RF64 upgrade at just 256 bytes so we can test 64-bit header generation instantaneously!
        {
            let mut w = Rf64WavWriter::create_with_threshold(&tmp, 2, 48_000, 256).unwrap();
            for i in 0..500i16 {
                w.write_sample_i16(i * 10).unwrap();
                w.write_sample_i16(-i * 10).unwrap();
            }
            let written = w.finalize().unwrap();
            assert_eq!(written, 2000);
        }

        let meta = inspect_wav_metadata(&tmp).unwrap();
        assert!(meta.is_rf64, "expected RF64 upgrade beyond threshold");
        assert_eq!(meta.channels, 2);
        assert_eq!(meta.sample_rate, 48_000);
        assert_eq!(meta.total_frames, 500);
        assert_eq!(meta.data_bytes, 2000);

        let (_, bytes) = read_wav_pcm16_range(&tmp, 100, 50).unwrap();
        assert_eq!(bytes.len(), 50 * 4);
        let l0 = i16::from_le_bytes([bytes[0], bytes[1]]);
        let r0 = i16::from_le_bytes([bytes[2], bytes[3]]);
        assert_eq!(l0, 1000);
        assert_eq!(r0, -1000);

        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn test_standard_riff_and_streaming_silence_detection() {
        let tmp = std::env::temp_dir().join(format!("cuecast_sil_test_{}.wav", std::process::id()));
        let sr = 48_000u32;
        {
            let mut w = Rf64WavWriter::create(&tmp, 1, sr).unwrap();
            // 1.0s loud tone + 1.5s silence + 1.0s loud tone = 3.5s
            for f in 0..(sr * 3 + sr / 2) {
                let t = f as f64 / sr as f64;
                let s = if t < 1.0 || t >= 2.5 {
                    ((2.0 * std::f64::consts::PI * 440.0 * t).sin() * 8000.0) as i16
                } else {
                    0i16
                };
                w.write_sample_i16(s).unwrap();
            }
            w.finalize().unwrap();
        }

        let meta = inspect_wav_metadata(&tmp).unwrap();
        assert!(!meta.is_rf64, "small file must remain standard RIFF WAV");
        let cuts = detect_silence_cuts_streaming(&tmp, -36.0, 650, 140).unwrap();
        assert_eq!(cuts.len(), 1);
        assert!(cuts[0].start_ms >= 1100 && cuts[0].start_ms <= 1200);
        assert!(cuts[0].end_ms >= 2300 && cuts[0].end_ms <= 2400);

        let _ = std::fs::remove_file(&tmp);
    }
}
