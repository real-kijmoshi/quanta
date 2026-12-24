//! The optional assistant. Port of server/ai.mjs and server/providers.mjs.
pub mod cards;
pub mod cli;
pub mod context;
pub mod providers;
pub mod tools;

use crate::connections::ProviderKey;
use crate::error::{Error, Result};
use crate::model::Board;
use crate::{App, config};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, RwLock};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

pub use providers::{AnthropicTurnResult, ApiTurnResult, Call};
pub use tools::validate;

const BYO_HINT: &str = "Add your own API key in Workspace settings → Your assistants.";

#[derive(Debug, Clone, Default)]
struct Discovered {
    available: bool,
    models: Vec<providers::ModelInfo>,
    error: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct State {
    cli: HashMap<String, cli::CliTarget>,
    discovered: HashMap<String, Discovered>,
}

struct Inner {
    state: RwLock<State>,
    refresh_lock: tokio::sync::Mutex<()>,
}

pub struct Ai {
    inner: Arc<Inner>,
}

/// Whose credentials a request may use.
#[derive(Clone, Default)]
pub struct Context {
    /// Sent from the host computer: local model servers and CLIs are allowed.
    pub local: bool,
    /// The signed-in person's own keys (hosted mode).
    pub keys: HashMap<String, ProviderKey>,
    /// May use the server's own environment keys.
    pub shared: bool,
}

impl fmt::Debug for Context {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut ids: Vec<&String> = self.keys.keys().collect();
        ids.sort();
        f.debug_struct("Context")
            .field("local", &self.local)
            .field("shared", &self.shared)
            .field("key_providers", &ids)
            .finish()
    }
}

pub struct ChatRequest {
    pub board_id: String,
    pub messages: Value,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub context: Context,
    pub look: context::Look,
}

/// Provider resolved for one request. The key never appears in Debug output.
#[derive(Clone)]
pub struct ResolvedProvider {
    pub id: String,
    pub name: String,
    pub model: String,
    key: Option<String>,
}

impl fmt::Debug for ResolvedProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResolvedProvider")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("model", &self.model)
            .field("key", &self.key.as_ref().map(|_| "***"))
            .finish()
    }
}

impl Ai {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Inner {
                state: RwLock::new(State::default()),
                refresh_lock: tokio::sync::Mutex::new(()),
            }),
        }
    }

    pub async fn refresh_providers(&self) {
        let _guard = self.inner.refresh_lock.lock().await;
        let (codex, claude) = tokio::join!(
            async { cli::resolve_executable("codex") },
            async { cli::resolve_executable("claude-code") },
        );
        let mut cli_targets = HashMap::new();
        if let Some(target) = codex {
            cli_targets.insert("codex".to_string(), target);
        }
        if let Some(target) = claude {
            cli_targets.insert("claude-code".to_string(), target);
        }

        let (anthropic, openai, ollama, openrouter, compatible) = tokio::join!(
            discover_cloud("anthropic"),
            discover_cloud("openai"),
            discover_local("ollama"),
            discover_openrouter(),
            discover_local("compatible"),
        );
        let mut discovered = HashMap::new();
        discovered.insert("anthropic".to_string(), anthropic);
        discovered.insert("openai".to_string(), openai);
        discovered.insert("ollama".to_string(), ollama);
        discovered.insert("openrouter".to_string(), openrouter);
        discovered.insert("compatible".to_string(), compatible);

        let mut state = self.inner.state.write().unwrap_or_else(|poison| poison.into_inner());
        state.cli = cli_targets;
        state.discovered = discovered;
    }

    pub(crate) fn cli_target(&self, id: &str) -> Option<cli::CliTarget> {
        self.inner
            .state
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .cli
            .get(id)
            .cloned()
    }

    /// {available, provider, model, providers: [...]}
    pub fn status(&self, context: &Context) -> Value {
        let state = self
            .inner
            .state
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        let usable = |id: &str| context.keys.contains_key(id) || (context.shared && providers::env_key(id).is_some());
        let first = |id: &str| -> String {
            if let Some(own) = context.keys.get(id) {
                return default_model(id, own.models.iter().map(String::as_str));
            }
            state.discovered.get(id).map(|entry| default_model(id, entry.models.iter().map(|model| model.id.as_str()))).unwrap_or_default()
        };

        let anthropic_model = {
            let configured = if context.keys.contains_key("anthropic") {
                String::new()
            } else {
                config::var("QUANTA_MODEL").unwrap_or_default()
            };
            if configured.is_empty() { first("anthropic") } else { configured }
        };
        let openai_model = {
            let configured = if context.keys.contains_key("openai") {
                String::new()
            } else {
                config::var("QUANTA_OPENAI_MODEL").unwrap_or_default()
            };
            if configured.is_empty() { first("openai") } else { configured }
        };
        let ollama_model = config::var("QUANTA_OLLAMA_MODEL").filter(|v| !v.is_empty()).unwrap_or_else(|| first("ollama"));
        let claude_model = config::var("QUANTA_CLAUDE_CODE_MODEL").unwrap_or_default();
        let codex_model = config::var("QUANTA_CODEX_MODEL").unwrap_or_default();
        let openrouter_model = {
            let configured = if context.keys.contains_key("openrouter") {
                String::new()
            } else {
                config::var("QUANTA_OPENROUTER_MODEL").unwrap_or_default()
            };
            if configured.is_empty() { "openrouter/auto".to_string() } else { configured }
        };
        let compatible_model = config::var("QUANTA_COMPATIBLE_MODEL").filter(|v| !v.is_empty()).unwrap_or_else(|| first("compatible"));

        let anthropic_hint = if context.shared {
            if context.local { "Add your API key here, or set ANTHROPIC_API_KEY on the server and restart." } else { "Set ANTHROPIC_API_KEY on the server and restart." }
        } else {
            BYO_HINT
        };
        let openai_hint = if context.shared {
            if context.local { "Add your API key here, or set OPENAI_API_KEY on the server and restart." } else { "Set OPENAI_API_KEY on the server and restart." }
        } else {
            BYO_HINT
        };
        let openrouter_hint = if context.shared {
            if context.local { "Add your API key here, or set OPENROUTER_API_KEY on the server and restart." } else { "Set OPENROUTER_API_KEY on the server and restart." }
        } else {
            BYO_HINT
        };

        let entries = [
            entry(
                Row { id: "anthropic", name: "Anthropic", available: usable("anthropic"), model: anthropic_model, hint: anthropic_hint, local_only: false },
                context,
                &state,
            ),
            entry(
                Row { id: "openai", name: "OpenAI", available: usable("openai"), model: openai_model, hint: openai_hint, local_only: false },
                context,
                &state,
            ),
            entry(
                Row {
                    id: "ollama",
                    name: "Ollama · local",
                    available: state.discovered.get("ollama").map(|entry| entry.available).unwrap_or(false),
                    model: ollama_model,
                    hint: "Start Ollama and pull a model with tool support, then refresh.",
                    local_only: true,
                },
                context,
                &state,
            ),
            entry(
                Row {
                    id: "claude-code",
                    name: "Claude Code · terminal",
                    available: state.cli.contains_key("claude-code"),
                    model: claude_model,
                    hint: "Install Claude Code and run claude auth login on this machine.",
                    local_only: true,
                },
                context,
                &state,
            ),
            entry(
                Row {
                    id: "codex",
                    name: "Codex · terminal",
                    available: state.cli.contains_key("codex"),
                    model: codex_model,
                    hint: "Install Codex and run codex login on this machine.",
                    local_only: true,
                },
                context,
                &state,
            ),
            entry(
                Row { id: "openrouter", name: "OpenRouter", available: usable("openrouter"), model: openrouter_model, hint: openrouter_hint, local_only: false },
                context,
                &state,
            ),
            entry(
                Row {
                    id: "compatible",
                    name: "Compatible API / LM Studio",
                    available: state.discovered.get("compatible").map(|entry| entry.available).unwrap_or(false),
                    model: compatible_model,
                    hint: "Start LM Studio's server, or set QUANTA_COMPATIBLE_URL and QUANTA_COMPATIBLE_KEY.",
                    local_only: true,
                },
                context,
                &state,
            ),
        ];

        let wanted = config::var("QUANTA_AI_PROVIDER");
        let preferred = entries
            .iter()
            .find(|provider| {
                provider.get("available").and_then(Value::as_bool) == Some(true)
                    && wanted.as_deref() == provider.get("id").and_then(Value::as_str)
            })
            // A key somebody entered on purpose comes before a program that happens to be installed.
            .or_else(|| entries.iter().filter(|_| !context.keys.is_empty()).find(|provider| provider.get("available") == Some(&json!(true)) && provider.get("own") == Some(&json!(true))))
            .or_else(|| entries.iter().find(|provider| provider.get("available") == Some(&json!(true)) && !matches!(provider.get("id").and_then(Value::as_str), Some("claude-code" | "codex"))))
            .or_else(|| entries.iter().find(|provider| provider.get("available").and_then(Value::as_bool) == Some(true)));
        let (available, provider_id, model) = match preferred {
            Some(provider) => (
                true,
                provider.get("id").cloned().unwrap_or_else(|| json!("ollama")),
                provider.get("model").cloned().unwrap_or_else(|| json!("")),
            ),
            None => (false, json!("ollama"), json!("")),
        };
        json!({
            "available": available,
            "provider": provider_id,
            "model": model,
            "providers": Value::Array(entries.into_iter().collect())
        })
    }

    /// Checks a key by listing the provider's models.
    pub async fn fetch_models(&self, provider: &str, key: &str) -> Result<Vec<String>> {
        let models = providers::fetch_models_named(provider, key, 10_000).await?;
        Ok(models.into_iter().map(|model| model.id).collect())
    }
}

impl Default for Ai {
    fn default() -> Self {
        Self::new()
    }
}

/// The model to start with: one that can use the board tools and read pictures at a fair price,
/// not whatever sorts first. Lists are newest first for Anthropic and alphabetical for OpenAI.
fn default_model<'a>(provider: &str, models: impl Iterator<Item = &'a str> + Clone) -> String {
    let version = |id: &str| id.strip_prefix("gpt-")?.parse::<f64>().ok();
    let picked = match provider {
        "anthropic" => models.clone().find(|id| id.contains("sonnet")),
        "openai" => models.clone().filter(|id| version(id).is_some()).max_by(|a, b| version(a).unwrap_or(0.0).total_cmp(&version(b).unwrap_or(0.0))),
        _ => None,
    };
    picked.or_else(|| models.clone().next()).unwrap_or_default().to_string()
}

async fn discover_cloud(id: &'static str) -> Discovered {
    let Some(key) = providers::env_key(id) else {
        return Discovered { available: false, models: Vec::new(), error: None };
    };
    let result = if id == "openrouter" {
        // OpenRouter's model catalog is public; discovery sends no credential.
        providers::fetch_models_named(id, "", 2_500).await
    } else {
        providers::fetch_models_named(id, &key, 2_500).await
    };
    match result {
        Ok(models) => Discovered { available: true, models, error: None },
        Err(_) => Discovered { available: false, models: Vec::new(), error: Some(discovery_error(id).to_string()) },
    }
}

fn discovery_error(id: &str) -> &'static str {
    match id {
        "anthropic" => "Could not load Anthropic models; enter a model ID manually.",
        "openai" => "Could not load OpenAI models; enter a model ID manually.",
        "openrouter" => "Model catalog unavailable; enter a model ID manually.",
        _ => "Could not reach the model server.",
    }
}

async fn discover_local(id: &'static str) -> Discovered {
    match providers::discover_local(id, 2_500).await {
        Ok(models) => Discovered { available: !models.is_empty(), models, error: None },
        Err(_) => Discovered { available: false, models: Vec::new(), error: Some(discovery_error(id).to_string()) },
    }
}

async fn discover_openrouter() -> Discovered {
    if providers::env_key("openrouter").is_none() {
        return Discovered { available: false, models: Vec::new(), error: None };
    }
    match providers::fetch_models_named("openrouter", "", 2_500).await {
        Ok(models) => Discovered { available: !models.is_empty(), models, error: None },
        Err(_) => Discovered {
            available: false,
            models: Vec::new(),
            error: Some(discovery_error("openrouter").to_string()),
        },
    }
}

struct Row<'a> {
    id: &'a str,
    name: &'a str,
    available: bool,
    model: String,
    hint: &'a str,
    local_only: bool,
}

fn entry(row: Row<'_>, context: &Context, state: &State) -> Value {
    let available = row.available && (!row.local_only || context.local);
    let own = context.keys.contains_key(row.id);
    let discovery = if own {
        None
    } else {
        state.discovered.get(row.id)
    };
    let models: Vec<Value> = if let Some(key) = context.keys.get(row.id) {
        key.models
            .iter()
            .map(|model| json!({ "id": model, "name": model }))
            .collect()
    } else if available || row.local_only {
        discovery
            .map(|entry| entry.models.iter().map(|model| json!({ "id": model.id, "name": model.name })).collect())
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let mut object = Map::new();
    object.insert("id".into(), Value::String(row.id.to_string()));
    object.insert("name".into(), Value::String(row.name.to_string()));
    object.insert("available".into(), Value::Bool(available));
    object.insert("model".into(), Value::String(row.model));
    object.insert(
        "hint".into(),
        Value::String(if row.local_only && !context.local {
            "Available only from this machine.".into()
        } else {
            row.hint.to_string()
        }),
    );
    object.insert("localOnly".into(), Value::Bool(row.local_only));
    object.insert("own".into(), Value::Bool(own));
    object.insert("models".into(), Value::Array(models));
    if let Some(error) = discovery.and_then(|entry| entry.error.as_ref()) {
        object.insert("discoveryError".into(), Value::String(error.clone()));
    }
    Value::Object(object)
}

pub fn resolve_provider(
    ai: &Ai,
    provider: Option<&str>,
    model: Option<&str>,
    context: &Context,
) -> Result<ResolvedProvider> {
    let status = ai.status(context);
    let default_id = status.get("provider").and_then(Value::as_str).unwrap_or("ollama").to_string();
    let wanted = provider.unwrap_or(&default_id);
    let providers = status.get("providers").and_then(Value::as_array).cloned().unwrap_or_default();
    let Some(selected) = providers.iter().find(|entry| entry.get("id").and_then(Value::as_str) == Some(wanted)) else {
        return Err(Error::bad("Unknown assistant provider"));
    };
    if selected.get("available").and_then(Value::as_bool) != Some(true) {
        let hint = selected.get("hint").and_then(Value::as_str).unwrap_or("Assistant provider is unavailable");
        return Err(Error::bad(hint));
    }
    let selected_model = selected.get("model").and_then(Value::as_str).unwrap_or("").to_string();
    let picked = model.unwrap_or(&selected_model).trim().to_string();
    if picked.chars().count() > 180 || picked.contains(['\r', '\n', '\0']) || picked.starts_with('-') {
        return Err(Error::bad("Invalid model ID"));
    }
    let terminal = matches!(wanted, "claude-code" | "codex");
    if picked.is_empty() && !terminal {
        return Err(Error::bad("Choose or enter a model ID first"));
    }
    let name = selected.get("name").and_then(Value::as_str).unwrap_or(wanted).to_string();
    let key = context.keys.get(wanted).map(|entry| entry.key.clone());
    Ok(ResolvedProvider { id: wanted.to_string(), name, model: picked, key })
}

fn validate_conversation(messages: &Value) -> Result<Vec<Value>> {
    let invalid = || Error::bad("Invalid conversation (maximum 100 messages)");
    let Some(items) = messages.as_array() else { return Err(invalid()) };
    if items.len() > 100 {
        return Err(invalid());
    }
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(object) = item.as_object() else { return Err(invalid()) };
        let Some(role) = object.get("role").and_then(Value::as_str) else { return Err(invalid()) };
        if role != "user" && role != "assistant" {
            return Err(invalid());
        }
        let Some(content) = object.get("content").and_then(Value::as_str) else { return Err(invalid()) };
        if content.chars().count() > 40_000 {
            return Err(invalid());
        }
        out.push(json!({ "role": role, "content": content }));
    }
    Ok(out)
}

fn cancelled() -> Error {
    Error::new(400, "Request cancelled")
}

fn check_cancel(cancel: &CancellationToken) -> Result<()> {
    if cancel.is_cancelled() { Err(cancelled()) } else { Ok(()) }
}

async fn emit(out: &mpsc::Sender<Value>, payload: Value) -> Result<()> {
    out.send(payload).await.map_err(|_| cancelled())
}

/// A tool's answer for the model. Never cut in the middle: half a JSON text helps nobody.
fn tool_text(value: &Value) -> String {
    let text = serde_json::to_string(value).unwrap_or_default();
    if text.len() <= 400_000 { text } else { r#"{"error":"The result was too long. Ask for fewer cards."}"#.into() }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// Plan an edit on the current board and save it. When somebody changes one of the same cards
/// in between, the edit is planned again on what they wrote, so that nobody's work is replaced
/// unseen. Returns the board the edit was planned on. The inner error is for the model to read.
pub async fn edit(
    app: &App,
    board_id: &str,
    origin: &str,
    plan: impl Fn(&Board) -> std::result::Result<tools::EditPlan, String>,
) -> Result<std::result::Result<(Arc<Board>, tools::EditPlan), String>> {
    for _ in 0..5 {
        let Some(doc) = app.store.board(board_id).await? else {
            return Ok(Err(format!("Board {board_id} not found")));
        };
        let mut plan = match plan(&doc) {
            Ok(plan) => plan,
            Err(error) => return Ok(Err(error)),
        };
        let touched: Vec<String> = plan.objects.iter().filter_map(|o| o.get("id")?.as_str().map(str::to_string)).chain(plan.deleted.iter().cloned()).collect();
        let seen: Map<String, Value> =
            touched.iter().filter_map(|id| Some((id.clone(), doc.objects.get(id)?.get("updatedAt").cloned().unwrap_or_else(|| json!(0))))).collect();
        plan.ops["seen"] = Value::Object(seen);
        let Some(saved) = app.store.apply_ops(board_id, plan.ops.clone(), Some(origin.to_string())).await? else {
            return Ok(Err(format!("Board {board_id} not found")));
        };
        let refused = |id: &String| ["objects", "deleted"].iter().any(|group| saved["rejected"][group].get(id).is_some());
        if !touched.iter().any(refused) {
            return Ok(Ok((doc, plan)));
        }
    }
    Ok(Err("Someone is changing this card right now. Read the board and try again.".into()))
}

/// One answer: what the person looks at, and what the model has been shown so far.
struct Session<'a> {
    app: &'a App,
    board_id: &'a str,
    look: &'a context::Look,
    /// The text of each card as the model last saw it.
    known: HashMap<String, String>,
    calls: usize,
}

fn text_of(object: &Value) -> String {
    object.get("text").and_then(Value::as_str).unwrap_or_default().to_string()
}

impl Session<'_> {
    fn learn(&mut self, doc: &Board) {
        self.known = doc.objects.iter().map(|(id, object)| (id.clone(), text_of(object))).collect();
    }

    /// Run one tool. Returns what the model reads, and the cards it changed as
    /// `{ id: { before, after } }` so that the browser can undo the whole answer.
    async fn run(&mut self, name: &str, input: &Value) -> Result<(Value, Value)> {
        self.calls += 1;
        let refuse = |error: String| Ok((json!({ "error": error }), Value::Null));
        if self.calls > 80 {
            return refuse("This answer has changed enough. Tell the person what is done and what is left.".into());
        }
        if self.look.teach && name != "read_board" {
            return refuse("Tutor mode is read-only. Answer in chat.".into());
        }
        if let Some(error) = tools::validate(name, input) {
            return refuse(error);
        }
        if name == "read_board" {
            let Some(doc) = self.app.store.board(self.board_id).await? else {
                return refuse(format!("Board {} not found", self.board_id));
            };
            self.learn(&doc);
            let only = input.get("objectIds").and_then(Value::as_array).map(|ids| ids.iter().filter_map(Value::as_str).map(str::to_string).collect());
            let text = context::outline(&doc, self.look, only.as_ref(), 40_000);
            return Ok((json!({ "board": format!("<board>\n{text}\n</board>"), "handwrittenStrokes": doc.strokes.len() }), Value::Null));
        }
        // New text for a card is only right for the text the model read.
        let updates = input.get("updates").and_then(Value::as_array).cloned().unwrap_or_else(|| vec![input.clone()]);
        let rewritten: Vec<(String, Option<String>)> = updates
            .iter()
            .filter(|update| name.starts_with("update_object") && update.get("text").is_some())
            .filter_map(|update| update.get("objectId")?.as_str())
            .map(|id| (id.to_string(), self.known.get(id).cloned()))
            .collect();
        let look = self.look;
        let outcome = edit(self.app, self.board_id, "ai", |doc| {
            for (id, known) in &rewritten {
                if let Some(current) = doc.objects.get(id).filter(|o| o["type"] != "comment") && known.as_ref() != Some(&text_of(current)) {
                    return Err(format!("Someone changed {id} since you read it, so nothing was replaced. It now says:\n{}", text_of(current)));
                }
            }
            context::plan(doc, name, input, "assistant", look, false)
        })
        .await?;
        let (doc, plan) = match outcome {
            Ok(done) => done,
            Err(error) => {
                if !rewritten.is_empty() && let Some(doc) = self.app.store.board(self.board_id).await? {
                    self.learn(&doc);
                }
                return refuse(error);
            }
        };
        for object in &plan.objects {
            self.known.insert(object["id"].as_str().unwrap_or_default().to_string(), text_of(object));
        }
        Ok((context::outcome(&plan), changes(&doc, &plan)))
    }
}

/// The cards an edit touched as `{ id: { before, after, at } }`, enough to take it back.
pub fn changes(doc: &Board, plan: &tools::EditPlan) -> Value {
    let before = |id: &str| doc.objects.get(id).map_or(Value::Null, |object| object.as_ref().clone());
    let mut changes = Map::new();
    for object in &plan.objects {
        let id = object["id"].as_str().unwrap_or_default();
        changes.insert(id.to_string(), json!({ "before": before(id), "after": object }));
    }
    for id in &plan.deleted {
        changes.insert(id.clone(), json!({ "before": before(id), "after": null, "at": plan.ops["deleted"][id] }));
    }
    Value::Object(changes)
}

fn cli_arguments(input: &Value) -> String {
    match input {
        Value::String(text) => text.clone(),
        Value::Null | Value::Number(_) | Value::Bool(_) => input.to_string(),
        _ => "[object Object]".into(),
    }
}

fn tool_event(name: &str, input: Option<&Value>, output: &Value, changes: Value) -> Value {
    let mut event = Map::new();
    event.insert("type".into(), Value::String("tool".into()));
    event.insert("name".into(), Value::String(name.to_string()));
    if let Some(input) = input {
        event.insert("input".into(), input.clone());
    }
    event.insert("output".into(), output.clone());
    if !changes.is_null() {
        event.insert("changes".into(), changes);
    }
    Value::Object(event)
}

/// Put the picture on the person's latest message, in the form this provider takes.
fn attach(message: &mut Value, provider: &str, picture: &context::Picture) {
    let text = message.get("content").cloned().unwrap_or_default();
    match provider {
        "anthropic" => {
            message["content"] = json!([
                { "type": "image", "source": { "type": "base64", "media_type": picture.media_type, "data": picture.data } },
                { "type": "text", "text": text }
            ]);
        }
        "ollama" => message["images"] = json!([picture.data]),
        // Handed over separately, see cli_turn.
        "codex" | "claude-code" => {}
        _ => {
            let url = format!("data:{};base64,{}", picture.media_type, picture.data);
            message["content"] = json!([{ "type": "text", "text": text }, { "type": "image_url", "image_url": { "url": url } }]);
        }
    }
}

const TOO_LONG: &str = "The answer was cut off because it got too long. Ask for the rest, or for one part at a time.";

/// Each value sent on `out` becomes one NDJSON line. Edits go through app.store.
pub async fn chat(app: &App, request: ChatRequest, out: mpsc::Sender<Value>, cancel: CancellationToken) -> Result<()> {
    let selected = resolve_provider(&app.ai, request.provider.as_deref(), request.model.as_deref(), &request.context)?;
    let convo = validate_conversation(&request.messages)?;
    let failed = match answer(app, &selected, &convo, &request.board_id, &request.look, &out, &cancel).await {
        // Not every model takes pictures. Its answer to the words alone is better than none.
        Err(error) if request.look.picture.is_some() && context::picture_refused(&error.message) => {
            let blind = context::Look { picture: None, ..request.look.clone() };
            let second = answer(app, &selected, &convo, &request.board_id, &blind, &out, &cancel).await;
            if second.is_ok() {
                emit(&out, json!({ "type": "note", "text": "This model cannot look at pictures, so it answered without seeing handwriting or images." })).await?;
            }
            second
        }
        result => result,
    };
    failed.map_err(|error| Error { message: context::explain(&error.message, &selected.name), ..error })
}

async fn answer(
    app: &App,
    selected: &ResolvedProvider,
    convo: &[Value],
    board_id: &str,
    look: &context::Look,
    out: &mpsc::Sender<Value>,
    cancel: &CancellationToken,
) -> Result<()> {
    let Some(doc) = app.store.board(board_id).await? else {
        return Err(Error::bad(format!("Board {board_id} not found")));
    };
    let mut session = Session { app, board_id, look, known: HashMap::new(), calls: 0 };
    session.learn(&doc);
    let system_text = context::system_text(look);
    // Models on this computer read far less at once, and forget the start when it is too much.
    let board_text = context::board_text(&doc, look, if selected.id == "ollama" { 24_000 } else { 60_000 });
    let mut tools = tools::ai_tools();
    if look.read {
        // Reading handwriting changes nothing and needs nothing from the board. A terminal
        // program's reply schema cannot be empty, so it keeps the one tool that only reads.
        tools.retain(|tool| matches!(selected.id.as_str(), "codex" | "claude-code") && tool["name"] == "read_board");
    } else if look.teach {
        tools.retain(|tool| tool["name"] == "read_board");
    }
    let mut history: Vec<Value> = convo.to_vec();
    if let Some(picture) = &look.picture
        && let Some(latest) = history.iter_mut().rev().find(|message| message["role"] == "user")
    {
        attach(latest, &selected.id, picture);
    }
    if selected.id == "anthropic" {
        return answer_anthropic(session, selected, history, &system_text, &board_text, &tools, out, cancel).await;
    }

    let instruction = format!("{system_text}\n\n{board_text}");
    let terminal = matches!(selected.id.as_str(), "codex" | "claude-code");
    if !terminal {
        history.insert(0, json!({ "role": "system", "content": instruction }));
    }
    for turn in 0..TURNS {
        check_cancel(cancel)?;
        emit(out, json!({ "type": "status", "text": format!("Waiting for {}…", selected.name) })).await?;
        let calls: Vec<Call> = if terminal {
            let Some(target) = app.ai.cli_target(&selected.id) else {
                return Err(Error::new(400, "Terminal assistant is not installed"));
            };
            let messages = Value::Array(history.clone());
            let result = cli::cli_turn(&target, &selected.id, &selected.model, &instruction, &messages, &tools, look.picture.as_ref(), cancel).await?;
            if !result.reply.is_empty() {
                emit(out, json!({ "type": "text", "text": format!("{}\n\n", result.reply.trim_end()) })).await?;
            }
            let data_text = serde_json::to_string(&result.data).map_err(|error| Error::internal(error.to_string()))?;
            history.push(json!({ "role": "assistant", "content": data_text }));
            let call = |(index, action): (usize, &cli::CliAction)| Call { id: format!("call_{turn}_{index}"), name: action.name.clone(), arguments: cli_arguments(&action.input) };
            result.actions.iter().enumerate().map(call).collect()
        } else {
            let messages = Value::Array(history.clone());
            let result = providers::api_turn(&selected.id, &selected.model, &messages, &tools, cancel, selected.key.as_deref()).await?;
            if !result.content.is_empty() {
                emit(out, json!({ "type": "text", "text": format!("{}\n\n", result.content.trim_end()) })).await?;
            }
            history.push(result.message);
            result.calls
        };
        if calls.is_empty() {
            return emit(out, json!({ "type": "done" })).await;
        }
        if calls.len() > 24 {
            return Err(Error::bad("Too many board actions in one turn"));
        }
        for call in calls {
            check_cancel(cancel)?;
            let parsed = serde_json::from_str::<Value>(&call.arguments).ok();
            let (output, changes) = match &parsed {
                Some(input) => session.run(&call.name, input).await?,
                None => (json!({ "error": "Tool arguments must be valid JSON" }), Value::Null),
            };
            emit(out, tool_event(&call.name, parsed.as_ref(), &output, changes)).await?;
            let content = tool_text(&output);
            history.push(if terminal {
                json!({ "role": "user", "content": format!("Result of {}: {}", call.name, content) })
            } else {
                json!({ "role": "tool", "tool_call_id": call.id, "tool_name": call.name, "content": content })
            });
        }
    }
    emit(out, json!({ "type": "error", "error": STOPPED })).await
}

const TURNS: usize = 12;
const STOPPED: &str = "Stopped after 12 rounds of changes. Say “go on” to continue.";

#[allow(clippy::too_many_arguments)]
async fn answer_anthropic(
    mut session: Session<'_>,
    selected: &ResolvedProvider,
    mut history: Vec<Value>,
    system_text: &str,
    board_text: &str,
    tools: &[Value],
    out: &mpsc::Sender<Value>,
    cancel: &CancellationToken,
) -> Result<()> {
    let system = json!([{ "type": "text", "text": system_text }, { "type": "text", "text": board_text }]);
    for turn in 0..TURNS {
        check_cancel(cancel)?;
        if turn > 0 {
            emit(out, json!({ "type": "text", "text": "\n\n" })).await?;
        }
        let messages = Value::Array(history.clone());
        let result = providers::anthropic_turn(&selected.model, &system, tools, &messages, out, cancel, selected.key.as_deref()).await?;
        match result.stop_reason.as_deref() {
            Some("refusal") => return emit(out, json!({ "type": "error", "error": "The model declined this request." })).await,
            Some("max_tokens") => return emit(out, json!({ "type": "error", "error": TOO_LONG })).await,
            Some("tool_use") => {}
            _ => return emit(out, json!({ "type": "done" })).await,
        }
        let mut tool_results = Vec::new();
        for block in result.content.iter().filter(|block| block["type"] == "tool_use") {
            check_cancel(cancel)?;
            let name = block.get("name").and_then(Value::as_str).unwrap_or("");
            let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
            let broken = block.get("id").and_then(Value::as_str).is_some_and(|id| result.malformed.iter().any(|bad| bad == id));
            let (output, changes) = if broken { (json!({ "error": "Tool input must be valid JSON" }), Value::Null) } else { session.run(name, &input).await? };
            emit(out, tool_event(name, Some(&input), &output, changes)).await?;
            tool_results.push(json!({
                "type": "tool_result",
                "tool_use_id": block.get("id").cloned().unwrap_or(Value::Null),
                "content": tool_text(&output),
                "is_error": output.get("error").is_some_and(truthy)
            }));
        }
        history.push(json!({ "role": "assistant", "content": result.content }));
        history.push(json!({ "role": "user", "content": tool_results }));
    }
    emit(out, json!({ "type": "error", "error": STOPPED })).await
}
