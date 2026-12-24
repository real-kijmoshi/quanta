use quanta::ai::cli::cli_schema;
use quanta::ai::providers::ModelInfo;
use quanta::ai::tools::{
    EditPlan, LAYOUTS, ai_tools, layout_positions, mcp_tools, next_slot, plan_add_cards,
    plan_add_object, plan_connect_cards, plan_delete_object, plan_set_color, plan_update_object,
    validate, validate_mcp_args,
};
use quanta::ai::{Ai, Context, resolve_provider};
use quanta::connections::ProviderKey;
use quanta::model::Board;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use indexmap::IndexMap;

fn board(objects: Vec<(&str, Value)>) -> Board {
    let mut map = IndexMap::new();
    for (id, mut object) in objects {
        if object.get("id").is_none() {
            object["id"] = json!(id);
        }
        map.insert(id.to_string(), Arc::new(object));
    }
    Board {
        id: "b_test".into(),
        name: "Test board".into(),
        folder_id: None,
        rev: 1,
        created_at: 0.0,
        updated_at: 0.0,
        settings: Map::new(),
        objects: map,
        strokes: IndexMap::new(),
        deleted: IndexMap::new(),
        extra: Map::new(),
    }
}

#[test]
fn old_ai_tool_definitions_are_preserved() {
    let tools = ai_tools();
    let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
    assert_eq!(
        names,
        vec![
            "add_object",
            "update_object",
            "update_objects",
            "delete_object",
            "connect_cards",
            "set_color",
            "add_cards",
            "arrange_cards",
            "read_board"
        ]
    );
    let add = tools.iter().find(|t| t["name"] == "add_object").unwrap();
    assert_eq!(add["input_schema"]["required"], json!(["type", "text"]));
    assert_eq!(
        add["input_schema"]["properties"]["type"]["enum"],
        json!(["note", "text", "code", "math", "plot", "shape", "frame", "kanban", "table"])
    );
    assert!(add["description"].as_str().unwrap().starts_with("Add an object to the board"));
    assert_eq!(add["input_schema"]["properties"]["color"]["enum"], json!(["yellow", "blue", "green", "pink", "purple", "plain"]));
}

#[test]
fn mcp_tool_definitions_match_reference() {
    let tools = mcp_tools();
    let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
    assert_eq!(
        names,
        [
            "list_boards", "read_board", "create_board", "search_boards", "undo_last_change", "add_object", "update_object",
            "update_objects", "delete_object", "connect_cards", "set_color", "add_cards", "arrange_cards", "get_selection"
        ]
    );
    let list = &tools[0];
    assert_eq!(list["title"], "List boards");
    assert_eq!(list["description"], "List every board and folder in this Quanta workspace, newest first.");
    assert_eq!(list["inputSchema"], json!({"type":"object","properties":{},"$schema":"http://json-schema.org/draft-07/schema#"}));
    assert_eq!(list["annotations"], json!({"readOnlyHint":true,"openWorldHint":false}));
    assert_eq!(list["execution"], json!({"taskSupport":"forbidden"}));

    let add = tools.iter().find(|t| t["name"] == "add_object").unwrap();
    assert_eq!(add["title"], "Add board object");
    assert_eq!(add["annotations"], json!({"destructiveHint":false,"openWorldHint":false}));
    assert_eq!(add["inputSchema"]["required"], json!(["type"]));
    assert_eq!(add["inputSchema"]["additionalProperties"], false);
    assert_eq!(add["inputSchema"]["properties"]["text"], json!({"type":"string","maxLength":20000}));
    assert_eq!(add["inputSchema"]["properties"]["w"], json!({"type":"number","minimum":24,"maximum":4000}));

    let create = tools.iter().find(|t| t["name"] == "create_board").unwrap();
    assert_eq!(create["inputSchema"]["required"], json!(["name"]));
    assert_eq!(create["inputSchema"]["properties"]["name"], json!({"type":"string","minLength":1,"maxLength":120}));

    let delete = tools.iter().find(|t| t["name"] == "delete_object").unwrap();
    assert_eq!(delete["annotations"], json!({"destructiveHint":true,"openWorldHint":false}));

    let search = tools.iter().find(|t| t["name"] == "search_boards").unwrap();
    assert_eq!(search["annotations"], json!({"readOnlyHint":true,"openWorldHint":false}));
    assert_eq!(search["inputSchema"]["required"], json!(["query"]));

    for tool in &tools[7..] {
        assert!(tool["title"].is_string());
        assert!(tool["description"].is_string());
        assert_eq!(tool["execution"]["taskSupport"], "forbidden");
        assert!(tool["inputSchema"]["type"] == "object");
    }
}

#[test]
fn ai_validation_rejects_bad_input_for_old_and_new_tools() {
    assert_eq!(validate("add_object", &json!({"type":"note","text":"x","w":-1})), Some("\"w\" must be between 24 and 4000".into()));
    assert!(validate("add_object", &json!({"type":"note","text":"x","props":{"injected":true}})).unwrap().starts_with("Unknown field \"props\""));
    assert_eq!(validate("update_object", &json!({"objectId":"x","x":"NaN"})), Some("\"x\" must be a finite number".into()));
    assert_eq!(validate("add_object", &json!({"type":"note","text":"x","color":"neon"})), Some("\"color\" must be one of yellow, blue, green, pink, purple, plain".into()));
    assert_eq!(validate("add_object", &json!({"type":"note","text":"a".repeat(20001)})), Some("\"text\" is too long".into()));
    assert!(validate("connect_cards", &json!({"from":"a"})).unwrap().contains("Missing required field \"to\""));
    assert!(validate("connect_cards", &json!({"from":"a","to":"b"})).is_none());
    assert!(validate("set_color", &json!({"objectId":"a","color":"blue"})).is_none());
    assert!(validate("add_cards", &json!({"cards":[]})).is_some());
    assert!(validate("add_cards", &json!({"cards":[{"type":"note","text":"a"},{"type":"code","text":"b"}],"layout":"row"})).is_none());
    assert!(validate("add_cards", &json!({"cards":[{"type":"note"}],"layout":"spiral"})).is_some());

    assert!(validate_mcp_args("add_object", &json!({"type":"note","extra":"never ignored"})).is_err());
    assert!(validate_mcp_args("update_objects", &json!({"updates":[{"objectId":"a","colour":"blue"}]})).unwrap_err().contains("colour"));
    assert!(validate_mcp_args("connect_cards", &json!({"from":"a"})).is_err());
}

#[test]
fn slots_and_ops_are_pure() {
    let empty = Board {
        id: "b".into(), name: "B".into(), folder_id: None, rev: 1, created_at: 0.0, updated_at: 0.0,
        settings: Map::new(), objects: IndexMap::new(), strokes: IndexMap::new(), deleted: IndexMap::new(), extra: Map::new(),
    };
    assert_eq!(next_slot(&empty.objects), (120.0, 120.0));
    let doc = board(vec![
        ("a", json!({"type":"note","x":100,"y":80,"w":220,"h":170})),
        ("f", json!({"type":"frame","x":1000,"y":0,"w":900,"h":600})),
    ]);
    assert_eq!(next_slot(&doc.objects), (380.0, 80.0));

    let plan: EditPlan = plan_add_object(&doc, &json!({"type":"note","text":"hi","color":"blue","lang":"python"}), "assistant").unwrap();
    let object = &plan.objects[0];
    assert_eq!(object["x"], 380);
    assert_eq!(object["y"], 80);
    assert_eq!(object["author"], "assistant");
    assert_eq!(object["props"], json!({"lang":"python","color":"blue"}));
    assert!(plan.ops["objects"].get(object["id"].as_str().unwrap()).is_some());

    let updated = plan_update_object(&doc, &json!({"objectId":"a","text":"new","x":12.6,"w":300}), 500).unwrap();
    assert_eq!(updated.objects[0]["text"], "new");
    assert_eq!(updated.objects[0]["x"], 13);
    assert_eq!(updated.objects[0]["w"], 300);
    assert_eq!(updated.objects[0]["updatedAt"], 500);
    assert_eq!(updated.objects[0]["y"], 80);

    let deleted = plan_delete_object(&doc, &json!({"objectId":"a"}), 700).unwrap();
    assert_eq!(deleted.ops["deleted"]["a"], 700);

    let colored = plan_set_color(&doc, &json!({"objectId":"a","color":"green"}), 800).unwrap();
    assert_eq!(colored.objects[0]["props"]["color"], "green");
    assert!(colored.objects[0]["props"].get("flip").is_none());

    let connected = plan_connect_cards(&doc, &json!({"from":"a","to":"b","color":"pink"}), "assistant");
    let doc2 = board(vec![
        ("a", json!({"type":"note","x":0,"y":0,"w":200,"h":100})),
        ("b", json!({"type":"note","x":600,"y":200,"w":200,"h":100})),
    ]);
    let arrow = plan_connect_cards(&doc2, &json!({"from":"a","to":"b","color":"pink"}), "assistant").unwrap();
    assert!(connected.is_err());
    let object = &arrow.objects[0];
    assert_eq!(object["type"], "arrow");
    assert_eq!(object["props"]["from"], "a");
    assert_eq!(object["props"]["to"], "b");
    assert_eq!(object["props"]["color"], "pink");
    assert_eq!(object["props"]["flip"], json!({"x":false,"y":false}));
    assert_eq!(object["author"], "assistant");
}

#[test]
fn multiple_cards_layout_without_overlapping() {
    let doc = board(vec![]);
    let cards = json!({
        "cards": [
            {"type":"note","text":"one","w":220,"h":170},
            {"type":"code","text":"two","w":480,"h":260},
            {"type":"note","text":"three","w":220,"h":170},
            {"type":"text","text":"four","w":300,"h":90},
            {"type":"plot","text":"five","w":460,"h":340}
        ],
        "layout": "grid"
    });
    let plan = plan_add_cards(&doc, &cards, "agent").unwrap();
    assert_eq!(plan.objects.len(), 5);
    for layout in LAYOUTS {
        let positions = layout_positions(cards["cards"].as_array().unwrap(), layout, (120.0, 120.0), 60.0).unwrap();
        for i in 0..positions.len() {
            let wi = f64::from(plan.objects[i]["w"].as_i64().unwrap() as i32);
            let hi = f64::from(plan.objects[i]["h"].as_i64().unwrap() as i32);
            for j in (i + 1)..positions.len() {
                let wj = f64::from(plan.objects[j]["w"].as_i64().unwrap() as i32);
                let hj = f64::from(plan.objects[j]["h"].as_i64().unwrap() as i32);
                let overlap = positions[i].0 < positions[j].0 + wj
                    && positions[j].0 < positions[i].0 + wi
                    && positions[i].1 < positions[j].1 + hj
                    && positions[j].1 < positions[i].1 + hi;
                assert!(!overlap, "{layout} overlaps {i} and {j}");
            }
        }
    }
    let tree = json!({
        "cards": [
            {"type":"note","text":"root","w":200,"h":100},
            {"type":"note","text":"left","parent":0,"w":200,"h":100},
            {"type":"note","text":"right","parent":0,"w":200,"h":100},
            {"type":"note","text":"grandchild","parent":1,"w":200,"h":100}
        ],
        "layout": "tree"
    });
    let tree_plan = plan_add_cards(&doc, &tree, "agent").unwrap();
    assert_eq!(tree_plan.objects.len(), 4);
    assert!(tree_plan.objects[3]["y"].as_i64().unwrap() > tree_plan.objects[1]["y"].as_i64().unwrap());
    let bad_parent = json!({"cards":[{"type":"note"},{"type":"note","parent":5}],"layout":"tree"});
    assert!(plan_add_cards(&doc, &bad_parent, "agent").is_err());
}

#[test]
fn resolve_provider_rules_and_key_redaction() {
    let ai = Ai::new();
    let mut keys = HashMap::new();
    keys.insert("openai".to_string(), ProviderKey { key: "sk-secret-value-1234".into(), models: vec!["gpt-4o".into()] });
    let context = Context { local: false, keys, shared: false };
    let debug = format!("{context:?}");
    assert!(!debug.contains("sk-secret-value-1234"), "{debug}");
    assert!(debug.contains("openai"));

    let status = ai.status(&context);
    assert_eq!(status["providers"].as_array().unwrap().len(), 7);
    let openai = status["providers"].as_array().unwrap().iter().find(|p| p["id"] == "openai").unwrap();
    assert_eq!(openai["available"], true);
    assert_eq!(openai["own"], true);
    assert_eq!(openai["model"], "gpt-4o");
    assert_eq!(openai["models"], json!([{"id":"gpt-4o","name":"gpt-4o"}]));
    assert_eq!(openai["hint"], "Add your own API key in Workspace settings → Your assistants.");
    assert!(!status.to_string().contains("sk-secret-value-1234"));

    let resolved = resolve_provider(&ai, Some("openai"), None, &context).unwrap();
    assert_eq!(resolved.model, "gpt-4o");
    assert!(!format!("{resolved:?}").contains("sk-secret-value-1234"));
    assert_eq!(resolve_provider(&ai, Some("unknown"), None, &context).unwrap_err().message, "Unknown assistant provider");
    assert_eq!(resolve_provider(&ai, Some("openai"), Some("--bad"), &context).unwrap_err().message, "Invalid model ID");
    assert!(resolve_provider(&ai, Some("openai"), Some(&"x".repeat(181)), &context).is_err());
    let codex = resolve_provider(&ai, Some("codex"), None, &context).unwrap_err();
    assert_eq!(codex.message, "Available only from this machine.");

    let empty_key = Context {
        local: true,
        keys: HashMap::from([("openai".to_string(), ProviderKey { key: "sk-x".into(), models: vec![] })]),
        shared: false,
    };
    assert_eq!(resolve_provider(&ai, Some("openai"), None, &empty_key).unwrap_err().message, "Choose or enter a model ID first");
}

#[test]
fn cli_schema_includes_extended_tools() {
    let schema = cli_schema();
    let names = schema["properties"]["actions"]["items"]["properties"]["name"]["enum"].as_array().unwrap();
    for name in ["add_object", "update_object", "delete_object", "read_board", "connect_cards", "set_color", "add_cards"] {
        assert!(names.iter().any(|n| n == name), "missing {name}");
    }
    assert_eq!(schema["properties"]["actions"]["maxItems"], 24);
}

#[test]
fn model_info_is_plain() {
    let info = ModelInfo { id: "a".into(), name: "A".into() };
    assert_eq!(info.id, "a");
}

#[test]
fn a_comment_written_back_as_read_gets_no_reply() {
    let thread = json!([{ "author": "Ana", "text": "Why blue?", "at": 1 }, { "author": "Ben", "text": "It stands out", "at": 2 }]);
    let doc = board(vec![("c1", json!({ "type": "comment", "x": 0, "y": 0, "w": 32, "h": 32, "props": { "thread": thread } }))]);
    let messages = |text: &str| {
        let plan = plan_update_object(&doc, &json!({ "objectId": "c1", "text": text }), 10).unwrap();
        plan.objects.first().map_or(2, |o| o["props"]["thread"].as_array().unwrap().len())
    };
    assert_eq!(messages("Ana: Why blue?\nBen: It stands out"), 2);
    assert_eq!(messages("I agree"), 3);
}
