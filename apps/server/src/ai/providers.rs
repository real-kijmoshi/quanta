//! Provider discovery and transport. Credentials stay on the server and never
//! appear in logs, errors or Debug output.
use crate::config;
use crate::error::{Error, Result};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use futures_util::StreamExt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone)]
pub struct Call {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Clone)]
pub struct ApiTurnResult {
    pub message: Value,
    pub content: String,
    pub calls: Vec<Call>,
}

#[derive(Debug, Clone)]
pub struct AnthropicTurnResult {
    pub content: Vec<Value>,
    pub stop_reason: Option<String>,
    /// Ids of tool calls whose input was not valid JSON.
    pub malformed: Vec<String>,
}

pub fn env_key(id: &str) -> Option<String> {
    match id {
        "anthropic" => config::var("ANTHROPIC_API_KEY").or_else(|| config::var("ANTHROPIC_AUTH_TOKEN")),
        "openai" => config::var("OPENAI_API_KEY"),
        "openrouter" => config::var("OPENROUTER_API_KEY"),
        _ => None,
    }
}

fn trim_url(value: String) -> String {
    value.trim_end_matches('/').to_string()
}

pub fn ollama_url() -> String {
    trim_url(config::var("OLLAMA_HOST").unwrap_or_else(|| "http://127.0.0.1:11434".into()))
}

pub fn compatible_url() -> String {
    trim_url(config::var("QUANTA_COMPATIBLE_URL").unwrap_or_else(|| "http://127.0.0.1:1234/v1".into()))
}

pub fn openai_base() -> String {
    trim_url(config::var("QUANTA_OPENAI_URL").unwrap_or_else(|| "https://api.openai.com".into()))
}

pub fn openrouter_base() -> String {
    trim_url(config::var("QUANTA_OPENROUTER_URL").unwrap_or_else(|| "https://openrouter.ai".into()))
}

pub fn anthropic_base() -> String {
    trim_url(config::var("ANTHROPIC_BASE_URL").unwrap_or_else(|| "https://api.anthropic.com".into()))
}

pub fn ai_timeout_ms() -> u64 {
    config::var("QUANTA_AI_TIMEOUT")
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| value as u64)
        .filter(|value| *value > 0)
        .unwrap_or(180_000)
}

fn request_timeout(ms: u64) -> Duration {
    Duration::from_millis(ms.min(ai_timeout_ms()).max(1))
}

fn cancelled_error() -> Error {
    Error::new(400, "Request cancelled")
}

static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

#[allow(deprecated)]
pub fn http_client() -> reqwest::Client {
    CLIENT
        .get_or_init(|| {
            let _ = rustls::crypto::ring::default_provider().install_default();
            reqwest::Client::builder()
                .user_agent(format!("quanta/{}", crate::VERSION))
                .no_proxy()
                .build()
                .unwrap_or_else(|_| reqwest::Client::new())
        })
        .clone()
}

fn net_error(error: reqwest::Error) -> Error {
    if error.is_timeout() {
        Error::new(504, "Provider request timed out")
    } else {
        Error::new(502, format!("Provider request failed: {error}"))
    }
}

fn provider_error(status: reqwest::StatusCode, data: &Value) -> Error {
    let detail = data
        .get("error")
        .and_then(|error| {
            error
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| error.as_str().map(str::to_string))
                .or_else(|| {
                    if error.is_null() {
                        None
                    } else if error.is_object() {
                        Some("[object Object]".into())
                    } else {
                        Some(error.to_string())
                    }
                })
        })
        .unwrap_or_else(|| status.canonical_reason().unwrap_or("").to_string());
    Error::new(502, format!("Provider request failed ({}): {detail}", status.as_u16()))
}

fn redact(mut error: Error, secrets: &[String]) -> Error {
    for secret in secrets {
        if !secret.is_empty() {
            error.message = error.message.replace(secret.as_str(), "[redacted]");
        }
    }
    error
}

fn secrets(values: &[Option<String>]) -> Vec<String> {
    values.iter().flatten().filter(|value| !value.is_empty()).cloned().collect()
}

async fn response_json(response: reqwest::Response, cancel: Option<&CancellationToken>) -> Result<(reqwest::StatusCode, Value)> {
    let status = response.status();
    let text_fut = response.text();
    let text = match cancel {
        Some(token) => tokio::select! {
            biased;
            _ = token.cancelled() => return Err(cancelled_error()),
            text = text_fut => text.map_err(net_error)?,
        },
        None => text_fut.await.map_err(net_error)?,
    };
    let data = serde_json::from_str::<Value>(&text).unwrap_or_else(|_| json!({}));
    if !status.is_success() {
        return Err(provider_error(status, &data));
    }
    Ok((status, data))
}

async fn fetch_json(
    request: reqwest::RequestBuilder,
    timeout_ms: u64,
    cancel: Option<&CancellationToken>,
) -> Result<Value> {
    if let Some(token) = cancel
        && token.is_cancelled()
    {
        return Err(cancelled_error());
    }
    let send = request.timeout(request_timeout(timeout_ms)).send();
    let response = match cancel {
        Some(token) => tokio::select! {
            biased;
            _ = token.cancelled() => return Err(cancelled_error()),
            response = send => response.map_err(net_error)?,
        },
        None => send.await.map_err(net_error)?,
    };
    let (_, data) = response_json(response, cancel).await?;
    Ok(data)
}

fn compare_names(a: &ModelInfo, b: &ModelInfo) -> std::cmp::Ordering {
    a.name
        .to_lowercase()
        .cmp(&b.name.to_lowercase())
        .then_with(|| a.name.cmp(&b.name))
}

fn map_models(data: &Value, key: &str) -> Vec<ModelInfo> {
    let mut models: Vec<ModelInfo> = data
        .get(key)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let object = item.as_object()?;
                    let id = object.get("id").and_then(Value::as_str).or_else(|| object.get("name").and_then(Value::as_str))?;
                    let name = object.get("name").and_then(Value::as_str).or_else(|| object.get("id").and_then(Value::as_str)).unwrap_or(id);
                    Some(ModelInfo { id: id.to_string(), name: name.to_string() })
                })
                .collect()
        })
        .unwrap_or_default();
    models.sort_by(compare_names);
    models
}

/// Lists models from a local or compatible server for provider discovery.
pub async fn discover_local(id: &str, timeout_ms: u64) -> Result<Vec<ModelInfo>> {
    match id {
        "ollama" => {
            let url = format!("{}/api/tags", ollama_url());
            let data = fetch_json(http_client().get(url), timeout_ms, None).await?;
            Ok(map_models(&data, "models"))
        }
        "compatible" => {
            let url = format!("{}/models", compatible_url());
            let mut request = http_client().get(url);
            let key = config::var("QUANTA_COMPATIBLE_KEY");
            if let Some(key) = key.as_deref() {
                request = request.header("authorization", format!("Bearer {key}"));
            }
            let sensitive = secrets(&[key]);
            let data = fetch_json(request, timeout_ms, None).await.map_err(|error| redact(error, &sensitive))?;
            Ok(map_models(&data, "data"))
        }
        _ => Err(Error::bad("Unknown provider")),
    }
}

/// Lists models with one credential. Throws when the provider rejects it.
pub async fn fetch_models_named(id: &str, key: &str, timeout_ms: u64) -> Result<Vec<ModelInfo>> {
    match id {
        "anthropic" => {
            let url = format!("{}/v1/models?limit=100", anthropic_base());
            let mut request = http_client().get(url).header("anthropic-version", "2023-06-01");
            if !key.is_empty() {
                request = request.header("x-api-key", key);
            } else if let Some(env_key) = config::var("ANTHROPIC_API_KEY") {
                request = request.header("x-api-key", env_key);
            } else if let Some(token) = config::var("ANTHROPIC_AUTH_TOKEN") {
                request = request.header("authorization", format!("Bearer {token}"));
            }
            let sensitive = secrets(&[
                Some(key.to_string()),
                config::var("ANTHROPIC_API_KEY"),
                config::var("ANTHROPIC_AUTH_TOKEN"),
            ]);
            let data = fetch_json(request, timeout_ms, None).await.map_err(|error| redact(error, &sensitive))?;
            let models = data
                .get("data")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| {
                            let object = item.as_object()?;
                            let id = object.get("id").and_then(Value::as_str)?;
                            let name = object.get("display_name").and_then(Value::as_str).unwrap_or(id);
                            Some(ModelInfo { id: id.to_string(), name: name.to_string() })
                        })
                        .collect()
                })
                .unwrap_or_default();
            Ok(models)
        }
        "openai" => {
            let url = format!("{}/v1/models", openai_base());
            let mut request = http_client().get(url);
            if !key.is_empty() {
                request = request.header("authorization", format!("Bearer {key}"));
            }
            let sensitive = secrets(&[Some(key.to_string()), config::var("OPENAI_API_KEY")]);
            let data = fetch_json(request, timeout_ms, None).await.map_err(|error| redact(error, &sensitive))?;
            let include = regex::Regex::new(r"^(gpt-|o\d|chatgpt-)").ok();
            let exclude = regex::Regex::new(r"(audio|realtime|transcribe|tts|image|embedding|moderation|search|instruct)").ok();
            let mut models: Vec<ModelInfo> = data
                .get("data")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| {
                            let id = item.get("id").and_then(Value::as_str)?;
                            if include.as_ref().is_some_and(|re| !re.is_match(id)) {
                                return None;
                            }
                            if exclude.as_ref().is_some_and(|re| re.is_match(id)) {
                                return None;
                            }
                            Some(ModelInfo { id: id.to_string(), name: id.to_string() })
                        })
                        .collect()
                })
                .unwrap_or_default();
            models.sort_by(compare_names);
            Ok(models)
        }
        "openrouter" => {
            let url = format!("{}/api/v1/models", openrouter_base());
            let mut request = http_client().get(url);
            if !key.is_empty() {
                request = request.header("authorization", format!("Bearer {key}"));
            }
            let sensitive = secrets(&[Some(key.to_string()), config::var("OPENROUTER_API_KEY")]);
            let data = fetch_json(request, timeout_ms, None).await.map_err(|error| redact(error, &sensitive))?;
            let mut models: Vec<ModelInfo> = data
                .get("data")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| {
                            let object = item.as_object()?;
                            let supports_tools = object
                                .get("supported_parameters")
                                .and_then(Value::as_array)
                                .is_some_and(|params| params.iter().any(|p| p.as_str() == Some("tools")));
                            if !supports_tools {
                                return None;
                            }
                            let id = object.get("id").and_then(Value::as_str)?;
                            let name = object.get("name").and_then(Value::as_str).unwrap_or(id);
                            Some(ModelInfo { id: id.to_string(), name: name.to_string() })
                        })
                        .collect()
                })
                .unwrap_or_default();
            models.sort_by(compare_names);
            Ok(models)
        }
        _ => Err(Error::bad("Unknown provider")),
    }
}

fn history_for_ollama(messages: &Value) -> Value {
    let Some(items) = messages.as_array() else {
        return messages.clone();
    };
    let mut out = Vec::with_capacity(items.len());
    for message in items {
        let has_calls = message
            .get("tool_calls")
            .and_then(Value::as_array)
            .is_some_and(|calls| !calls.is_empty());
        if !has_calls {
            out.push(message.clone());
            continue;
        }
        let mut copy = message.clone();
        let Some(calls) = message.get("tool_calls").and_then(Value::as_array) else { continue };
        let mut transformed = Vec::with_capacity(calls.len());
        for call in calls {
            let mut call_copy = call.clone();
            if let Some(call_map) = call_copy.as_object_mut() {
                let mut function = call_map.get("function").cloned().unwrap_or_else(|| json!({}));
                if let Some(function_map) = function.as_object_mut() {
                    let parsed = match function_map.get("arguments") {
                        // The model hears about arguments that do not parse in the tool's answer.
                        Some(Value::String(text)) => serde_json::from_str::<Value>(text).unwrap_or_else(|_| json!({})),
                        Some(Value::Null) | None => json!({}),
                        Some(other) => other.clone(),
                    };
                    function_map.insert("arguments".into(), parsed);
                }
                call_map.insert("function".into(), function);
            }
            transformed.push(call_copy);
        }
        if let Some(copy_map) = copy.as_object_mut() {
            copy_map.insert("tool_calls".into(), Value::Array(transformed));
        }
        out.push(copy);
    }
    Value::Array(out)
}

pub async fn api_turn(
    provider: &str,
    model: &str,
    messages: &Value,
    tools: &[Value],
    cancel: &CancellationToken,
    key: Option<&str>,
) -> Result<ApiTurnResult> {
    if cancel.is_cancelled() {
        return Err(cancelled_error());
    }
    let url = match provider {
        "ollama" => format!("{}/api/chat", ollama_url()),
        "openrouter" => format!("{}/api/v1/chat/completions", openrouter_base()),
        "openai" => format!("{}/v1/chat/completions", openai_base()),
        _ => format!("{}/chat/completions", compatible_url()),
    };
    let key = key.map(str::to_string).or_else(|| {
        if provider == "compatible" {
            config::var("QUANTA_COMPATIBLE_KEY")
        } else {
            env_key(provider)
        }
    });
    let history = if provider == "ollama" { history_for_ollama(messages) } else { messages.clone() };
    let tool_defs: Vec<Value> = tools
        .iter()
        .map(|tool| {
            json!({
                "type": "function",
                "function": {
                    "name": tool.get("name").cloned().unwrap_or(Value::Null),
                    "description": tool.get("description").cloned().unwrap_or(Value::Null),
                    "parameters": tool.get("input_schema").cloned().unwrap_or_else(|| json!({"type":"object","properties":{}}))
                }
            })
        })
        .collect();
    let mut body = json!({
        "model": model,
        "messages": history,
        "tools": tool_defs,
        "stream": false
    });
    // Providers refuse an empty list of tools; a request without any asks for none.
    if tool_defs.is_empty() {
        body.as_object_mut().map(|fields| fields.remove("tools"));
    }
    if provider == "ollama" {
        // Ollama drops the beginning, with the instructions, of anything longer than its small default.
        let letters: usize = messages.as_array().into_iter().flatten().filter_map(|message| message["content"].as_str()).map(str::len).sum();
        if letters > 6_000 {
            body["options"] = json!({ "num_ctx": 16_384 });
        }
    }
    let mut request = http_client().post(url).json(&body);
    if let Some(secret) = key.as_deref().filter(|key| !key.is_empty()) {
        request = request.header("authorization", format!("Bearer {secret}"));
    }
    let sensitive = secrets(&[
        key.clone(),
        env_key(provider),
        if provider == "compatible" { config::var("QUANTA_COMPATIBLE_KEY") } else { None },
    ]);
    let data = fetch_json(request, ai_timeout_ms(), Some(cancel))
        .await
        .map_err(|error| redact(error, &sensitive))?;
    let message = if provider == "ollama" {
        data.get("message")
    } else {
        data.get("choices").and_then(Value::as_array).and_then(|choices| choices.first()).and_then(|choice| choice.get("message"))
    };
    let Some(message) = message.filter(|message| message.is_object()) else {
        return Err(Error::new(502, "Provider returned no assistant message"));
    };
    let content = match message.get("content") {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    };
    let raw_calls = message.get("tool_calls").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut normalized = Vec::with_capacity(raw_calls.len());
    let mut calls = Vec::with_capacity(raw_calls.len());
    for (index, raw) in raw_calls.iter().enumerate() {
        let mut call_map = raw.as_object().cloned().unwrap_or_default();
        let id = match call_map.get("id") {
            Some(Value::String(id)) => id.clone(),
            Some(Value::Null) | None => format!("call_{index}"),
            Some(other) => other.to_string(),
        };
        call_map.insert("id".into(), Value::String(id.clone()));
        let mut function_map = call_map
            .get("function")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let name = function_map.get("name").and_then(Value::as_str).unwrap_or("").to_string();
        let arguments = match function_map.get("arguments") {
            Some(Value::String(text)) => text.clone(),
            Some(Value::Null) | None => "{}".to_string(),
            Some(other) => serde_json::to_string(other).unwrap_or_else(|_| "{}".into()),
        };
        function_map.insert("name".into(), Value::String(name.clone()));
        function_map.insert("arguments".into(), Value::String(arguments.clone()));
        call_map.insert("function".into(), Value::Object(function_map));
        normalized.push(Value::Object(call_map));
        calls.push(Call { id, name, arguments });
    }
    let mut message_map = if provider == "openai" {
        let mut map = Map::new();
        map.insert("role".into(), Value::String("assistant".into()));
        map
    } else {
        message.as_object().cloned().unwrap_or_default()
    };
    message_map.insert("content".into(), Value::String(content.clone()));
    message_map.insert("tool_calls".into(), Value::Array(normalized));
    Ok(ApiTurnResult { message: Value::Object(message_map), content, calls })
}

fn anthropic_auth_headers(own_key: Option<&str>) -> std::result::Result<Vec<(&'static str, String)>, Error> {
    if let Some(key) = own_key.filter(|key| !key.is_empty()) {
        return Ok(vec![("x-api-key", key.to_string())]);
    }
    if let Some(key) = config::var("ANTHROPIC_API_KEY") {
        return Ok(vec![("x-api-key", key)]);
    }
    if let Some(token) = config::var("ANTHROPIC_AUTH_TOKEN") {
        return Ok(vec![("authorization", format!("Bearer {token}"))]);
    }
    Err(Error::new(401, "Set ANTHROPIC_API_KEY on the server and restart."))
}

struct StreamBlock {
    value: Value,
    partial: String,
}

async fn process_sse_event(
    payload: &str,
    blocks: &mut BTreeMap<u64, StreamBlock>,
    stop_reason: &mut Option<String>,
    out: &mpsc::Sender<Value>,
) -> Result<bool> {
    let event: Value = serde_json::from_str(payload).map_err(|_| Error::new(502, "Provider returned an invalid stream event"))?;
    let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
    match kind {
        "message_start" => {
            if let Some(message) = event.get("message") {
                if let Some(reason) = message.get("stop_reason").and_then(Value::as_str) {
                    *stop_reason = Some(reason.to_string());
                }
                if let Some(content) = message.get("content").and_then(Value::as_array) {
                    for (index, block) in content.iter().enumerate() {
                        blocks.insert(index as u64, StreamBlock { value: block.clone(), partial: String::new() });
                    }
                }
            }
        }
        "content_block_start" => {
            let index = event.get("index").and_then(Value::as_u64).unwrap_or(0);
            let mut block = event.get("content_block").cloned().unwrap_or_else(|| json!({}));
            if block.get("type").and_then(Value::as_str) == Some("tool_use")
                && !block.get("input").is_some_and(Value::is_object)
                && let Some(map) = block.as_object_mut()
            {
                map.insert("input".into(), json!({}));
            }
            blocks.insert(index, StreamBlock { value: block, partial: String::new() });
        }
        "content_block_delta" => {
            let index = event.get("index").and_then(Value::as_u64).unwrap_or(0);
            let delta = event.get("delta");
            let delta_type = delta.and_then(|d| d.get("type")).and_then(Value::as_str).unwrap_or("");
            match delta_type {
                "text_delta" => {
                    if let Some(text) = delta.and_then(|d| d.get("text")).and_then(Value::as_str) {
                        if let Some(block) = blocks.get_mut(&index) {
                            let existing = block.value.get("text").and_then(Value::as_str).unwrap_or("").to_string();
                            if let Some(map) = block.value.as_object_mut() {
                                map.insert("text".into(), Value::String(format!("{existing}{text}")));
                            }
                        }
                        out.send(json!({ "type": "text", "text": text }))
                            .await
                            .map_err(|_| cancelled_error())?;
                    }
                }
                "input_json_delta" => {
                    if let Some(partial) = delta.and_then(|d| d.get("partial_json")).and_then(Value::as_str)
                        && let Some(block) = blocks.get_mut(&index)
                    {
                        block.partial.push_str(partial);
                    }
                }
                _ => {}
            }
        }
        "content_block_stop" => {
            let index = event.get("index").and_then(Value::as_u64).unwrap_or(0);
            if let Some(block) = blocks.get_mut(&index)
                && block.value.get("type").and_then(Value::as_str) == Some("tool_use")
                && !block.partial.is_empty()
            {
                // Left in `partial` when it does not parse, which marks the call as malformed.
                if let Ok(parsed) = serde_json::from_str::<Value>(&block.partial)
                    && let Some(map) = block.value.as_object_mut()
                {
                    map.insert("input".into(), parsed);
                    block.partial.clear();
                }
            }
        }
        "message_delta" => {
            if let Some(delta) = event.get("delta") {
                match delta.get("stop_reason") {
                    Some(Value::String(reason)) => *stop_reason = Some(reason.clone()),
                    Some(Value::Null) => *stop_reason = None,
                    _ => {}
                }
            }
        }
        "message_stop" => return Ok(true),
        "error" => {
            let detail = event
                .get("error")
                .and_then(|error| error.get("message").and_then(Value::as_str).or_else(|| error.as_str()))
                .unwrap_or("Provider stream failed");
            return Err(Error::new(502, format!("Provider request failed: {detail}")));
        }
        _ => {}
    }
    Ok(false)
}

pub async fn anthropic_turn(
    model: &str,
    system: &Value,
    tools: &[Value],
    messages: &Value,
    out: &mpsc::Sender<Value>,
    cancel: &CancellationToken,
    own_key: Option<&str>,
) -> Result<AnthropicTurnResult> {
    if cancel.is_cancelled() {
        return Err(cancelled_error());
    }
    let auth = anthropic_auth_headers(own_key)?;
    let sensitive: Vec<String> = auth
        .iter()
        .filter_map(|(name, value)| {
            if *name == "authorization" {
                value.strip_prefix("Bearer ").map(str::to_string)
            } else {
                Some(value.clone())
            }
        })
        .collect();
    let url = format!("{}/v1/messages", anthropic_base());
    let mut body = json!({
        "model": model,
        "max_tokens": 8000,
        "system": system,
        "tools": tools,
        "messages": messages,
        "stream": true
    });
    if tools.is_empty() {
        body.as_object_mut().map(|fields| fields.remove("tools"));
    }
    let mut request = http_client()
        .post(url)
        .header("content-type", "application/json")
        .header("accept", "text/event-stream")
        .header("anthropic-version", "2023-06-01")
        .json(&body);
    for (name, value) in auth {
        request = request.header(name, value);
    }
    let deadline = tokio::time::Instant::now() + Duration::from_millis(ai_timeout_ms());
    let send = request.send();
    let response = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(cancelled_error()),
        _ = tokio::time::sleep_until(deadline) => return Err(Error::new(504, "Provider request timed out")),
        response = send => response.map_err(|error| redact(net_error(error), &sensitive))?,
    };
    if !response.status().is_success() {
        let status = response.status();
        let text = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(cancelled_error()),
            _ = tokio::time::sleep_until(deadline) => return Err(Error::new(504, "Provider request timed out")),
            text = response.text() => text.map_err(|error| redact(net_error(error), &sensitive))?,
        };
        let data = serde_json::from_str::<Value>(&text).unwrap_or_else(|_| json!({}));
        return Err(redact(provider_error(status, &data), &sensitive));
    }

    let mut stream = response.bytes_stream();
    let mut buffer: Vec<u8> = Vec::new();
    let mut data_lines: Vec<String> = Vec::new();
    let mut blocks: BTreeMap<u64, StreamBlock> = BTreeMap::new();
    let mut stop_reason: Option<String> = None;
    let mut finished = false;

    while !finished {
        let next = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(cancelled_error()),
            _ = tokio::time::sleep_until(deadline) => return Err(Error::new(504, "Provider request timed out")),
            item = stream.next() => item,
        };
        let Some(item) = next else { break };
        let chunk = item.map_err(|error| redact(net_error(error), &sensitive))?;
        buffer.extend_from_slice(&chunk);
        while let Some(position) = buffer.iter().position(|byte| *byte == b'\n') {
            let mut line: Vec<u8> = buffer.drain(..=position).collect();
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            let line = String::from_utf8_lossy(&line).to_string();
            if line.is_empty() {
                if !data_lines.is_empty() {
                    let payload = data_lines.join("\n");
                    data_lines.clear();
                    if process_sse_event(&payload, &mut blocks, &mut stop_reason, out)
                        .await
                        .map_err(|error| redact(error, &sensitive))?
                    {
                        finished = true;
                        break;
                    }
                }
            } else if let Some(rest) = line.strip_prefix("data:") {
                let rest = rest.strip_prefix(' ').unwrap_or(rest);
                data_lines.push(rest.to_string());
            }
        }
    }
    if !finished && !buffer.is_empty() {
        let line = String::from_utf8_lossy(&buffer).to_string();
        if let Some(rest) = line.strip_prefix("data:") {
            let rest = rest.strip_prefix(' ').unwrap_or(rest);
            data_lines.push(rest.to_string());
        }
    }
    if !finished && !data_lines.is_empty() {
        let payload = data_lines.join("\n");
        let _ = process_sse_event(&payload, &mut blocks, &mut stop_reason, out)
            .await
            .map_err(|error| redact(error, &sensitive))?;
    }
    let malformed = blocks.values().filter(|block| !block.partial.is_empty()).filter_map(|block| block.value.get("id")?.as_str().map(str::to_string)).collect();
    let content = blocks.into_values().map(|block| block.value).collect();
    Ok(AnthropicTurnResult { content, stop_reason, malformed })
}
