use axum::http::{HeaderMap, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use quanta::ai::providers::{anthropic_turn, api_turn};
use quanta::ai::tools::ai_tools;
use quanta::ai::{Ai, Context, resolve_provider};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

static ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Clone, Debug)]
struct Recorded {
    path: String,
    headers: HashMap<String, String>,
    body: Value,
}

type Log = Arc<Mutex<Vec<Recorded>>>;

fn record(log: &Log, path: &str, headers: &HeaderMap, body: Value) {
    let header_map = headers
        .iter()
        .filter_map(|(name, value)| Some((name.as_str().to_lowercase(), value.to_str().ok()?.to_string())))
        .collect();
    log.lock().unwrap().push(Recorded { path: path.to_string(), headers: header_map, body });
}

async fn serve(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

fn setenv(key: &str, value: &str) {
    unsafe { std::env::set_var(key, value) };
}

fn unset(key: &str) {
    unsafe { std::env::remove_var(key) };
}

fn clear_provider_env() {
    for key in [
        "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENROUTER_API_KEY",
        "QUANTA_COMPATIBLE_KEY", "QUANTA_MODEL", "QUANTA_OPENAI_MODEL", "QUANTA_OLLAMA_MODEL",
        "QUANTA_CLAUDE_CODE_MODEL", "QUANTA_CODEX_MODEL", "QUANTA_OPENROUTER_MODEL",
        "QUANTA_COMPATIBLE_MODEL", "QUANTA_AI_PROVIDER", "ANTHROPIC_BASE_URL", "QUANTA_OPENAI_URL",
        "QUANTA_OPENROUTER_URL", "OLLAMA_HOST", "QUANTA_COMPATIBLE_URL", "QUANTA_CODEX_BIN",
        "QUANTA_CLAUDE_BIN", "QUANTA_AI_TIMEOUT",
    ] {
        unset(key);
    }
}

async fn spawn_mocks() -> (String, String, String, String, String, Log, Log, Log, Log, Log) {
    let anthropic_log: Log = Arc::new(Mutex::new(Vec::new()));
    let anthropic_app = Router::new()
        .route("/v1/models", get({
            let log = anthropic_log.clone();
            move |headers: HeaderMap| {
                let log = log.clone();
                async move {
                    record(&log, "/v1/models", &headers, Value::Null);
                    Json(json!({"data":[{"id":"mock-claude","display_name":"Mock Claude","type":"model"}]}))
                }
            }
        }))
        .route("/v1/messages", post({
            let log = anthropic_log.clone();
            move |headers: HeaderMap, Json(body): Json<Value>| {
                let log = log.clone();
                async move {
                    record(&log, "/v1/messages", &headers, body.clone());
                    let followup = body["messages"].as_array().is_some_and(|messages| {
                        messages.iter().any(|message| {
                            message["content"].as_array().is_some_and(|blocks| {
                                blocks.iter().any(|block| block["type"] == "tool_result")
                            })
                        })
                    });
                    let events = if followup {
                        vec![
                            json!({"type":"message_start","message":{"id":"msg_mock","type":"message","role":"assistant","model":"mock-claude","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}),
                            json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                            json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Created the note."}}),
                            json!({"type":"content_block_stop","index":0}),
                            json!({"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":10}}),
                            json!({"type":"message_stop"}),
                        ]
                    } else {
                        vec![
                            json!({"type":"message_start","message":{"id":"msg_mock","type":"message","role":"assistant","model":"mock-claude","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}),
                            json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tool_mock","name":"add_object","input":{}}}),
                            json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":serde_json::to_string(&json!({"type":"note","text":"Anthropic note"})).unwrap()}}),
                            json!({"type":"content_block_stop","index":0}),
                            json!({"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":10}}),
                            json!({"type":"message_stop"}),
                        ]
                    };
                    let body: String = events
                        .iter()
                        .map(|event| format!("event: {}\ndata: {}\n\n", event["type"].as_str().unwrap_or("message"), event))
                        .collect();
                    ([(header::CONTENT_TYPE, "text/event-stream")], body).into_response()
                }
            }
        }))
        .route("/v1/models-state", get(|| async { "" }));
    let anthropic_base = serve(anthropic_app).await;

    let openai_log: Log = Arc::new(Mutex::new(Vec::new()));
    let openai_app = Router::new()
        .route("/v1/models", get({
            let log = openai_log.clone();
            move |headers: HeaderMap| {
                let log = log.clone();
                async move {
                    record(&log, "/v1/models", &headers, Value::Null);
                    Json(json!({"data":[{"id":"gpt-4o"},{"id":"text-embedding-3-small"},{"id":"o3-mini"},{"id":"gpt-4o-mini"},{"id":"whisper-1"}]}))
                }
            }
        }))
        .route("/v1/chat/completions", post({
            let log = openai_log.clone();
            move |headers: HeaderMap, Json(body): Json<Value>| {
                let log = log.clone();
                async move {
                    record(&log, "/v1/chat/completions", &headers, body.clone());
                    let followup = body["messages"].as_array().is_some_and(|messages| messages.iter().any(|m| m["role"] == "tool"));
                    let message = if followup {
                        json!({"role":"assistant","content":"Created the note.","refusal":null})
                    } else {
                        json!({"role":"assistant","content":"","tool_calls":[{"id":"one","type":"function","function":{"name":"add_object","arguments":"{\"type\":\"note\",\"text\":\"API note\"}"}}]})
                    };
                    Json(json!({"choices":[{"message": message}]}))
                }
            }
        }));
    let openai_base = serve(openai_app).await;

    let openrouter_log: Log = Arc::new(Mutex::new(Vec::new()));
    let openrouter_app = Router::new()
        .route("/api/v1/models", get({
            let log = openrouter_log.clone();
            move |headers: HeaderMap| {
                let log = log.clone();
                async move {
                    record(&log, "/api/v1/models", &headers, Value::Null);
                    Json(json!({"data":[{"id":"test/tool-model","name":"Tool model","supported_parameters":["tools"]},{"id":"test/no-tools","name":"Plain model","supported_parameters":[]}]}))
                }
            }
        }))
        .route("/api/v1/chat/completions", post({
            let log = openrouter_log.clone();
            move |headers: HeaderMap, Json(body): Json<Value>| {
                let log = log.clone();
                async move {
                    record(&log, "/api/v1/chat/completions", &headers, body.clone());
                    let followup = body["messages"].as_array().is_some_and(|messages| messages.iter().any(|m| m["role"] == "tool"));
                    let message = if followup {
                        json!({"role":"assistant","content":"Created the note."})
                    } else {
                        json!({"role":"assistant","content":"","tool_calls":[{"id":"one","type":"function","function":{"name":"add_object","arguments":"{\"type\":\"note\",\"text\":\"API note\"}"}}]})
                    };
                    Json(json!({"choices":[{"message": message}]}))
                }
            }
        }));
    let openrouter_base = serve(openrouter_app).await;

    let ollama_log: Log = Arc::new(Mutex::new(Vec::new()));
    let ollama_app = Router::new()
        .route("/api/tags", get({
            let log = ollama_log.clone();
            move |headers: HeaderMap| {
                let log = log.clone();
                async move {
                    record(&log, "/api/tags", &headers, Value::Null);
                    Json(json!({"models":[{"name":"local-tools:latest"}]}))
                }
            }
        }))
        .route("/api/chat", post({
            let log = ollama_log.clone();
            move |headers: HeaderMap, Json(body): Json<Value>| {
                let log = log.clone();
                async move {
                    record(&log, "/api/chat", &headers, body.clone());
                    let followup = body["messages"].as_array().is_some_and(|messages| messages.iter().any(|m| m["role"] == "tool"));
                    let message = if followup {
                        json!({"role":"assistant","content":"Created the note."})
                    } else {
                        json!({"role":"assistant","content":"","tool_calls":[{"id":"one","type":"function","function":{"name":"add_object","arguments":{"type":"note","text":"API note"}}}]})
                    };
                    Json(json!({"message": message}))
                }
            }
        }));
    let ollama_base = serve(ollama_app).await;

    let compatible_log: Log = Arc::new(Mutex::new(Vec::new()));
    let compatible_app = Router::new()
        .route("/v1/models", get({
            let log = compatible_log.clone();
            move |headers: HeaderMap| {
                let log = log.clone();
                async move {
                    record(&log, "/v1/models", &headers, Value::Null);
                    Json(json!({"data":[{"id":"test-model","name":"Test model"}]}))
                }
            }
        }))
        .route("/v1/chat/completions", post({
            let log = compatible_log.clone();
            move |headers: HeaderMap, Json(body): Json<Value>| {
                let log = log.clone();
                async move {
                    record(&log, "/v1/chat/completions", &headers, body);
                    Json(json!({"choices":[{"message":{"role":"assistant","content":"Compatible reply."}}]}))
                }
            }
        }));
    let compatible_base = format!("{}/v1", serve(compatible_app).await);

    (anthropic_base, openai_base, openrouter_base, ollama_base, compatible_base, anthropic_log, openai_log, openrouter_log, ollama_log, compatible_log)
}

async fn failure_server() -> String {
    let app = Router::new().fallback(|| async {
        (StatusCode::NOT_FOUND, Json(json!({"error":{"message":"model unavailable"}})))
    });
    serve(app).await
}

async fn echo_failure_server() -> String {
    let app = Router::new().fallback(|headers: HeaderMap| async move {
        let echoed = headers
            .get("authorization")
            .and_then(|value| value.to_str().ok())
            .or_else(|| headers.get("x-api-key").and_then(|value| value.to_str().ok()))
            .unwrap_or("none")
            .to_string();
        (StatusCode::NOT_FOUND, Json(json!({"error":{"message": format!("rejected {echoed}")}})))
    });
    serve(app).await
}

async fn discovery_status_and_model_lists_inner() {
    let _guard = ENV_LOCK.lock().await;
    clear_provider_env();
    let (anthropic_base, openai_base, openrouter_base, ollama_base, compatible_base, anthropic_log, openai_log, openrouter_log, _ollama_log, compatible_log) = spawn_mocks().await;
    setenv("ANTHROPIC_BASE_URL", &anthropic_base);
    setenv("QUANTA_OPENAI_URL", &openai_base);
    setenv("QUANTA_OPENROUTER_URL", &openrouter_base);
    setenv("OLLAMA_HOST", &ollama_base);
    setenv("QUANTA_COMPATIBLE_URL", &compatible_base);
    setenv("ANTHROPIC_API_KEY", "test-anthropic-key");
    setenv("OPENAI_API_KEY", "test-openai-key");
    setenv("OPENROUTER_API_KEY", "test-router-key");
    setenv("QUANTA_COMPATIBLE_KEY", "test-compatible-key");
    setenv("QUANTA_CODEX_BIN", &format!("{}/no-such-codex", std::env::temp_dir().display()));
    setenv("QUANTA_CLAUDE_BIN", &format!("{}/no-such-claude", std::env::temp_dir().display()));
    setenv("QUANTA_AI_TIMEOUT", "5000");

    let ai = Ai::new();
    ai.refresh_providers().await;
    let context = Context { local: true, keys: HashMap::new(), shared: true };
    let status = ai.status(&context);
    let providers = status["providers"].as_array().unwrap();
    let ids: Vec<&str> = providers.iter().map(|p| p["id"].as_str().unwrap()).collect();
    assert_eq!(ids, vec!["anthropic", "openai", "ollama", "claude-code", "codex", "openrouter", "compatible"]);
    let provider = |id: &str| providers.iter().find(|p| p["id"] == id).unwrap().clone();
    assert_eq!(provider("anthropic")["model"], "mock-claude");
    assert_eq!(provider("anthropic")["available"], true);
    assert_eq!(provider("ollama")["model"], "local-tools:latest");
    assert_eq!(provider("compatible")["model"], "test-model");
    assert_eq!(provider("codex")["available"], false);
    assert_eq!(provider("claude-code")["available"], false);
    let openai_entry = provider("openai");
    let openai_models: Vec<&str> = openai_entry["models"].as_array().unwrap().iter().map(|m| m["id"].as_str().unwrap()).collect();
    assert_eq!(openai_models, vec!["gpt-4o", "gpt-4o-mini", "o3-mini"]);
    let router_entry = provider("openrouter");
    let router_models: Vec<&str> = router_entry["models"].as_array().unwrap().iter().map(|m| m["id"].as_str().unwrap()).collect();
    assert_eq!(router_models, vec!["test/tool-model"]);
    assert_eq!(provider("openrouter")["model"], "openrouter/auto");
    assert_eq!(status["available"], true);
    assert_eq!(status["provider"], "anthropic");
    assert_eq!(status["model"], "mock-claude");
    assert!(!status.to_string().contains("test-anthropic-key"));
    assert!(!status.to_string().contains("test-router-key"));

    let remote = Context { local: false, keys: HashMap::new(), shared: true };
    let remote_status = ai.status(&remote);
    let remote_providers = remote_status["providers"].as_array().unwrap();
    for id in ["ollama", "claude-code", "codex", "compatible"] {
        let entry = remote_providers.iter().find(|p| p["id"] == id).unwrap();
        assert_eq!(entry["available"], false, "{id}");
        assert_eq!(entry["hint"], "Available only from this machine.", "{id}");
    }
    assert_eq!(remote_status["provider"], "anthropic");
    assert_eq!(resolve_provider(&ai, Some("codex"), None, &remote).unwrap_err().message, "Available only from this machine.");
    assert_eq!(resolve_provider(&ai, Some("unknown"), None, &context).unwrap_err().message, "Unknown assistant provider");
    assert_eq!(resolve_provider(&ai, Some("anthropic"), Some("--bad-model"), &context).unwrap_err().message, "Invalid model ID");

    let openai_ids = ai.fetch_models("openai", "key-openai").await.unwrap();
    assert_eq!(openai_ids, vec!["gpt-4o", "gpt-4o-mini", "o3-mini"]);
    let last = openai_log.lock().unwrap().last().unwrap().clone();
    assert_eq!(last.headers.get("authorization").map(String::as_str), Some("Bearer key-openai"));
    let router_ids = ai.fetch_models("openrouter", "key-router").await.unwrap();
    assert_eq!(router_ids, vec!["test/tool-model"]);
    let last = openrouter_log.lock().unwrap().last().unwrap().clone();
    assert_eq!(last.headers.get("authorization").map(String::as_str), Some("Bearer key-router"));
    let anthropic_ids = ai.fetch_models("anthropic", "key-anthropic").await.unwrap();
    assert_eq!(anthropic_ids, vec!["mock-claude"]);
    let last = anthropic_log.lock().unwrap().last().unwrap().clone();
    assert_eq!(last.headers.get("x-api-key").map(String::as_str), Some("key-anthropic"));
    assert!(last.headers.contains_key("anthropic-version"));
    assert_eq!(ai.fetch_models("nope", "key").await.unwrap_err().message, "Unknown provider");

    let last = compatible_log.lock().unwrap().last().unwrap().clone();
    assert_eq!(last.headers.get("authorization").map(String::as_str), Some("Bearer test-compatible-key"));

    let failure = failure_server().await;
    setenv("ANTHROPIC_BASE_URL", &failure);
    setenv("OLLAMA_HOST", &failure);
    setenv("QUANTA_OPENROUTER_URL", &failure);
    ai.refresh_providers().await;
    let status = ai.status(&context);
    let providers = status["providers"].as_array().unwrap();
    let anthropic = providers.iter().find(|p| p["id"] == "anthropic").unwrap();
    assert_eq!(anthropic["available"], true);
    assert_eq!(anthropic["discoveryError"], "Could not load Anthropic models; enter a model ID manually.");
    assert_eq!(anthropic["models"], json!([]));
    let ollama = providers.iter().find(|p| p["id"] == "ollama").unwrap();
    assert_eq!(ollama["available"], false);
    assert_eq!(ollama["discoveryError"], "Could not reach the model server.");
    let openrouter = providers.iter().find(|p| p["id"] == "openrouter").unwrap();
    assert_eq!(openrouter["discoveryError"], "Model catalog unavailable; enter a model ID manually.");
}

async fn api_turns_shape_history_for_each_provider_inner() {
    let _guard = ENV_LOCK.lock().await;
    clear_provider_env();
    let (anthropic_base, openai_base, openrouter_base, ollama_base, compatible_base, _anthropic_log, openai_log, openrouter_log, ollama_log, compatible_log) = spawn_mocks().await;
    setenv("ANTHROPIC_BASE_URL", &anthropic_base);
    setenv("QUANTA_OPENAI_URL", &openai_base);
    setenv("QUANTA_OPENROUTER_URL", &openrouter_base);
    setenv("OLLAMA_HOST", &ollama_base);
    setenv("QUANTA_COMPATIBLE_URL", &compatible_base);
    setenv("OPENAI_API_KEY", "test-openai-key");
    setenv("QUANTA_COMPATIBLE_KEY", "compatible-key");
    setenv("QUANTA_AI_TIMEOUT", "5000");
    let tools = ai_tools();
    let cancel = CancellationToken::new();
    let user = json!([{"role":"user","content":"Add a note"}]);

    let first = api_turn("openrouter", "test/tool-model", &user, &tools, &cancel, Some("own-key")).await.unwrap();
    assert_eq!(first.content, "");
    assert_eq!(first.calls.len(), 1);
    assert_eq!(first.calls[0].id, "one");
    assert_eq!(first.calls[0].name, "add_object");
    assert_eq!(serde_json::from_str::<Value>(&first.calls[0].arguments).unwrap()["text"], "API note");
    assert_eq!(first.message["role"], "assistant");
    assert_eq!(first.message["tool_calls"][0]["function"]["arguments"], "{\"type\":\"note\",\"text\":\"API note\"}");
    {
        let log = openrouter_log.lock().unwrap();
        let last = log.last().unwrap();
        assert_eq!(last.headers.get("authorization").map(String::as_str), Some("Bearer own-key"));
        assert_eq!(last.path, "/api/v1/chat/completions");
        assert_eq!(last.body["stream"], false);
        assert_eq!(last.body["tools"][0]["type"], "function");
        assert_eq!(last.body["tools"][0]["function"]["name"], "add_object");
        assert!(last.body["tools"][0]["function"]["parameters"]["properties"]["type"].is_object());
    }
    let followup_messages = json!([
        {"role":"user","content":"Add a note"},
        first.message,
        {"role":"tool","tool_call_id":"one","tool_name":"add_object","content":"{\"added\":\"o_1\"}"}
    ]);
    let second = api_turn("openrouter", "test/tool-model", &followup_messages, &tools, &cancel, Some("own-key")).await.unwrap();
    assert_eq!(second.content, "Created the note.");
    assert!(second.calls.is_empty());
    {
        let log = openrouter_log.lock().unwrap();
        let last = log.last().unwrap();
        let tool = last.body["messages"].as_array().unwrap().iter().find(|m| m["role"] == "tool").unwrap();
        assert_eq!(tool["tool_call_id"], "one");
    }

    let ollama_first = api_turn("ollama", "local-tools:latest", &user, &tools, &cancel, None).await.unwrap();
    assert_eq!(ollama_first.calls.len(), 1);
    assert_eq!(ollama_first.message["tool_calls"][0]["function"]["arguments"], "{\"type\":\"note\",\"text\":\"API note\"}");
    let ollama_followup = json!([
        {"role":"user","content":"Add a note"},
        ollama_first.message,
        {"role":"tool","tool_call_id":"one","tool_name":"add_object","content":"{\"added\":\"o_1\"}"}
    ]);
    let ollama_second = api_turn("ollama", "local-tools:latest", &ollama_followup, &tools, &cancel, None).await.unwrap();
    assert_eq!(ollama_second.content, "Created the note.");
    {
        let log = ollama_log.lock().unwrap();
        let last = log.last().unwrap();
        let assistant = last.body["messages"].as_array().unwrap().iter().find(|m| m["tool_calls"].as_array().is_some_and(|c| !c.is_empty())).unwrap();
        let arguments = &assistant["tool_calls"][0]["function"]["arguments"];
        assert!(arguments.is_object(), "Ollama followups use object arguments: {arguments}");
        assert_eq!(arguments["text"], "API note");
    }

    let openai_first = api_turn("openai", "gpt-4o", &user, &tools, &cancel, None).await.unwrap();
    assert_eq!(openai_first.calls[0].id, "one");
    assert_eq!(openai_first.message["role"], "assistant");
    assert!(openai_first.message.get("refusal").is_none());
    {
        let log = openai_log.lock().unwrap();
        let last = log.last().unwrap();
        assert_eq!(last.headers.get("authorization").map(String::as_str), Some("Bearer test-openai-key"));
        assert_eq!(last.path, "/v1/chat/completions");
    }

    let compatible_first = api_turn("compatible", "test-model", &user, &tools, &cancel, None).await.unwrap();
    assert_eq!(compatible_first.content, "Compatible reply.");
    {
        let log = compatible_log.lock().unwrap();
        let last = log.last().unwrap();
        assert_eq!(last.headers.get("authorization").map(String::as_str), Some("Bearer compatible-key"));
    }

    let cancelled = CancellationToken::new();
    cancelled.cancel();
    let error = api_turn("compatible", "test-model", &user, &tools, &cancelled, None).await.unwrap_err();
    assert_eq!(error.message, "Request cancelled");

    let failure = failure_server().await;
    setenv("QUANTA_OPENROUTER_URL", &failure);
    let error = api_turn("openrouter", "test/tool-model", &user, &tools, &cancel, Some("own-key")).await.unwrap_err();
    assert_eq!(error.message, "Provider request failed (404): model unavailable");

    let echo = echo_failure_server().await;
    setenv("QUANTA_OPENROUTER_URL", &echo);
    let error = api_turn("openrouter", "test/tool-model", &user, &tools, &cancel, Some("super-secret-router-key"))
        .await
        .unwrap_err();
    assert!(!error.message.contains("super-secret-router-key"), "{}", error.message);
    assert!(error.message.contains("[redacted]"), "{}", error.message);
    setenv("QUANTA_OPENAI_URL", &echo);
    let ai = Ai::new();
    let error = ai.fetch_models("openai", "super-secret-openai-key").await.unwrap_err();
    assert!(!error.message.contains("super-secret-openai-key"), "{}", error.message);
    assert!(error.message.contains("[redacted]"), "{}", error.message);
}

async fn anthropic_streams_and_honours_credentials_and_base_url_inner() {
    let _guard = ENV_LOCK.lock().await;
    clear_provider_env();
    let (anthropic_base, _openai_base, _openrouter_base, _ollama_base, _compatible_base, anthropic_log, _openai_log, _openrouter_log, _ollama_log, _compatible_log) = spawn_mocks().await;
    setenv("ANTHROPIC_BASE_URL", &anthropic_base);
    setenv("ANTHROPIC_API_KEY", "env-api-key");
    setenv("QUANTA_AI_TIMEOUT", "5000");
    let tools = ai_tools();
    let system = json!([{"type":"text","text":"System prompt"}]);
    let messages = json!([{"role":"user","content":"Add a note"}]);
    let cancel = CancellationToken::new();
    let (tx, mut rx) = tokio::sync::mpsc::channel(16);

    let first = anthropic_turn("mock-claude", &system, &tools, &messages, &tx, &cancel, Some("own-key")).await.unwrap();
    assert_eq!(first.stop_reason.as_deref(), Some("tool_use"));
    assert_eq!(first.content.len(), 1);
    let block = &first.content[0];
    assert_eq!(block["type"], "tool_use");
    assert_eq!(block["id"], "tool_mock");
    assert_eq!(block["name"], "add_object");
    assert_eq!(block["input"]["type"], "note");
    assert_eq!(block["input"]["text"], "Anthropic note");
    assert!(rx.try_recv().is_err());
    {
        let log = anthropic_log.lock().unwrap();
        let last = log.last().unwrap();
        assert_eq!(last.path, "/v1/messages");
        assert_eq!(last.headers.get("x-api-key").map(String::as_str), Some("own-key"));
        assert!(last.headers.contains_key("anthropic-version"));
        assert_eq!(last.body["stream"], true);
        assert_eq!(last.body["max_tokens"], 8000);
        assert_eq!(last.body["model"], "mock-claude");
        assert!(last.body["system"].is_array());
        assert_eq!(last.body["tools"][0]["input_schema"]["type"], "object");
    }

    let followup = json!([
        {"role":"user","content":"Add a note"},
        {"role":"assistant","content": first.content},
        {"role":"user","content":[{"type":"tool_result","tool_use_id":"tool_mock","content":"{\"added\":\"o_1\"}","is_error":false}]}
    ]);
    let second = anthropic_turn("mock-claude", &system, &tools, &followup, &tx, &cancel, Some("own-key")).await.unwrap();
    assert_eq!(second.stop_reason.as_deref(), Some("end_turn"));
    assert_eq!(second.content[0]["type"], "text");
    assert_eq!(second.content[0]["text"], "Created the note.");
    let event = rx.try_recv().unwrap();
    assert_eq!(event["type"], "text");
    assert_eq!(event["text"], "Created the note.");

    unset("ANTHROPIC_API_KEY");
    setenv("ANTHROPIC_AUTH_TOKEN", "bearer-token-value");
    let (tx2, _rx2) = tokio::sync::mpsc::channel(16);
    let third = anthropic_turn("mock-claude", &system, &tools, &messages, &tx2, &cancel, None).await.unwrap();
    assert_eq!(third.stop_reason.as_deref(), Some("tool_use"));
    {
        let log = anthropic_log.lock().unwrap();
        let last = log.last().unwrap();
        assert_eq!(last.headers.get("authorization").map(String::as_str), Some("Bearer bearer-token-value"));
        assert!(!last.headers.contains_key("x-api-key"));
    }

    let cancelled = CancellationToken::new();
    cancelled.cancel();
    let error = anthropic_turn("mock-claude", &system, &tools, &messages, &tx2, &cancelled, Some("key")).await.unwrap_err();
    assert_eq!(error.message, "Request cancelled");
}

#[tokio::test]
async fn discovery_status_and_model_lists() {
    tokio::time::timeout(Duration::from_secs(20), discovery_status_and_model_lists_inner())
        .await
        .expect("test timed out");
}

#[tokio::test]
async fn api_turns_shape_history_for_each_provider() {
    tokio::time::timeout(Duration::from_secs(20), api_turns_shape_history_for_each_provider_inner())
        .await
        .expect("test timed out");
}

#[tokio::test]
async fn anthropic_streams_and_honours_credentials_and_base_url() {
    tokio::time::timeout(Duration::from_secs(20), anthropic_streams_and_honours_credentials_and_base_url_inner())
        .await
        .expect("test timed out");
}
