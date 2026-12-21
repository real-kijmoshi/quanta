//! Who may see and change what. Port of server/folder-access.mjs, plus the 1.0 rules
//! for links to a single board and for view-only guests.
use crate::{App, auth::Auth, config::Config, error::{Error, Result}, model::*, store::{folder_within, token_hash}};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

fn as_json<T: serde::Serialize>(value: &T) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}

fn forbidden() -> Error {
    Error::forbidden("Open a valid folder invitation to access this workspace")
}

fn is_token(token: &str) -> bool {
    token.len() == 43 && token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Hosted mode uses accounts. Otherwise: the private owner link, then a guest
/// invitation cookie, then a request that really comes from this computer.
pub fn access_for(app: &App, request: &RequestInfo, index: &Index) -> Result<Access> {
    access_for_parts(&app.config, &app.auth, request, index)
}

/// `access_for` without the whole application state.
pub fn access_for_parts(config: &Config, auth: &Auth, request: &RequestInfo, index: &Index) -> Result<Access> {
    if config.hosted {
        return auth.access(request, index);
    }
    if request.cookie("quanta_owner").is_some_and(|value| owner_matches(config, value)) {
        return Ok(Access::owner());
    }
    if let Some(token) = request.cookie("quanta_folder").filter(|token| !token.is_empty()) {
        return invitation_access(index, token);
    }
    if request.is_local() {
        return Ok(Access::owner());
    }
    Err(forbidden())
}

pub fn owner_token_matches(app: &App, value: &str) -> bool {
    owner_matches(&app.config, value)
}

pub fn owner_matches(config: &Config, value: &str) -> bool {
    let Some(expected) = config.owner_token.as_deref() else { return false };
    let (a, b) = (Sha256::digest(value.as_bytes()), Sha256::digest(expected.as_bytes()));
    a.ct_eq(&b).into()
}

/// A guest's invitation token: a folder invitation or a link to one board.
pub fn invitation_access(index: &Index, token: &str) -> Result<Access> {
    if !is_token(token) {
        return Err(forbidden());
    }
    let hash = token_hash(token);
    // Check every stored hash, so timing does not say how close a guess was.
    let matches = |invite: &Invitation| bool::from(invite.hash.as_bytes().ct_eq(hash.as_bytes()));
    let mut found: Option<Access> = None;
    for folder in &index.folders {
        for invite in folder.invitations.iter().filter(|invite| matches(invite)) {
            found.get_or_insert_with(|| Access {
                folder_id: Some(folder.id.clone()),
                invitation_id: Some(invite.id.clone()),
                name: Some(invite.name.clone()),
                read_only: invite.role.as_deref() == Some("view"),
                ..Access::default()
            });
        }
    }
    for invite in index.invitations.iter().filter(|invite| matches(invite)) {
        let Some(board) = invite.board_id.as_deref().filter(|id| index.boards.iter().any(|b| b.id == *id)) else { continue };
        found.get_or_insert_with(|| Access {
            board_id: Some(board.to_string()),
            invitation_id: Some(invite.id.clone()),
            name: Some(invite.name.clone()),
            read_only: invite.role.as_deref() == Some("view"),
            ..Access::default()
        });
    }
    found.ok_or_else(forbidden)
}

pub fn can_folder(index: &Index, access: &Access, id: Option<&str>) -> bool {
    if access.owner {
        return true;
    }
    let roots: Vec<&str> = match &access.folder_ids {
        Some(ids) => ids.iter().map(String::as_str).collect(),
        None => access.folder_id.as_deref().into_iter().collect(),
    };
    roots.into_iter().any(|root| folder_within(index, id, root))
}

pub fn can_board(index: &Index, access: &Access, id: &str) -> bool {
    if access.owner {
        return true;
    }
    if let Some(only) = &access.board_id {
        return only == id && index.boards.iter().any(|b| b.id == id);
    }
    index.boards.iter().any(|b| b.id == id && can_folder(index, access, b.folder_id.as_deref()))
}

pub fn require_owner(access: &Access) -> Result<()> {
    if access.owner {
        Ok(())
    } else {
        Err(Error::forbidden("Only the workspace owner can manage folders and invitations"))
    }
}

/// Whether a folder's contents may be changed. The most generous invitation wins: edit
/// access to a parent or child folder is never lowered by a second, view-only one.
pub fn can_edit_folder(index: &Index, access: &Access, id: Option<&str>) -> bool {
    if access.owner { return true; }
    if access.read_only { return false; }
    let Some(view) = &access.view_folder_ids else { return can_folder(index, access, id) };
    let mut editable = access.folder_ids.clone().unwrap_or_default();
    // Remove one entry per view grant, so a folder granted both ways stays editable.
    for id in view {
        if let Some(at) = editable.iter().position(|other| other == id) { editable.remove(at); }
    }
    editable.iter().any(|root| folder_within(index, id, root))
}

pub fn can_edit_board(index: &Index, access: &Access, id: &str) -> bool {
    if !can_board(index, access, id) || (access.read_only && !access.owner) { return false; }
    access.owner || access.board_id.is_some()
        || index.boards.iter().any(|b| b.id == id && can_edit_folder(index, access, b.folder_id.as_deref()))
}

/// Call before every change to a board.
pub fn require_edit_board(index: &Index, access: &Access, id: &str) -> Result<()> {
    require_board(index, access, id)?;
    if can_edit_board(index, access, id) { Ok(()) } else { Err(view_only()) }
}

/// Call before putting anything into a folder.
pub fn require_edit_folder(index: &Index, access: &Access, id: Option<&str>) -> Result<()> {
    require_folder(index, access, id)?;
    if can_edit_folder(index, access, id) { Ok(()) } else { Err(view_only()) }
}

fn view_only() -> Error {
    Error::forbidden("You can view this board but not change it")
}

/// 403 for someone who may change nothing at all. For writes that name no board (assets);
/// anything about a board or folder needs require_edit_board or require_edit_folder.
pub fn require_edit(access: &Access) -> Result<()> {
    // An account whose invitations were all revoked keeps its sign-in but has nothing to edit.
    let nothing_shared = !access.owner && access.user_id.is_some() && access.folder_ids.as_ref().is_none_or(|ids| ids.is_empty());
    if access.read_only || nothing_shared { Err(view_only()) } else { Ok(()) }
}

pub fn require_board(index: &Index, access: &Access, id: &str) -> Result<()> {
    if can_board(index, access, id) { Ok(()) } else { Err(Error::forbidden("Board access denied")) }
}

pub fn require_folder(index: &Index, access: &Access, id: Option<&str>) -> Result<()> {
    if can_folder(index, access, id) { Ok(()) } else { Err(Error::forbidden("Folder access denied")) }
}

/// {access, boards, folders (with sharedWith, never invitations), links}
pub fn visible_workspace(index: &Index, access: &Access) -> Value {
    let mut out = Map::new();
    out.insert("access".into(), as_json(access));
    if let Some(only) = &access.board_id {
        // A link to one board shows that board and nothing around it.
        let boards: Vec<Value> = index.boards.iter().filter(|b| &b.id == only).map(|row| {
            let mut value = as_json(row);
            if let Some(map) = value.as_object_mut() {
                map.insert("folderId".into(), Value::Null);
            }
            value
        }).collect();
        out.insert("boards".into(), boards.into());
        out.insert("folders".into(), Vec::<Value>::new().into());
        out.insert("links".into(), Vec::<Value>::new().into());
        return Value::Object(out);
    }
    let boards: Vec<&Summary> = index.boards.iter().filter(|b| can_board(index, access, &b.id)).collect();
    let ids: std::collections::HashSet<&str> = boards.iter().map(|b| b.id.as_str()).collect();
    let folders: Vec<Value> = index
        .folders
        .iter()
        .filter(|folder| can_folder(index, access, Some(&folder.id)))
        .map(|folder| {
            let mut value = as_json(folder);
            if let Some(map) = value.as_object_mut() {
                map.remove("invitations");
                let visible_parent = access.owner || can_folder(index, access, folder.parent_id.as_deref());
                let parent = folder.parent_id.clone().filter(|_| visible_parent);
                map.insert("parentId".into(), parent.map_or(Value::Null, Value::from));
                map.insert("sharedWith".into(), folder.invitations.len().into());
            }
            value
        })
        .collect();
    let links: Vec<Value> = index.links.iter().filter(|pair| pair.iter().all(|id| ids.contains(id.as_str()))).map(|pair| serde_json::json!(pair)).collect();
    out.insert("boards".into(), boards.iter().map(|b| {
        let mut value = as_json(*b);
        if !can_edit_board(index, access, &b.id) && let Some(map) = value.as_object_mut() {
            map.insert("readOnly".into(), true.into());
        }
        value
    }).collect::<Vec<_>>().into());
    out.insert("folders".into(), folders.into());
    out.insert("links".into(), links.into());
    Value::Object(out)
}
