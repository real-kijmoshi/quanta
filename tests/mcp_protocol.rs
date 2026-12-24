use quanta::ai::Ai;
use quanta::mcp::{handle, handle_json};
use quanta::model::Access;
use quanta::{App, AppState, auth::Auth, config::Config, connections::Connections, exec::Runtimes, http::live::Hub, store::Store};
use serde_json::{Value, json};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

/// A real app on a temporary folder. Keep the folder alive as long as the app.
async fn test_app() -> (App, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let config = Config {
        port: 4173,
        host: "127.0.0.1".into(),
        host_fixed: false,
        data: dir.path().join("data"),
        home: dir.path().join("home"),
        hosted: false,
        public_url: String::new(),
        owner_token: None,
        allowed_hosts: Vec::new(),
        tunnel_url: None,
        remote_run: false,
        run_file: None,
        can_remember: false,
        start_tunnel: false,
    };
    let app = Arc::new(AppState {
        store: Store::open(&config.data).await.unwrap(),
        auth: Auth::open(&config).await.unwrap(),
        connections: Connections::open(&config).await.unwrap(),
        ai: Ai::new(),
        exec: Runtimes::detect().await,
        live: Hub::default(),
        sharing: OnceLock::new(),
        config,
    });
    (app, dir)
}

async fn call(app: &App, access: &Access, method: &str, params: Value) -> Value {
    let mut message = json!({"jsonrpc": "2.0", "id": 1, "method": method});
    if !params.is_null() {
        message["params"] = params;
    }
    handle(app, access, message).await.unwrap()
}

async fn initialize_negotiates_versions_and_capabilities_inner() {
    let (app, _dir) = test_app().await;
    let access = Access::owner();
    for version in ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"] {
        let response = call(&app, &access, "initialize", json!({
            "protocolVersion": version,
            "capabilities": {},
            "clientInfo": {"name": "test", "version": "1"}
        }))
        .await;
        assert_eq!(response["jsonrpc"], "2.0");
        assert_eq!(response["id"], 1);
        assert_eq!(response["result"]["protocolVersion"], version);
        assert_eq!(response["result"]["serverInfo"]["name"], "quanta-whiteboard");
        assert_eq!(response["result"]["serverInfo"]["version"], quanta::VERSION);
        assert_eq!(response["result"]["capabilities"]["tools"]["listChanged"], false);
    }
    let response = call(&app, &access, "initialize", json!({"protocolVersion": "1999-01-01"})).await;
    assert_eq!(response["result"]["protocolVersion"], "2025-11-25");
    let bad = call(&app, &access, "initialize", json!({"protocolVersion": 5})).await;
    assert_eq!(bad["error"]["code"], -32602);
}

async fn ping_and_tools_list_inner() {
    let (app, _dir) = test_app().await;
    let access = Access::owner();
    let response = call(&app, &access, "ping", Value::Null).await;
    assert_eq!(response["result"], json!({}));
    let response = call(&app, &access, "tools/list", json!({})).await;
    let tools = response["result"]["tools"].as_array().unwrap();
    let names: Vec<&str> = tools.iter().map(|tool| tool["name"].as_str().unwrap()).collect();
    assert!(names.contains(&"read_board") && names.contains(&"undo_last_change"));
    let list = &tools[0];
    assert_eq!(list["title"], "List boards");
    assert_eq!(list["description"], "List every board and folder in this Quanta workspace, newest first.");
    assert_eq!(list["annotations"], json!({"readOnlyHint": true, "openWorldHint": false}));
    assert_eq!(list["inputSchema"]["type"], "object");
    let add = tools.iter().find(|tool| tool["name"] == "add_object").unwrap();
    assert_eq!(add["inputSchema"]["properties"]["type"]["enum"], json!(["note","text","code","math","plot","shape","frame","kanban","table","comment"]));
    assert_eq!(add["inputSchema"]["required"], json!(["type"]));
    assert_eq!(add["inputSchema"]["additionalProperties"], false);
    assert_eq!(add["execution"], json!({"taskSupport":"forbidden"}));
}

async fn notifications_and_batches_inner() {
    let (app, _dir) = test_app().await;
    let access = Access::owner();
    assert!(handle(&app, &access, json!({"jsonrpc": "2.0", "method": "notifications/initialized"})).await.is_none());
    assert!(handle(&app, &access, json!({"jsonrpc": "2.0", "method": "unknown/notification", "params": {}})).await.is_none());
    let only_notifications = json!([
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 1}}
    ]);
    assert!(handle(&app, &access, only_notifications).await.is_none());

    let batch = json!([
        {"jsonrpc": "2.0", "id": 1, "method": "ping"},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": "two", "method": "tools/list"}
    ]);
    let response = handle(&app, &access, batch).await.unwrap();
    let responses = response.as_array().unwrap();
    assert_eq!(responses.len(), 2);
    assert_eq!(responses[0]["id"], 1);
    assert_eq!(responses[0]["result"], json!({}));
    assert_eq!(responses[1]["id"], "two");
    assert!(responses[1]["result"]["tools"].is_array());

    let empty = handle(&app, &access, json!([])).await.unwrap();
    assert_eq!(empty["error"]["code"], -32600);
    assert_eq!(empty["id"], Value::Null);

    let mixed_invalid = handle(&app, &access, json!([{"jsonrpc": "2.0", "id": 3, "method": "ping"}, "bad"])).await.unwrap();
    let responses = mixed_invalid.as_array().unwrap();
    assert_eq!(responses.len(), 2);
    assert_eq!(responses[1]["error"]["code"], -32600);
}

async fn standard_jsonrpc_error_codes_inner() {
    let (app, _dir) = test_app().await;
    let access = Access::owner();
    let parse = handle_json(&app, &access, "{broken").await.unwrap();
    assert_eq!(parse["error"]["code"], -32700);
    assert_eq!(parse["id"], Value::Null);

    for invalid in [json!("hello"), json!({"jsonrpc": "1.0", "id": 1, "method": "ping"}), json!({"jsonrpc": "2.0", "id": 1})] {
        let response = handle(&app, &access, invalid).await.unwrap();
        assert_eq!(response["error"]["code"], -32600);
    }

    let not_found = call(&app, &access, "nope/method", json!({})).await;
    assert_eq!(not_found["error"]["code"], -32601);

    let missing_params = call(&app, &access, "tools/call", Value::Null).await;
    assert_eq!(missing_params["error"]["code"], -32602);
    let bad_params = call(&app, &access, "tools/call", json!({"name": "list_boards", "arguments": []})).await;
    assert_eq!(bad_params["error"]["code"], -32602);
    let unknown_tool = call(&app, &access, "tools/call", json!({"name": "nope", "arguments": {}})).await;
    assert_eq!(unknown_tool["error"]["code"], -32602);
    assert_eq!(unknown_tool["error"]["message"], "Tool nope not found");
    let bad_args = call(&app, &access, "tools/call", json!({"name": "add_object", "arguments": {"type": "bogus", "text": "x"}})).await;
    assert_eq!(bad_args["result"]["isError"], true, "the model reads what was wrong");
    assert!(bad_args["result"]["content"][0]["text"].as_str().unwrap().contains("must be one of note"));
    let missing_required = call(&app, &access, "tools/call", json!({"name": "connect_cards", "arguments": {"from": "a"}})).await;
    assert!(missing_required["result"]["content"][0]["text"].as_str().unwrap().contains("\"to\""));
}

async fn read_only_access_cannot_call_write_tools_inner() {
    let (app, _dir) = test_app().await;
    let access = Access { owner: false, read_only: true, ..Access::default() };
    let cases = [
        ("create_board", json!({"name": "x"})),
        ("add_object", json!({"type": "note", "text": "x"})),
        ("update_object", json!({"objectId": "a", "text": "x"})),
        ("delete_object", json!({"objectId": "a"})),
        ("connect_cards", json!({"from": "a", "to": "b"})),
        ("set_color", json!({"objectId": "a", "color": "blue"})),
        ("add_cards", json!({"cards": [{"type": "note", "text": "x"}]})),
    ];
    for (name, arguments) in cases {
        let response = call(&app, &access, "tools/call", json!({"name": name, "arguments": arguments})).await;
        let result = &response["result"];
        assert_eq!(result["isError"], true, "{name}");
        assert_eq!(result["content"][0]["text"], "You can view this board but not change it", "{name}");
    }
}

async fn tools_call_uses_store_and_respects_access_inner() {
    let (app, _dir) = test_app().await;
    let owner = Access::owner();
    let created = handle(&app, &owner, json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_board","arguments":{"name":"Agent board"}}})).await.unwrap();
    let board_id = created["result"]["structuredContent"]["id"].as_str().unwrap().to_string();

    let added = handle(&app, &owner, json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"add_object","arguments":{"boardId":board_id,"type":"note","text":"One"}}})).await.unwrap();
    let first = added["result"]["structuredContent"]["object"]["id"].as_str().unwrap().to_string();
    let added = handle(&app, &owner, json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"add_object","arguments":{"boardId":board_id,"type":"note","text":"Two"}}})).await.unwrap();
    let second = added["result"]["structuredContent"]["object"]["id"].as_str().unwrap().to_string();
    let arrow = handle(&app, &owner, json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"connect_cards","arguments":{"boardId":board_id,"from":first,"to":second}}})).await.unwrap();
    assert_eq!(arrow["result"]["structuredContent"]["object"]["props"]["from"], first);
    let colored = handle(&app, &owner, json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"set_color","arguments":{"boardId":board_id,"objectId":first,"color":"green"}}})).await.unwrap();
    assert_eq!(colored["result"]["structuredContent"]["object"]["props"]["color"], "green");
    let cards = handle(&app, &owner, json!({"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"add_cards","arguments":{"boardId":board_id,"layout":"grid","cards":[{"type":"note","text":"A"},{"type":"note","text":"B"},{"type":"note","text":"C"}]}}})).await.unwrap();
    assert_eq!(cards["result"]["structuredContent"]["objects"].as_array().unwrap().len(), 3);

    let outsider = Access { owner: false, ..Access::default() };
    let hidden = handle(&app, &outsider, json!({"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"read_board","arguments":{"boardId":board_id}}})).await.unwrap();
    let missing = handle(&app, &outsider, json!({"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"read_board","arguments":{"boardId":"b_missing"}}})).await.unwrap();
    let hidden_text = hidden["result"]["content"][0]["text"].as_str().unwrap().to_string();
    let missing_text = missing["result"]["content"][0]["text"].as_str().unwrap().to_string();
    assert_eq!(hidden["result"]["isError"], true);
    assert_eq!(hidden_text, format!("No board with id {board_id}. Use list_boards to see what exists."));
    assert_eq!(hidden_text, missing_text.replace("b_missing", &board_id));
}

#[tokio::test]
async fn initialize_negotiates_versions_and_capabilities() {
    tokio::time::timeout(Duration::from_secs(10), initialize_negotiates_versions_and_capabilities_inner())
        .await
        .expect("test timed out");
}

#[tokio::test]
async fn ping_and_tools_list() {
    tokio::time::timeout(Duration::from_secs(10), ping_and_tools_list_inner()).await.expect("test timed out");
}

#[tokio::test]
async fn notifications_and_batches() {
    tokio::time::timeout(Duration::from_secs(10), notifications_and_batches_inner()).await.expect("test timed out");
}

#[tokio::test]
async fn standard_jsonrpc_error_codes() {
    tokio::time::timeout(Duration::from_secs(10), standard_jsonrpc_error_codes_inner()).await.expect("test timed out");
}

#[tokio::test]
async fn read_only_access_cannot_call_write_tools() {
    tokio::time::timeout(Duration::from_secs(10), read_only_access_cannot_call_write_tools_inner())
        .await
        .expect("test timed out");
}

#[tokio::test]
async fn tools_call_uses_store_and_respects_access() {
    tokio::time::timeout(Duration::from_secs(20), tools_call_uses_store_and_respects_access_inner())
        .await
        .expect("test timed out");
}

/// A member who may edit one folder and only view another must not add boards to the second.
#[tokio::test]
async fn create_board_needs_edit_access_to_that_folder() {
    let (app, _dir) = test_app().await;
    let view = app.store.create_folder("View", None).await.unwrap()["id"].as_str().unwrap().to_string();
    let edit = app.store.create_folder("Edit", None).await.unwrap()["id"].as_str().unwrap().to_string();
    let member = Access {
        owner: false,
        folder_ids: Some(vec![view.clone(), edit.clone()]),
        view_folder_ids: Some(vec![view.clone()]),
        ..Access::default()
    };
    let create = |folder: String| json!({"name": "create_board", "arguments": {"name": "New", "folderId": folder}});
    let refused = call(&app, &member, "tools/call", create(view)).await;
    assert_eq!(refused["result"]["isError"], true);
    assert_eq!(app.store.index().boards.iter().filter(|b| b.name == "New").count(), 0);
    let made = call(&app, &member, "tools/call", create(edit)).await;
    assert_ne!(made["result"]["isError"], true, "{made}");
}

async fn tool(app: &App, name: &str, arguments: Value) -> Value {
    call(app, &Access::owner(), "tools/call", json!({"name": name, "arguments": arguments})).await["result"].clone()
}

fn said(result: &Value) -> &str {
    result["content"][0]["text"].as_str().unwrap()
}

async fn new_board(app: &App, name: &str) -> String {
    tool(app, "create_board", json!({"name": name})).await["structuredContent"]["id"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn clients_that_name_the_version_in_each_request_are_served() {
    let (app, _dir) = test_app().await;
    let meta = |version: &str| json!({"_meta": {"io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {}}});
    let found = call(&app, &Access::owner(), "server/discover", meta("2026-07-28")).await;
    assert_eq!(found["result"]["supportedVersions"][0], "2026-07-28");
    assert_eq!(found["result"]["resultType"], "complete");
    assert_eq!(found["result"]["cacheScope"], "public");
    assert_eq!(found["result"]["_meta"]["io.modelcontextprotocol/serverInfo"]["name"], "quanta-whiteboard");
    let list = call(&app, &Access::owner(), "tools/list", meta("2026-07-28")).await;
    assert!(list["result"]["ttlMs"].is_number() && list["result"]["tools"].is_array());
    let wrong = call(&app, &Access::owner(), "tools/list", meta("1900-01-01")).await;
    assert_eq!(wrong["error"]["code"], -32022);
    assert_eq!(wrong["error"]["data"]["requested"], "1900-01-01");
    let older = call(&app, &Access::owner(), "tools/list", json!({})).await;
    assert!(older["result"].get("resultType").is_none());
}

#[tokio::test]
async fn a_change_never_lands_on_a_board_nobody_named() {
    let (app, _dir) = test_app().await;
    let first = new_board(&app, "First").await;
    let single = app.store.index().boards.len() == 1;
    let added = tool(&app, "add_object", json!({"type": "note", "text": "x"})).await;
    assert_eq!(added["isError"] == true, !single);
    let second = new_board(&app, "Second").await;
    let unnamed = tool(&app, "add_object", json!({"type": "note", "text": "x"})).await;
    assert!(unnamed["isError"] == true && said(&unnamed).contains(&first) && said(&unnamed).contains("boardId"), "{unnamed}");
    let misspelled = tool(&app, "add_object", json!({"board": first, "type": "note", "text": "x"})).await;
    assert!(said(&misspelled).contains("Unknown field \"board\"") && said(&misspelled).contains("boardId"), "{misspelled}");
    assert!(app.store.board(&second).await.unwrap().unwrap().objects.is_empty());
}

#[tokio::test]
async fn an_agent_does_not_replace_words_it_has_not_read() {
    let (app, _dir) = test_app().await;
    let board = new_board(&app, "Shared").await;
    let id = tool(&app, "add_object", json!({"boardId": board, "type": "note", "text": "one"})).await["structuredContent"]["object"]["id"].as_str().unwrap().to_string();
    let read = tool(&app, "read_board", json!({"boardId": board})).await;
    let version = read["structuredContent"]["objects"][0]["version"].clone();
    assert!(said(&read).contains(version.as_str().unwrap()) && said(&read).contains("at=\""), "{read}");
    // A person types in between.
    let mut card = app.store.board(&board).await.unwrap().unwrap().objects[&id].as_ref().clone();
    card["text"] = json!("one, and what a person added");
    card["updatedAt"] = json!(quanta::now_ms() + 5);
    app.store.apply_ops(&board, json!({"objects": {id.clone(): card}}), None).await.unwrap();
    let refused = tool(&app, "update_object", json!({"boardId": board, "objectId": id, "text": "two", "version": version})).await;
    assert!(refused["isError"] == true && said(&refused).contains("what a person added"), "{refused}");
    let next = said(&refused).split("version ").nth(1).unwrap()[..8].to_string();
    let updated = tool(&app, "update_object", json!({"boardId": board, "objectId": id, "text": "two", "version": next})).await;
    assert_ne!(updated["isError"], true, "{updated}");
    let nothing = tool(&app, "update_object", json!({"boardId": board, "objectId": id})).await;
    assert!(said(&nothing).contains("Say what to change"));
}

#[tokio::test]
async fn kanban_tables_flowcharts_and_tidying_work_over_mcp() {
    let (app, _dir) = test_app().await;
    let board = new_board(&app, "Plan").await;
    let kanban = tool(&app, "add_object", json!({"boardId": board, "type": "kanban", "text": "## To do\n- [ ] Pack\n## Done\n- [x] Book"})).await["structuredContent"]["object"].clone();
    assert_eq!(kanban["props"]["columns"][1]["cards"][0]["done"], true);
    let changed = tool(&app, "update_object", json!({"boardId": board, "objectId": kanban["id"], "text": "To do (0/0 done)\nDone (2/2 done)\n- [x] Book\n- [x] Pack"})).await["structuredContent"]["object"].clone();
    assert_eq!(changed["props"]["columns"][1]["cards"][1]["id"], kanban["props"]["columns"][0]["cards"][0]["id"]);
    let table = tool(&app, "add_object", json!({"boardId": board, "type": "table", "text": "| Day | City |\n|---|---|\n| 1 | Rome |"})).await["structuredContent"]["object"].clone();
    assert_eq!(table["text"], "Day\tCity\n1\tRome");
    let frame = tool(&app, "add_object", json!({"boardId": board, "type": "frame", "text": "Flow", "w": 1400, "h": 900})).await["structuredContent"]["object"].clone();
    let flow = tool(&app, "add_cards", json!({"boardId": board, "frame": frame["id"], "layout": "tree", "connect": true, "cards": [
        {"type": "shape", "shape": "round", "text": "Start"}, {"type": "shape", "shape": "diamond", "text": "Rain?", "parent": 0}, {"type": "shape", "text": "Museum", "parent": 1}, {"type": "shape", "text": "Park", "parent": 1}
    ]})).await;
    let objects = flow["structuredContent"]["objects"].as_array().unwrap().clone();
    assert_eq!((objects.len(), &objects[1]["props"]["kind"]), (7, &json!("diamond")));
    let number = |o: &Value, key: &str| o[key].as_f64().unwrap();
    for card in &objects[..4] {
        assert!(number(card, "x") >= number(&frame, "x") && number(card, "x") + number(card, "w") <= number(&frame, "x") + number(&frame, "w"), "in the frame: {card}");
    }
    // Without a place, a card lands on no frame and no other card.
    let loose = tool(&app, "add_object", json!({"boardId": board, "type": "note", "text": "loose"})).await["structuredContent"]["object"].clone();
    let apart = |a: &Value, b: &Value| number(a, "x") + number(a, "w") <= number(b, "x") || number(b, "x") + number(b, "w") <= number(a, "x") || number(a, "y") + number(a, "h") <= number(b, "y") || number(b, "y") + number(b, "h") <= number(a, "y");
    for other in [&kanban, &table, &frame] {
        assert!(apart(&loose, other), "{loose} on {other}");
    }
    // Moving a card takes its arrow along, and asking for the same arrow twice gives one.
    let arrow = objects[4].clone();
    tool(&app, "update_objects", json!({"boardId": board, "updates": [{"objectId": objects[0]["id"], "x": -900, "y": -900}, {"objectId": objects[3]["id"], "color": "green"}]})).await;
    let doc = app.store.board(&board).await.unwrap().unwrap();
    let moved = &doc.objects[arrow["id"].as_str().unwrap()];
    assert!(number(moved, "x") < number(&arrow, "x") - 500.0, "{moved}");
    let count = doc.objects.len();
    tool(&app, "connect_cards", json!({"boardId": board, "from": objects[0]["id"], "to": objects[1]["id"], "text": "then"})).await;
    let doc = app.store.board(&board).await.unwrap().unwrap();
    assert_eq!((doc.objects.len(), &doc.objects[arrow["id"].as_str().unwrap()]["text"]), (count, &json!("then")));
    let ids: Vec<Value> = objects[..4].iter().map(|o| o["id"].clone()).collect();
    for layout in ["grid", "row", "column", "tree"] {
        let tidy = tool(&app, "arrange_cards", json!({"boardId": board, "objectIds": ids, "layout": layout})).await;
        let cards: Vec<Value> = tidy["structuredContent"]["objects"].as_array().unwrap().iter().filter(|o| o["type"] != "arrow").cloned().collect();
        assert_eq!(cards.len(), 4);
        for (index, card) in cards.iter().enumerate() {
            assert!(cards[index + 1..].iter().all(|other| apart(card, other)), "{layout}");
        }
    }
    let comment = tool(&app, "add_object", json!({"boardId": board, "type": "comment", "text": "Nice", "x": 0, "y": 0})).await["structuredContent"]["object"].clone();
    assert_eq!(comment["props"]["thread"][0]["text"], "Nice");
}

#[tokio::test]
async fn an_agent_can_take_back_its_changes_but_not_those_of_others() {
    let (app, _dir) = test_app().await;
    let board = new_board(&app, "Undo").await;
    let id = tool(&app, "add_object", json!({"boardId": board, "type": "note", "text": "keep me"})).await["structuredContent"]["object"]["id"].as_str().unwrap().to_string();
    tool(&app, "delete_object", json!({"boardId": board, "objectId": id})).await;
    let back = tool(&app, "undo_last_change", json!({"boardId": board})).await;
    assert_ne!(back["isError"], true, "{back}");
    assert_eq!(app.store.board(&board).await.unwrap().unwrap().objects[&id]["text"], "keep me");
    tool(&app, "update_object", json!({"boardId": board, "objectId": id, "text": "agent"})).await;
    let mut card = app.store.board(&board).await.unwrap().unwrap().objects[&id].as_ref().clone();
    card["text"] = json!("person");
    card["updatedAt"] = json!(quanta::now_ms() + 5);
    app.store.apply_ops(&board, json!({"objects": {id.clone(): card}}), None).await.unwrap();
    let kept = tool(&app, "undo_last_change", json!({"boardId": board})).await;
    assert!(kept["isError"] == true && said(&kept).contains("Somebody changed"), "{kept}");
    assert_eq!(app.store.board(&board).await.unwrap().unwrap().objects[&id]["text"], "person");
}

#[tokio::test]
async fn a_large_board_is_read_in_parts() {
    let (app, _dir) = test_app().await;
    let board = new_board(&app, "Large").await;
    for _ in 0..4 {
        let cards: Vec<Value> = (0..60).map(|i| json!({"type": "note", "text": format!("card {i} {}", "words ".repeat(60))})).collect();
        tool(&app, "add_cards", json!({"boardId": board, "layout": "grid", "cards": cards})).await;
    }
    let (mut seen, mut skip) = (std::collections::HashSet::new(), 0);
    for _ in 0..20 {
        let part = tool(&app, "read_board", json!({"boardId": board, "skip": skip})).await;
        assert!(said(&part).chars().count() < 45_000);
        let objects = part["structuredContent"]["objects"].as_array().unwrap();
        skip += objects.len();
        seen.extend(objects.iter().map(|o| o["id"].as_str().unwrap().to_string()));
        if part["structuredContent"]["more"] == 0 {
            break;
        }
        assert!(said(&part).contains(&format!("\"skip\": {skip}")));
    }
    assert_eq!((seen.len(), skip), (240, 240));
}

#[tokio::test]
async fn prompts_are_listed_and_carry_what_the_person_added() {
    let (app, _dir) = test_app().await;
    let owner = Access::owner();
    let init = call(&app, &owner, "initialize", json!({"protocolVersion": "2025-11-25", "capabilities": {}})).await;
    assert_eq!(init["result"]["capabilities"]["prompts"]["listChanged"], false);
    let list = call(&app, &owner, "prompts/list", json!({})).await;
    let names: Vec<&str> = list["result"]["prompts"].as_array().unwrap().iter().map(|p| p["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["solve_selection", "plot_selection", "check_my_work", "explain_selection"]);
    let got = call(&app, &owner, "prompts/get", json!({"name": "solve_selection", "arguments": {"note": "only the second line"}})).await;
    let text = got["result"]["messages"][0]["content"]["text"].as_str().unwrap();
    assert!(text.contains("get_selection") && text.ends_with("only the second line"), "{text}");
    let unknown = call(&app, &owner, "prompts/get", json!({"name": "nope"})).await;
    assert_eq!(unknown["error"]["code"], -32602);
}

#[tokio::test]
async fn get_selection_shows_what_the_person_selected_with_a_picture_of_their_writing() {
    let (app, _dir) = test_app().await;
    let owner = Access::owner();
    let board = new_board(&app, "Maths").await;
    let empty = tool(&app, "get_selection", json!({})).await;
    assert!(empty["isError"] == true && said(&empty).contains("Nothing is selected"), "{empty}");

    let added = tool(&app, "add_object", json!({"boardId": board, "type": "note", "text": "my homework"})).await;
    let id = added["structuredContent"]["object"]["id"].as_str().unwrap().to_string();
    quanta::selection::set(
        quanta::selection::key(&owner, &board),
        quanta::selection::parse(&json!({"boardId": board, "objectIds": [id], "strokes": 4, "picture": "data:image/png;base64,aGk=", "reading": "x + 1 = 2"})),
    );
    let got = tool(&app, "get_selection", json!({})).await;
    assert!(said(&got).contains("1 cards, 4 handwritten strokes") && said(&got).contains("my homework") && said(&got).contains("x + 1 = 2"), "{got}");
    assert_eq!(got["content"][1], json!({"type": "image", "data": "aGk=", "mimeType": "image/png"}));
    assert_eq!(got["structuredContent"]["hasPicture"], true);

    // Somebody else, or nothing selected any more.
    let other = Access { user_id: Some("somebody-else".into()), ..Access::owner() };
    let seen = handle(&app, &other, json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_selection","arguments":{"boardId": board}}})).await.unwrap();
    assert!(seen["result"]["isError"] == true, "{seen}");
    quanta::selection::set(quanta::selection::key(&owner, &board), quanta::selection::parse(&json!({"boardId": board})));
    assert!(tool(&app, "get_selection", json!({"boardId": board})).await["isError"] == true);
}
