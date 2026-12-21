//! Who may see and change what: folder invitations, single-board links, view-only
//! guests, and the input limits. Covers tests/folders-test.mjs plus the 1.0 rules.
use quanta::{
    access::{self, access_for_parts},
    auth::Auth,
    config::Config,
    model::{Access, Index, RequestInfo},
    store::{NewBoard, NewInvitation, Store},
    validation,
};
use serde_json::{Value, json};
use std::path::Path;

fn config(dir: &Path) -> Config {
    Config {
        port: 4173,
        host: "127.0.0.1".into(),
        host_fixed: false,
        data: dir.to_path_buf(),
        home: dir.to_path_buf(),
        hosted: false,
        public_url: String::new(),
        owner_token: Some("o".repeat(43)),
        allowed_hosts: vec![],
        tunnel_url: None,
        remote_run: false,
        run_file: None,
        can_remember: false,
        start_tunnel: false,
    }
}

struct World {
    _dir: tempfile::TempDir,
    store: Store,
    research: String,
    nested: String,
    private: String,
    plan: String,
    sibling: String,
    results: String,
    secret: String,
    loose: String,
}

async fn world() -> World {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).await.unwrap();
    let id = |value: Value| value["id"].as_str().unwrap().to_string();
    let research = id(store.create_folder("Research", None).await.unwrap());
    let nested = id(store.create_folder("Experiments", Some(&research)).await.unwrap());
    let private = id(store.create_folder("Private", None).await.unwrap());
    let board = |name: &str, folder: Option<&String>| NewBoard { name: Some(name.into()), folder_id: folder.cloned(), ..NewBoard::default() };
    let plan = store.create_board(board("Plan", Some(&research))).await.unwrap().id.clone();
    let sibling = store.create_board(board("Sibling", Some(&research))).await.unwrap().id.clone();
    let results = store.create_board(board("Results", Some(&nested))).await.unwrap().id.clone();
    let secret = store.create_board(board("Secret plan", Some(&private))).await.unwrap().id.clone();
    let loose = store.create_board(board("Loose", None)).await.unwrap().id.clone();
    store.set_link(&plan, &results, true).await.unwrap();
    store.set_link(&plan, &secret, true).await.unwrap();
    store.set_link(&plan, &sibling, true).await.unwrap();
    World { _dir: dir, store, research, nested, private, plan, sibling, results, secret, loose }
}

fn guest(world: &World, token: &str) -> Access {
    access::invitation_access(&world.store.index(), token).expect("token opens")
}
fn board_ids(view: &Value) -> Vec<String> {
    let mut ids: Vec<String> = view["boards"].as_array().unwrap().iter().map(|b| b["id"].as_str().unwrap().to_string()).collect();
    ids.sort();
    ids
}
fn sorted(mut ids: Vec<&String>) -> Vec<String> {
    ids.sort();
    ids.into_iter().cloned().collect()
}

// ---------------------------------------------------------- folder invitations

#[tokio::test]
async fn folder_invitations_scope_a_guest_to_that_folder_and_below() {
    let w = world().await;
    let alice = w.store.create_invitation(&w.research, NewInvitation { name: "Alice".into(), ..NewInvitation::default() }).await.unwrap();
    let nested = w.store.create_invitation(&w.nested, NewInvitation { name: "Researcher".into(), ..NewInvitation::default() }).await.unwrap();
    let scope = guest(&w, alice["token"].as_str().unwrap());
    assert!(!scope.owner && !scope.read_only);
    assert_eq!(scope.folder_id.as_deref(), Some(w.research.as_str()));
    assert_eq!(scope.name.as_deref(), Some("Alice"));
    assert_eq!(scope.invitation_id.as_deref(), alice["id"].as_str());
    let index = w.store.index();
    let view = access::visible_workspace(&index, &scope);
    assert_eq!(board_ids(&view), sorted(vec![&w.plan, &w.sibling, &w.results]));
    assert_eq!(view["links"].as_array().unwrap().len(), 2, "links to boards the guest cannot see are omitted");
    assert!(!view.to_string().contains("hash") && !view.to_string().contains("invitations"));
    assert!(!view.to_string().contains("Secret plan") && !view.to_string().contains("Private"));
    assert_eq!(view["access"]["owner"], false);
    assert!(view["access"].get("readOnly").is_none(), "an editor's access has no readOnly flag");
    assert!(access::can_board(&index, &scope, &w.results) && !access::can_board(&index, &scope, &w.secret));
    assert!(!access::can_board(&index, &scope, &w.loose), "a board filed nowhere is not inside the folder");
    assert!(!access::can_folder(&index, &scope, None), "only the owner may use the top level");
    assert_eq!(access::require_board(&index, &scope, &w.secret).unwrap_err().message, "Board access denied");
    assert_eq!(access::require_folder(&index, &scope, Some(&w.private)).unwrap_err().message, "Folder access denied");
    assert_eq!(access::require_owner(&scope).unwrap_err().status, 403);
    // A subfolder invitation never reaches the parent and shows the subfolder as the top.
    let inner = guest(&w, nested["token"].as_str().unwrap());
    let inner_view = access::visible_workspace(&index, &inner);
    assert_eq!(board_ids(&inner_view), vec![w.results.clone()]);
    assert_eq!(inner_view["folders"][0]["parentId"], Value::Null);
    assert_eq!(inner_view["folders"].as_array().unwrap().len(), 1);
    // The owner sees everything, and still never sees a hash.
    let owner_view = access::visible_workspace(&index, &Access::owner());
    assert_eq!(owner_view["boards"].as_array().unwrap().len(), 6, "five boards plus the welcome board");
    assert!(!owner_view.to_string().contains("hash"));
    assert_eq!(owner_view["folders"].as_array().unwrap().iter().find(|f| f["id"] == w.research.as_str()).unwrap()["sharedWith"], 1);
    assert!(access::can_folder(&index, &Access::owner(), None));
}

#[tokio::test]
async fn bad_tokens_are_refused_with_the_0_14_text() {
    let w = world().await;
    let index = w.store.index();
    let expected = "Open a valid folder invitation to access this workspace";
    for token in ["", "short", &"x".repeat(43), &format!("{}!", "a".repeat(42)), &"a".repeat(44)] {
        let error = access::invitation_access(&index, token).unwrap_err();
        assert_eq!((error.status, error.message.as_str()), (403, expected), "{token}");
    }
}

#[tokio::test]
async fn a_guest_who_is_view_only_cannot_write() {
    let w = world().await;
    let view = w.store.create_invitation(&w.research, NewInvitation { name: "Reader".into(), role: Some("view".into()), ..NewInvitation::default() }).await.unwrap();
    assert_eq!(view["role"], "view");
    let scope = guest(&w, view["token"].as_str().unwrap());
    assert!(scope.read_only);
    let error = access::require_edit(&scope).unwrap_err();
    assert_eq!((error.status, error.message.as_str()), (403, "You can view this board but not change it"));
    let shown = access::visible_workspace(&w.store.index(), &scope);
    assert_eq!(shown["access"]["readOnly"], true);
    assert_eq!(board_ids(&shown).len(), 3, "reading still works");
    access::require_edit(&Access::owner()).unwrap();
    assert!(access::require_edit(&Access { owner: false, ..Access::default() }).is_ok());
    let revoked = Access { user_id: Some("u".into()), folder_ids: Some(Vec::new()), ..Access::default() };
    assert!(access::require_edit(&revoked).is_err(), "an account with every invitation revoked");
}

// ------------------------------------------------------- single-board links

#[tokio::test]
async fn a_board_link_opens_exactly_that_board_and_nothing_around_it() {
    let w = world().await;
    let link = w.store.create_board_invitation(&w.plan, NewInvitation { name: "Reviewer".into(), ..NewInvitation::default() }).await.unwrap();
    assert_eq!(link["boardId"], w.plan.as_str());
    assert_eq!(link["role"], "edit");
    assert_eq!(link["name"], "Reviewer");
    assert!(link.get("hash").is_none() && link["token"].as_str().unwrap().len() == 43);
    let scope = guest(&w, link["token"].as_str().unwrap());
    assert_eq!(scope.board_id.as_deref(), Some(w.plan.as_str()));
    assert!(scope.folder_id.is_none() && scope.folder_ids.is_none() && !scope.owner && !scope.read_only);
    assert_eq!(scope.identity(), format!("invite:{}", link["id"].as_str().unwrap()));
    let index = w.store.index();
    // The board is filed in Research next to a sibling, yet only it is visible.
    let view = access::visible_workspace(&index, &scope);
    assert_eq!(board_ids(&view), vec![w.plan.clone()]);
    assert_eq!(view["boards"][0]["folderId"], Value::Null, "the folder it is filed in is not revealed");
    assert_eq!(view["folders"], json!([]));
    assert_eq!(view["links"], json!([]), "links to sibling boards are not revealed");
    assert_eq!(view["access"]["boardId"], w.plan.as_str());
    let text = view.to_string();
    for hidden in ["Sibling", "Research", "Experiments", "Private", "Secret", "Results", "hash"] {
        assert!(!text.contains(hidden), "{hidden} leaked: {text}");
    }
    // Nothing else is reachable: not siblings, not the folder, not other folders, not the top level.
    assert!(access::can_board(&index, &scope, &w.plan));
    for other in [&w.sibling, &w.results, &w.secret, &w.loose] {
        assert!(!access::can_board(&index, &scope, other), "{other}");
        assert_eq!(access::require_board(&index, &scope, other).unwrap_err().status, 403);
    }
    for folder in [Some(w.research.as_str()), Some(w.nested.as_str()), Some(w.private.as_str()), None] {
        assert!(!access::can_folder(&index, &scope, folder), "{folder:?}");
        assert_eq!(access::require_folder(&index, &scope, folder).unwrap_err().status, 403);
    }
    assert_eq!(access::require_owner(&scope).unwrap_err().status, 403, "a link holder cannot manage anything");
    access::require_edit(&scope).unwrap();
}

#[tokio::test]
async fn a_board_link_follows_the_board_and_ends_with_it() {
    let w = world().await;
    let link = w.store.create_board_invitation(&w.plan, NewInvitation::default()).await.unwrap();
    assert_eq!(link["name"], "Guest", "the default name");
    let token = link["token"].as_str().unwrap().to_string();
    // The board can move anywhere without breaking the link.
    w.store.patch_board(&w.plan, json!({ "folderId": w.private })).await.unwrap();
    let scope = guest(&w, &token);
    assert_eq!(board_ids(&access::visible_workspace(&w.store.index(), &scope)), vec![w.plan.clone()]);
    w.store.patch_board(&w.plan, json!({ "folderId": null })).await.unwrap();
    assert!(access::can_board(&w.store.index(), &guest(&w, &token), &w.plan));
    // The link survives a restart (stored hashed in the index).
    let dir = w._dir.path().to_path_buf();
    w.store.close().await.unwrap();
    let store = Store::open(&dir).await.unwrap();
    let disk = std::fs::read_to_string(dir.join("index.json")).unwrap();
    assert!(disk.contains("\"invitations\":[") && disk.contains(link["id"].as_str().unwrap()) && !disk.contains(&token), "{disk}");
    assert!(access::invitation_access(&store.index(), &token).is_ok());
    // Revoking one link leaves the other.
    let other = store.create_board_invitation(&w.plan, NewInvitation { name: "Other".into(), role: Some("view".into()), ..NewInvitation::default() }).await.unwrap();
    assert_eq!(quanta::store::board_invitations(&store.index(), &w.plan).len(), 2);
    store.revoke_board_invitation(&w.plan, link["id"].as_str().unwrap()).await.unwrap();
    assert!(access::invitation_access(&store.index(), &token).is_err());
    assert!(access::invitation_access(&store.index(), other["token"].as_str().unwrap()).unwrap().read_only);
    // Deleting the board drops its links.
    store.delete_board(&w.plan).await.unwrap();
    assert!(access::invitation_access(&store.index(), other["token"].as_str().unwrap()).is_err());
    assert!(store.index().invitations.is_empty());
    store.close().await.unwrap();
}

#[tokio::test]
async fn board_links_have_roles_limits_and_validation() {
    let w = world().await;
    let view = w.store.create_board_invitation(&w.plan, NewInvitation { name: "Viewer".into(), role: Some("view".into()), ..NewInvitation::default() }).await.unwrap();
    assert_eq!(view["role"], "view");
    let scope = guest(&w, view["token"].as_str().unwrap());
    assert!(scope.read_only && scope.board_id.is_some());
    assert_eq!(access::visible_workspace(&w.store.index(), &scope)["access"]["readOnly"], true);
    assert_eq!(access::require_edit(&scope).unwrap_err().message, "You can view this board but not change it");
    assert_eq!(w.store.create_board_invitation("ghost", NewInvitation::default()).await.unwrap_err().status, 404);
    assert_eq!(w.store.create_board_invitation(&w.plan, NewInvitation { role: Some("owner".into()), ..NewInvitation::default() }).await.unwrap_err().status, 400);
    let mut made = 1;
    while w.store.create_board_invitation(&w.plan, NewInvitation::default()).await.is_ok() {
        made += 1;
    }
    assert_eq!(made, 100);
    // A different board's links are counted separately.
    w.store.create_board_invitation(&w.sibling, NewInvitation::default()).await.unwrap();
    assert_eq!(quanta::store::board_invitations(&w.store.index(), &w.plan).len(), 100);
    assert!(quanta::store::board_invitations(&w.store.index(), &w.plan).iter().all(|i| i.get("hash").is_none()));
    // Revoking by the wrong board id changes nothing.
    w.store.revoke_board_invitation(&w.sibling, view["id"].as_str().unwrap()).await.unwrap();
    assert!(access::invitation_access(&w.store.index(), view["token"].as_str().unwrap()).is_ok());
}

#[test]
fn a_link_to_a_vanished_board_opens_nothing() {
    // Hand-built index: the link's board is not in the list (a crash between steps).
    let index: Index = serde_json::from_value(json!({
        "folders": [], "boards": [],
        "invitations": [{ "id": "i1", "name": "Ghost", "hash": quanta::store::token_hash(&"a".repeat(43)), "createdAt": 1, "boardId": "gone" }],
    }))
    .unwrap();
    assert_eq!(access::invitation_access(&index, &"a".repeat(43)).unwrap_err().status, 403);
}

// ---------------------------------------------------- the request-level rules

fn request(host: &str, remote: &str, cookie: &str) -> RequestInfo {
    RequestInfo { method: "GET".into(), path: "/api/workspace".into(), host: host.into(), cookie: cookie.into(), remote: remote.parse().ok(), ..RequestInfo::default() }
}

#[tokio::test]
async fn requests_get_owner_guest_or_nothing() {
    let w = world().await;
    let dir = tempfile::tempdir().unwrap();
    let config = config(dir.path());
    let auth = Auth::open(&config).await.unwrap();
    let local = |cookie: &str| request("localhost:4173", "127.0.0.1", cookie);
    let ask = |request: &RequestInfo| access_for_parts(&config, &auth, request, &w.store.index());
    assert!(ask(&local("")).unwrap().owner, "this computer is the owner");
    assert!(ask(&request("127.0.0.1:1", "::ffff:127.0.0.1", "")).unwrap().owner);
    assert!(ask(&request("[::1]:80", "::1", "")).unwrap().owner);
    // Through a tunnel the Host header names another site: no inherited owner access.
    let error = ask(&request("tunnel.test", "127.0.0.1", "")).unwrap_err();
    assert_eq!((error.status, error.message.as_str()), (403, "Open a valid folder invitation to access this workspace"));
    assert!(ask(&request("localhost", "192.168.1.5", "")).is_err(), "a LAN address is not this computer");
    // The private owner link.
    let owner_cookie = format!("a=b; quanta_owner={}", "o".repeat(43));
    assert!(ask(&request("tunnel.test", "10.0.0.2", &owner_cookie)).unwrap().owner);
    assert!(ask(&request("tunnel.test", "10.0.0.2", &format!("quanta_owner={}", "p".repeat(43)))).is_err());
    assert!(access::owner_matches(&config, &"o".repeat(43)) && !access::owner_matches(&config, "") && !access::owner_matches(&config, &"o".repeat(42)));
    // A guest cookie restricts even a local request.
    let invite = w.store.create_invitation(&w.research, NewInvitation { name: "Alice".into(), ..NewInvitation::default() }).await.unwrap();
    let guest_cookie = format!("quanta_folder={}", invite["token"].as_str().unwrap());
    let scope = ask(&local(&guest_cookie)).unwrap();
    assert!(!scope.owner);
    assert_eq!(scope.folder_id.as_deref(), Some(w.research.as_str()));
    let revoked_cookie = format!("quanta_folder={}", "z".repeat(43));
    assert!(ask(&local(&revoked_cookie)).is_err());
    // A board link works through the same cookie.
    let link = w.store.create_board_invitation(&w.plan, NewInvitation::default()).await.unwrap();
    let scope = ask(&request("tunnel.test", "10.0.0.2", &format!("quanta_folder={}", link["token"].as_str().unwrap()))).unwrap();
    assert_eq!(scope.board_id.as_deref(), Some(w.plan.as_str()));
    // No owner token configured: the cookie never matches.
    let mut open = config.clone();
    open.owner_token = None;
    assert!(!access::owner_matches(&open, &"o".repeat(43)));
}

// ---------------------------------------------------------------- validation

#[test]
fn json_limits() {
    let mut deep = json!(1);
    for _ in 0..33 {
        deep = json!({ "a": deep });
    }
    assert_eq!(validation::validate_json(&deep).unwrap_err().message, "JSON nesting exceeds 32 levels");
    let mut ok = json!(1);
    for _ in 0..30 {
        ok = json!({ "a": ok });
    }
    validation::validate_json(&ok).unwrap();
    for key in ["__proto__", "prototype", "constructor"] {
        let value: Value = serde_json::from_str(&format!(r#"{{"x":[{{"{key}":1}}]}}"#)).unwrap();
        assert_eq!(validation::validate_json(&value).unwrap_err().message, "Unsafe JSON property");
    }
    let many: serde_json::Map<String, Value> = (0..11).map(|i| (format!("o{i}"), json!({ "id": format!("o{i}"), "updatedAt": 1, "x": 0, "y": 0, "w": 1, "h": 1 }))).collect();
    let ops = json!({ "objects": many });
    validation::validate_ops(&ops).unwrap();
    assert_eq!(validation::validate_ops_with(&ops, 10).unwrap_err().message, "Too many changes in one request");
    assert_eq!(validation::validate_ops(&json!({ "objects": [] })).unwrap_err().message, "objects must be an object");
    assert!(validation::validate_ops(&json!({ "objects": { "bad id": { "id": "bad id" } } })).unwrap_err().message.contains("Invalid entity id"));
    assert!(validation::validate_ops(&json!({ "objects": { "": {} } })).is_err());
    assert!(validation::validate_ops(&json!({ "objects": null, "strokes": null, "settings": null })).is_ok());
    let stroke = |points: Value| json!({ "strokes": { "s": { "id": "s", "updatedAt": 1, "size": 1, "points": points } } });
    validation::validate_ops(&stroke(json!([[0, 0], [1, 1, 0.5]]))).unwrap();
    assert!(validation::validate_ops(&stroke(json!([[0, 0, 0, 0]]))).is_err());
    assert!(validation::validate_ops(&stroke(json!([["a", 0]]))).is_err());
    assert!(validation::validate_ops(&stroke(json!("nope"))).is_err());
}

#[tokio::test]
async fn edit_access_to_one_folder_does_not_open_a_view_only_one() {
    let world = world().await;
    let index = world.store.index();
    let board_in = |folder: &str| index.boards.iter().find(|b| b.folder_id.as_deref() == Some(folder)).expect("a board there").id.clone();
    let (viewed, edited) = (board_in(&world.research), board_in(&world.private));
    let mixed = Access {
        user_id: Some("u1".into()),
        folder_ids: Some(vec![world.research.clone(), world.private.clone()]),
        view_folder_ids: Some(vec![world.research.clone()]),
        ..Access::default()
    };
    access::require_board(&index, &mixed, &viewed).unwrap();
    assert_eq!(access::require_edit_board(&index, &mixed, &viewed).unwrap_err().status, 403);
    access::require_edit_board(&index, &mixed, &edited).unwrap();
    assert!(access::require_edit_folder(&index, &mixed, Some(&world.research)).is_err());
    access::require_edit_folder(&index, &mixed, Some(&world.private)).unwrap();
    let view = access::visible_workspace(&index, &mixed);
    for row in view["boards"].as_array().unwrap() {
        assert_eq!(row["readOnly"] == true, row["folderId"] != json!(world.private), "{row}");
    }
    // The same folder granted both ways stays editable.
    let both = Access { folder_ids: Some(vec![world.research.clone(), world.research.clone()]), ..mixed };
    access::require_edit_board(&index, &both, &viewed).unwrap();
}
