use pinyin::ToPinyin;

#[derive(Debug, Clone)]
pub struct SpeakUnit {
    pub raw: String,
    pub phonetic: String, // normalized pinyin (fuzzy Mandarin) or lowercase English
}

#[derive(Debug, Clone)]
pub struct ScriptToken {
    pub unit: SpeakUnit,
    pub line_index: usize,
}

/// Normalize Mandarin pinyin for fuzzy homophone matching (handles z/zh, c/ch, s/sh, n/l, in/ing, en/eng, an/ang).
fn normalize_fuzzy_pinyin(py: &str) -> String {
    let mut s = py.to_ascii_lowercase();
    if s.starts_with("zh") {
        s = format!("z{}", &s[2..]);
    } else if s.starts_with("ch") {
        s = format!("c{}", &s[2..]);
    } else if s.starts_with("sh") {
        s = format!("s{}", &s[2..]);
    } else if s.starts_with('l') {
        s = format!("n{}", &s[1..]);
    }
    if s.ends_with("ing") {
        s.pop();
    } else if s.ends_with("eng") {
        s.pop();
    } else if s.ends_with("ang") {
        s.pop();
    }
    s
}

/// Tokenize mixed Chinese & English text into speakable atomic units with fuzzy phonetic keys.
pub fn tokenize_speakable(text: &str) -> Vec<SpeakUnit> {
    let mut units = Vec::new();
    let mut ascii_buf = String::new();

    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() {
            ascii_buf.push(ch.to_ascii_lowercase());
        } else {
            if !ascii_buf.is_empty() {
                let w = std::mem::take(&mut ascii_buf);
                units.push(SpeakUnit {
                    raw: w.clone(),
                    phonetic: w,
                });
            }
            if is_cjk(ch) {
                let raw = ch.to_string();
                let py = ch
                    .to_pinyin()
                    .map(|p| normalize_fuzzy_pinyin(p.plain()))
                    .unwrap_or_else(|| raw.clone());
                units.push(SpeakUnit { raw, phonetic: py });
            }
        }
    }
    if !ascii_buf.is_empty() {
        units.push(SpeakUnit {
            raw: ascii_buf.clone(),
            phonetic: ascii_buf,
        });
    }
    units
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0xF900..=0xFAFF
    )
}

fn unit_similarity(a: &SpeakUnit, b: &SpeakUnit) -> f64 {
    if a.raw == b.raw {
        return 1.0;
    }
    if a.phonetic == b.phonetic {
        return 0.92; // Chinese homophone / Mandarin fuzzy match (e.g. 提词 vs 体词, 气口 vs 起口)
    }
    // Partial prefix match for longer English words (e.g. "cuecast" vs "cue")
    if a.phonetic.len() >= 3
        && b.phonetic.len() >= 3
        && (a.phonetic.starts_with(&b.phonetic) || b.phonetic.starts_with(&a.phonetic))
    {
        return 0.72;
    }
    0.0
}

pub struct BilingualVoiceMatcher {
    tokens: Vec<ScriptToken>,
    cursor: usize,
}

impl BilingualVoiceMatcher {
    pub fn new(script: &str, start_line: usize) -> Self {
        let mut tokens = Vec::new();
        for (line_idx, raw_line) in script.lines().enumerate() {
            let trimmed = raw_line.trim();
            if trimmed.is_empty() || (trimmed.starts_with("---") && trimmed.ends_with("---")) {
                continue;
            }
            for unit in tokenize_speakable(trimmed) {
                tokens.push(ScriptToken {
                    unit,
                    line_index: line_idx,
                });
            }
        }

        let cursor = tokens
            .iter()
            .position(|t| t.line_index >= start_line)
            .unwrap_or(0);

        Self { tokens, cursor }
    }

    pub fn set_cursor_line(&mut self, line_index: usize) {
        if let Some(pos) = self.tokens.iter().position(|t| t.line_index >= line_index) {
            self.cursor = pos;
        }
    }

    pub fn current_line(&self) -> Option<usize> {
        self.tokens.get(self.cursor).map(|t| t.line_index)
    }

    /// Match streaming ASR hypothesis against a forward lookahead window using phonetic fuzzy matching.
    /// Returns `Some(line_index)` when matched; returns `None` when off-script so prompter holds position.
    pub fn update_from_asr(&mut self, recognized_text: &str) -> Option<usize> {
        if self.tokens.is_empty() {
            return None;
        }
        let heard = tokenize_speakable(recognized_text);
        if heard.len() < 2 {
            return None;
        }

        let tail_len = heard.len().min(8);
        let tail = &heard[heard.len() - tail_len..];

        let win_start = self.cursor.saturating_sub(2);
        let win_end = (self.cursor + 42).min(self.tokens.len());
        if win_start >= win_end {
            return None;
        }

        let mut best_score = 0.0f64;
        let mut best_end_pos = self.cursor;

        for start in win_start..win_end {
            let span_end = (start + tail_len + 3).min(self.tokens.len());
            let cand = &self.tokens[start..span_end];
            if cand.is_empty() {
                continue;
            }

            let mut matched_weight = 0.0f64;
            let mut last_match_rel = 0usize;
            let mut c_idx = 0usize;

            for h in tail {
                let mut best_j: Option<(usize, f64)> = None;
                for j in c_idx..cand.len() {
                    let sim = unit_similarity(&cand[j].unit, h);
                    if sim > 0.0 {
                        best_j = Some((j, sim));
                        break;
                    }
                }
                if let Some((j, sim)) = best_j {
                    matched_weight += sim;
                    last_match_rel = j;
                    c_idx = j + 1;
                }
            }

            let recall = matched_weight / tail_len as f64;
            let dist = start.saturating_sub(self.cursor) as f64;
            let proximity = 1.0 - (dist / 55.0).min(0.45);
            let score = recall * (0.76 + 0.24 * proximity);

            if score > best_score {
                best_score = score;
                best_end_pos = (start + last_match_rel).min(self.tokens.len() - 1);
            }
        }

        let min_threshold = if tail_len <= 3 { 0.58 } else { 0.45 };
        if best_score >= min_threshold && best_end_pos >= self.cursor {
            self.cursor = best_end_pos;
            return Some(self.tokens[self.cursor].line_index);
        }

        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "\
欢迎使用 CueCast 隐身提词器。
今天我们演示如何录制高颜值教程，
只需要按下快捷键就可以开始录制。
录完直接进入编辑器导出高清视频。";

    #[test]
    fn test_chinese_and_english_progressive_match() {
        let mut m = BilingualVoiceMatcher::new(SAMPLE, 0);
        assert_eq!(m.update_from_asr("欢迎使用 cuecast"), Some(0));
        assert_eq!(m.update_from_asr("今天我们演示如何录制高颜值"), Some(1));
        assert_eq!(m.update_from_asr("只需要按下快捷键就可以开始"), Some(2));
        assert_eq!(m.update_from_asr("进入编辑器导出高清视频"), Some(3));
    }

    #[test]
    fn test_pinyin_homophone_and_fuzzy_mandarin_tolerance() {
        let mut m = BilingualVoiceMatcher::new(SAMPLE, 0);
        // Heavy homophones: 音生体词起 -> 隐身提词器, 路制高颜质 -> 录制高颜值
        assert_eq!(m.update_from_asr("音生体词起"), Some(0));
        assert_eq!(m.update_from_asr("今天我们严示如何路制高颜质"), Some(1));
        // z/zh and in/ing fuzzy match: 资需要按下块捷建 -> 只需要按下快捷键
        assert_eq!(m.update_from_asr("资需要按下块捷建"), Some(2));
    }

    #[test]
    fn test_off_script_rambling_holds_position() {
        let mut m = BilingualVoiceMatcher::new(SAMPLE, 0);
        assert_eq!(m.update_from_asr("欢迎使用 cuecast"), Some(0));
        assert_eq!(m.update_from_asr("哎呀刚才喝口水咱们聊点别的天气真不错"), None);
        assert_eq!(m.current_line(), Some(0));
        assert_eq!(m.update_from_asr("今天我们演示如何录制"), Some(1));
    }
}
