use serde::{Deserialize, Serialize};
use std::io::{Cursor, Read};
use std::path::PathBuf;
use std::time::{Duration, Instant};
use zip::ZipArchive;

/// Extract plain text from `<a:t>...</a:t>` elements inside a PowerPoint notesSlide XML.
pub fn extract_text_from_notes_xml(xml: &str) -> String {
    let mut paragraphs: Vec<String> = Vec::new();

    for p_chunk in xml.split("<a:p>").skip(1) {
        let p_body = p_chunk.split("</a:p>").next().unwrap_or(p_chunk);
        let mut line = String::new();
        let mut rest = p_body;
        while let Some(pos) = rest.find("<a:t") {
            let after_open = &rest[pos + 4..];
            let Some(gt) = after_open.find('>') else {
                break;
            };
            let content_start = &after_open[gt + 1..];
            let Some(end) = content_start.find("</a:t>") else {
                break;
            };
            let raw = &content_start[..end];
            line.push_str(&unescape_xml(raw));
            rest = &content_start[end + 6..];
        }
        let trimmed = line.trim();
        // Skip bare slide number placeholders (pure digits)
        if !trimmed.is_empty() && !trimmed.chars().all(|c| c.is_ascii_digit()) {
            paragraphs.push(trimmed.to_string());
        }
    }

    paragraphs.join("\n")
}

fn unescape_xml(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

fn parse_slide_number(name: &str) -> Option<usize> {
    let base = name.strip_prefix("ppt/notesSlides/notesSlide")?;
    let num_str = base.strip_suffix(".xml")?;
    num_str.parse::<usize>().ok()
}

/// Extract ordered speaker notes from a `.pptx` binary buffer.
pub fn extract_pptx_notes_from_bytes(bytes: &[u8]) -> Result<String, String> {
    let reader = Cursor::new(bytes);
    let mut archive =
        ZipArchive::new(reader).map_err(|e| format!("无法打开 PPTX 压缩包: {e}"))?;

    let mut slides: Vec<(usize, String)> = Vec::new();
    for i in 0..archive.len() {
        let mut file = archive
            .by_index(i)
            .map_err(|e| format!("读取 PPTX 条目失败: {e}"))?;
        let name = file.name().to_string();
        if let Some(num) = parse_slide_number(&name) {
            let mut xml = String::new();
            let _ = file.read_to_string(&mut xml);
            let text = extract_text_from_notes_xml(&xml);
            if !text.trim().is_empty() {
                slides.push((num, text));
            }
        }
    }

    slides.sort_by_key(|(num, _)| *num);
    if slides.is_empty() {
        return Err("该 PPTX 中未检测到演讲者备注（notesSlides）".to_string());
    }

    let formatted = slides
        .into_iter()
        .map(|(num, text)| format!("--- 第 {num} 页 ---\n{text}"))
        .collect::<Vec<_>>()
        .join("\n\n");

    Ok(formatted)
}

#[tauri::command]
pub fn import_script_bytes(filename: String, data: Vec<u8>) -> Result<String, String> {
    let lower = filename.to_ascii_lowercase();
    if lower.ends_with(".pptx") {
        extract_pptx_notes_from_bytes(&data)
    } else {
        String::from_utf8(data).map_err(|e| format!("文本文件不是有效的 UTF-8 编码: {e}"))
    }
}

#[derive(Debug, Deserialize)]
pub struct AiBreathCutRequest {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub text: String,
}

#[derive(Debug, Deserialize)]
pub struct AiConnectionTestRequest {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
}

#[derive(Debug, Serialize)]
pub struct AiConnectionTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub model_used: String,
    pub message: String,
}

/// Normalize any OpenAI-compatible Base URL (`https://api.deepseek.com`, `.../v1`, or full `.../chat/completions`).
pub fn resolve_chat_completions_url(base_url: &str) -> Result<String, String> {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("请先填写 API Base URL".to_string());
    }
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err("Base URL 必须以 https:// 或 http:// 开头".to_string());
    }
    if trimmed.ends_with("/chat/completions") {
        Ok(trimmed.to_string())
    } else {
        Ok(format!("{trimmed}/chat/completions"))
    }
}

/// Normalize any OpenAI-compatible Base URL to `/models`.
pub fn resolve_models_url(base_url: &str) -> Result<String, String> {
    let chat_url = resolve_chat_completions_url(base_url)?;
    Ok(chat_url
        .strip_suffix("/chat/completions")
        .unwrap_or(&chat_url)
        .to_string()
        + "/models")
}

#[tauri::command]
pub async fn fetch_ai_models(req: AiConnectionTestRequest) -> Result<Vec<String>, String> {
    let endpoint = resolve_models_url(&req.base_url)?;
    let api_key = req.api_key.trim().to_string();

    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<String>, String> {
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(12))
            .build()
            .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))?;

        let mut builder = client.get(&endpoint);
        if !api_key.is_empty() {
            builder = builder.bearer_auth(&api_key);
        }

        let resp = builder
            .send()
            .map_err(|e| format!("拉取模型列表失败: {e}"))?;
        let status = resp.status();
        let body = resp.text().unwrap_or_default();
        if !status.is_success() {
            return Err(format_ai_http_error(status, &body));
        }

        let json: serde_json::Value =
            serde_json::from_str(&body).map_err(|e| format!("解析模型列表 JSON 失败: {e}"))?;
        let mut ids: Vec<String> = json["data"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| item["id"].as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();

        // Filter out non-chat models (embeddings, audio, image, moderation) when endpoint returns large catalogs (e.g. OpenAI)
        if ids.len() > 12 {
            let chat_only: Vec<String> = ids
                .iter()
                .filter(|id| {
                    let l = id.to_ascii_lowercase();
                    !l.contains("embedding")
                        && !l.contains("whisper")
                        && !l.contains("tts")
                        && !l.contains("dall-e")
                        && !l.contains("moderation")
                        && !l.contains("transcribe")
                        && !l.contains("realtime")
                        && !l.contains("audio")
                        && !l.contains("image")
                        && !l.starts_with("babbage")
                        && !l.starts_with("davinci")
                })
                .cloned()
                .collect();
            if !chat_only.is_empty() {
                ids = chat_only;
            }
        }

        ids.sort();
        ids.dedup();
        if ids.len() > 24 {
            ids.truncate(24);
        }
        Ok(ids)
    })
    .await
    .map_err(|e| format!("fetch_ai_models join error: {e}"))?
}

fn format_ai_http_error(status: reqwest::StatusCode, body: &str) -> String {
    let short_body = body.trim().chars().take(180).collect::<String>();
    match status.as_u16() {
        401 => "鉴权失败 (401)：API Key 无效或未填写".to_string(),
        402 => "余额不足 (402)：当前账号额度已用完，请前往服务商后台充值".to_string(),
        404 => format!("接口或模型不存在 (404)：请检查 Base URL 与模型名称 ({short_body})"),
        429 => "请求过于频繁或限流 (429)：请稍后重试".to_string(),
        _ => format!("HTTP {status}: {short_body}"),
    }
}

#[tauri::command]
pub async fn test_ai_connection(
    req: AiConnectionTestRequest,
) -> Result<AiConnectionTestResult, String> {
    let endpoint = resolve_chat_completions_url(&req.base_url)?;
    let model = req.model.trim().to_string();
    if model.is_empty() {
        return Err("请先填写模型名称（如 deepseek-chat）".to_string());
    }
    let api_key = req.api_key.trim().to_string();

    tauri::async_runtime::spawn_blocking(move || -> Result<AiConnectionTestResult, String> {
        let started = Instant::now();
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))?;

        let body = serde_json::json!({
            "model": model,
            "max_tokens": 8,
            "temperature": 0.0,
            "messages": [
                { "role": "user", "content": "OK" }
            ]
        });

        let mut builder = client.post(&endpoint).json(&body);
        if !api_key.is_empty() {
            builder = builder.bearer_auth(&api_key);
        }

        let resp = match builder.send() {
            Ok(r) => r,
            Err(e) => {
                let msg = if e.is_timeout() {
                    "连接超时 (15s)：请检查网络或代理设置".to_string()
                } else {
                    format!("无法连接服务器: {e}")
                };
                return Ok(AiConnectionTestResult {
                    ok: false,
                    latency_ms: started.elapsed().as_millis() as u64,
                    model_used: model,
                    message: msg,
                });
            }
        };

        let latency_ms = started.elapsed().as_millis() as u64;
        let status = resp.status();
        let text_body = resp.text().unwrap_or_default();

        if !status.is_success() {
            return Ok(AiConnectionTestResult {
                ok: false,
                latency_ms,
                model_used: model,
                message: format_ai_http_error(status, &text_body),
            });
        }

        let parsed_model = serde_json::from_str::<serde_json::Value>(&text_body)
            .ok()
            .and_then(|j| j["model"].as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| model.clone());

        Ok(AiConnectionTestResult {
            ok: true,
            latency_ms,
            model_used: parsed_model.clone(),
            message: format!("连接成功 · {latency_ms}ms · {parsed_model}"),
        })
    })
    .await
    .map_err(|e| format!("test_ai_connection join error: {e}"))?
}

#[tauri::command]
pub async fn ai_breath_cuts(req: AiBreathCutRequest) -> Result<String, String> {
    if req.text.trim().is_empty() {
        return Err("口播稿件为空".to_string());
    }
    let endpoint = resolve_chat_completions_url(&req.base_url)?;

    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))?;

        let body = serde_json::json!({
            "model": req.model,
            "temperature": 0.2,
            "messages": [
                {
                    "role": "system",
                    "content": "你是一名专业的口播提词器断句助手。请严格保留用户的原始文字（不要改写、删减或增加内容），仅根据自然说话换气节奏加入换行，每行约 10-16 个中文字（或等价英文短语），段落之间保留一个空行。直接输出断句后的纯文本，不要任何解释。"
                },
                {
                    "role": "user",
                    "content": req.text
                }
            ]
        });

        let mut builder = client.post(&endpoint).json(&body);
        if !req.api_key.trim().is_empty() {
            builder = builder.bearer_auth(req.api_key.trim());
        }

        let resp = builder
            .send()
            .map_err(|e| format!("请求 AI 接口失败: {e}"))?;

        let status = resp.status();
        let text_body = resp
            .text()
            .map_err(|e| format!("读取 AI 响应失败: {e}"))?;

        if !status.is_success() {
            return Err(format_ai_http_error(status, &text_body));
        }

        let json: serde_json::Value =
            serde_json::from_str(&text_body).map_err(|e| format!("解析 JSON 失败: {e}"))?;
        let content = json["choices"][0]["message"]["content"]
            .as_str()
            .ok_or_else(|| "AI 响应中缺少 choices[0].message.content".to_string())?;

        Ok(content.trim().to_string())
    })
    .await
    .map_err(|e| format!("ai_breath_cuts join error: {e}"))?
}

#[tauri::command]
pub fn save_text_file(
    project_dir: String,
    filename: String,
    content: String,
) -> Result<String, String> {
    let dir = PathBuf::from(&project_dir);
    let safe_name: String = filename
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '_' || *c == '-')
        .collect();
    let final_name = if safe_name.is_empty() {
        "subtitles.srt".to_string()
    } else {
        safe_name
    };
    let path = dir.join(final_name);
    std::fs::write(&path, content).map_err(|e| format!("保存文本文件失败: {e}"))?;
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    #[test]
    fn test_extract_text_from_notes_xml() {
        let xml = r#"<p:notes><p:txBody>
            <a:p><a:r><a:t>欢迎来到</a:t></a:r><a:r><a:t> CueCast &amp; 演示</a:t></a:r></a:p>
            <a:p><a:r><a:t>第二行内容</a:t></a:r></a:p>
            <a:p><a:r><a:t>1</a:t></a:r></a:p>
        </p:txBody></p:notes>"#;
        let out = extract_text_from_notes_xml(xml);
        assert_eq!(out, "欢迎来到 CueCast & 演示\n第二行内容");
    }

    #[test]
    fn test_extract_pptx_notes_sorted_by_slide_number() {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zip = zip::ZipWriter::new(&mut cursor);
            let opts = SimpleFileOptions::default();
            zip.start_file("ppt/notesSlides/notesSlide2.xml", opts).unwrap();
            zip.write_all(b"<a:p><a:t>Slide Two Note</a:t></a:p>").unwrap();
            zip.start_file("ppt/notesSlides/notesSlide1.xml", opts).unwrap();
            zip.write_all(b"<a:p><a:t>Slide One Note</a:t></a:p>").unwrap();
            zip.finish().unwrap();
        }
        let res = extract_pptx_notes_from_bytes(cursor.get_ref()).unwrap();
        assert_eq!(res, "--- 第 1 页 ---\nSlide One Note\n\n--- 第 2 页 ---\nSlide Two Note");
    }

    #[test]
    fn test_resolve_chat_completions_url() {
        assert_eq!(
            resolve_chat_completions_url("https://api.deepseek.com").unwrap(),
            "https://api.deepseek.com/chat/completions"
        );
        assert_eq!(
            resolve_chat_completions_url("https://api.deepseek.com/v1/").unwrap(),
            "https://api.deepseek.com/v1/chat/completions"
        );
        assert_eq!(
            resolve_chat_completions_url("https://api.deepseek.com/chat/completions").unwrap(),
            "https://api.deepseek.com/chat/completions"
        );
        assert_eq!(
            resolve_models_url("https://api.deepseek.com").unwrap(),
            "https://api.deepseek.com/models"
        );
        assert_eq!(
            resolve_models_url("https://api.openai.com/v1").unwrap(),
            "https://api.openai.com/v1/models"
        );
        assert!(resolve_chat_completions_url("not-a-url").is_err());
    }
}
