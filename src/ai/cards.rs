//! Cards whose content is more than text, written and read as text so that a model needs no
//! second language: kanban boards as a checklist under column names, tables as Markdown.
//! The browser derives the same text from `props`, see client/src/kanban.js and table.js.
use super::context::Rect;
use crate::model::Board;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

pub const SHAPES: &[&str] = &["rect", "round", "ellipse", "diamond", "triangle", "hexagon", "parallelogram", "cylinder", "cloud", "star", "bubble"];

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn list<'a>(props: &'a Value, key: &str) -> &'a [Value] {
    props.get(key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// A short mark of what a card says, to notice that somebody changed it since.
pub fn version(object: &Value) -> String {
    let thread = object.get("props").and_then(|p| p.get("thread")).map(Value::to_string).unwrap_or_default();
    hex::encode(&Sha256::digest(format!("{}\n{thread}", text(object, "text")))[..4])
}

/// Content that lives in props, worked out from the text a model wrote. `old` keeps the ids,
/// colours and widths of what stays. None for cards that are plain text.
pub fn props_for(kind: &str, written: &str, old: &Value) -> Option<(Value, String)> {
    let mut props = old.as_object().cloned().unwrap_or_default();
    match kind {
        "kanban" => {
            props.insert("columns".into(), kanban_columns(written, old));
            let props = Value::Object(props);
            let text = kanban_text(&props);
            Some((props, text))
        }
        "table" => {
            let (columns, rows) = table_cells(written, old);
            props.insert("header".into(), json!(true));
            props.insert("columns".into(), columns);
            props.insert("rows".into(), rows);
            let props = Value::Object(props);
            let text = table_text(&props);
            Some((props, text))
        }
        _ => None,
    }
}

fn kanban_columns(written: &str, old: &Value) -> Value {
    let mut columns: Vec<(String, Vec<(bool, String)>)> = Vec::new();
    let mut card_indent = None;
    for raw in written.lines().filter(|line| !line.trim().is_empty()) {
        let line = raw.trim();
        let indent = raw.chars().take_while(|c| c.is_whitespace()).count();
        // A card of several lines: the rest stands further in than its dash.
        if card_indent.is_some_and(|dash| indent >= dash + 2)
            && let Some((_, words)) = columns.last_mut().and_then(|(_, cards)| cards.last_mut())
        {
            words.push('\n');
            words.push_str(line);
            continue;
        }
        card_indent = None;
        let item = ["- ", "* ", "• "].iter().find_map(|mark| line.strip_prefix(mark));
        match item {
            Some(item) => {
                let done = ["[x] ", "[X] "].iter().find_map(|mark| item.strip_prefix(mark));
                let open = item.strip_prefix("[ ] ");
                let entry = (done.is_some(), done.or(open).unwrap_or(item).trim().to_string());
                card_indent = Some(indent);
                if columns.is_empty() {
                    columns.push(("To do".into(), Vec::new()));
                }
                if let Some((_, cards)) = columns.last_mut() {
                    cards.push(entry);
                }
            }
            None => {
                let title = line.trim_start_matches('#').trim().trim_matches('*').trim_end_matches(':').trim();
                // "Doing (1/3 done)" is how the text of a kanban card shows its progress.
                let counted = title.rsplit_once(" (").filter(|(_, rest)| rest.ends_with(" done)") && rest.contains('/'));
                columns.push((counted.map_or(title, |(name, _)| name).to_string(), Vec::new()));
            }
        }
    }
    let before = list(old, "columns");
    let mut free: Vec<&Value> = before.iter().flat_map(|column| list(column, "cards")).collect();
    let mut left: Vec<&Value> = before.iter().collect();
    let count = columns.len();
    let columns = columns.into_iter().enumerate().map(|(index, (title, cards))| {
        let known = left.iter().position(|column| text(column, "title") == title).or_else(|| (before.len() == count && left.len() == count - index).then_some(0)).map(|at| left.remove(at));
        let mut column = known.and_then(Value::as_object).cloned().unwrap_or_default();
        column.entry("id").or_insert_with(|| super::tools::uid("col").into());
        column.entry("color").or_insert_with(|| ["blue", "yellow", "green", "purple", "pink"][index % 5].into());
        column.insert("title".into(), title.into());
        let cards: Vec<Value> = cards.into_iter().map(|(done, words)| {
            let known = free.iter().position(|card| text(card, "text") == words).map(|at| free.remove(at));
            let mut card = known.and_then(Value::as_object).cloned().unwrap_or_default();
            card.entry("id").or_insert_with(|| super::tools::uid("card").into());
            card.entry("color").or_insert_with(|| "plain".into());
            card.insert("text".into(), words.into());
            card.insert("done".into(), done.into());
            Value::Object(card)
        }).collect();
        column.insert("cards".into(), cards.into());
        Value::Object(column)
    });
    Value::Array(columns.collect())
}

pub fn kanban_text(props: &Value) -> String {
    let mut lines = Vec::new();
    for column in list(props, "columns") {
        let cards = list(column, "cards");
        let done = cards.iter().filter(|card| card["done"] == true).count();
        lines.push(format!("{} ({done}/{} done)", Some(text(column, "title")).filter(|t| !t.is_empty()).unwrap_or("Untitled column"), cards.len()));
        for card in cards {
            lines.push(format!("- [{}] {}", if card["done"] == true { "x" } else { " " }, Some(text(card, "text")).filter(|t| !t.is_empty()).unwrap_or("Untitled card").replace('\n', "\n  ")));
        }
    }
    lines.join("\n")
}

fn split_row(line: &str) -> Vec<String> {
    if line.contains('\t') {
        return line.split('\t').map(|cell| cell.trim().to_string()).collect();
    }
    let line = line.trim();
    if !line.contains('|') {
        return vec![line.to_string()];
    }
    let inner = line.strip_prefix('|').unwrap_or(line);
    let inner = if inner.ends_with("\\|") { inner } else { inner.strip_suffix('|').unwrap_or(inner) };
    let mut cells = vec![String::new()];
    let mut letters = inner.chars().peekable();
    while let Some(letter) = letters.next() {
        match letter {
            '\\' if letters.peek() == Some(&'|') => {
                letters.next();
                cells.last_mut().unwrap_or(&mut String::new()).push('|');
            }
            '|' => cells.push(String::new()),
            _ => cells.last_mut().unwrap_or(&mut String::new()).push(letter),
        }
    }
    cells.iter().map(|cell| cell.trim().to_string()).collect()
}

fn table_cells(written: &str, old: &Value) -> (Value, Value) {
    let ruler = |line: &str| line.contains('-') && (line.contains('|') || line.contains("--")) && line.chars().all(|c| matches!(c, '|' | '-' | ':' | ' '));
    let mut lines: Vec<Vec<String>> = written
        .lines()
        .filter(|line| !line.trim().is_empty() || line.contains('\t'))
        .enumerate()
        .filter(|(index, line)| *index != 1 || !ruler(line))
        .map(|(_, line)| split_row(line))
        .collect();
    let width = lines.iter().map(Vec::len).max().unwrap_or(0).max(1);
    let titles = if lines.is_empty() { Vec::new() } else { lines.remove(0) };
    let (old_columns, old_rows) = (list(old, "columns"), list(old, "rows"));
    let columns: Vec<Value> = (0..width)
        .map(|index| {
            let title = titles.get(index).cloned().unwrap_or_default();
            let known = old_columns.iter().find(|c| !title.is_empty() && text(c, "title") == title).or_else(|| old_columns.get(index).filter(|_| old_columns.len() == width));
            let mut column = known.and_then(Value::as_object).cloned().unwrap_or_default();
            column.entry("id").or_insert_with(|| super::tools::uid("col").into());
            column.entry("width").or_insert_with(|| {
                let longest = lines.iter().filter_map(|row| row.get(index)).chain([&title]).map(|cell| cell.chars().count()).max().unwrap_or(0);
                json!((longest * 8 + 40).clamp(90, 320))
            });
            column.insert("title".into(), title.into());
            Value::Object(column)
        })
        .collect();
    let rows: Vec<Value> = lines
        .iter()
        .enumerate()
        .map(|(index, cells)| {
            let id = old_rows.get(index).and_then(|row| row.get("id")).cloned().unwrap_or_else(|| super::tools::uid("row").into());
            let cells: Map<String, Value> = columns.iter().enumerate().map(|(at, column)| (text(column, "id").to_string(), cells.get(at).cloned().unwrap_or_default().into())).collect();
            json!({ "id": id, "cells": cells })
        })
        .collect();
    (columns.into(), rows.into())
}

fn table_text(props: &Value) -> String {
    let columns = list(props, "columns");
    let title = |column: &Value| Some(text(column, "title")).filter(|t| !t.is_empty()).unwrap_or("Column").to_string();
    let mut lines = vec![columns.iter().map(title).collect::<Vec<_>>().join("\t")];
    for row in list(props, "rows") {
        lines.push(columns.iter().map(|column| row.get("cells").map_or("", |cells| text(cells, text(column, "id")))).collect::<Vec<_>>().join("\t"));
    }
    lines.join("\n")
}

/// A good size for these cards, from the text a model wrote.
pub fn natural_size(kind: &str, written: &str) -> Option<(f64, f64)> {
    let (props, _) = props_for(kind, written, &Value::Null)?;
    Some(if kind == "kanban" {
        let columns = list(&props, "columns");
        let most = columns.iter().map(|column| list(column, "cards").iter().map(|card| 46.0 + (text(card, "text").chars().count() / 22) as f64 * 19.0).sum::<f64>()).fold(0.0, f64::max);
        ((columns.len() as f64 * 220.0 + 24.0).clamp(300.0, 1800.0), (most + 170.0).clamp(260.0, 1000.0))
    } else {
        let wide: f64 = list(&props, "columns").iter().filter_map(|column| column["width"].as_f64()).sum();
        ((wide + 50.0).clamp(240.0, 1600.0), (list(&props, "rows").len() as f64 * 38.0 + 120.0).clamp(160.0, 1000.0))
    })
}

// ------------------------------------------------------------------ arrows

fn middle(r: &Rect) -> (f64, f64) {
    (r.x + r.w / 2.0, r.y + r.h / 2.0)
}

/// Where the line from a card's centre towards a point leaves its outline.
fn edge(card: &Value, toward: (f64, f64)) -> (f64, f64) {
    let rect = Rect::of(card);
    let (cx, cy) = middle(&rect);
    let (dx, dy) = (toward.0 - cx, toward.1 - cy);
    if dx == 0.0 && dy == 0.0 {
        return (cx, cy);
    }
    let (a, b) = (rect.w / 2.0 + 6.0, rect.h / 2.0 + 6.0);
    let kind = if card["type"] == "shape" { card.get("props").map_or("", |props| text(props, "kind")) } else { "" };
    let s = match kind {
        "ellipse" => 1.0 / (dx / a).hypot(dy / b),
        "diamond" => 1.0 / (dx.abs() / a + dy.abs() / b),
        _ => (a / dx.abs()).min(b / dy.abs()),
    };
    (cx + dx * s, cy + dy * s)
}

fn side_point(r: &Rect, side: &str) -> (f64, f64) {
    let (cx, cy) = middle(r);
    match side {
        "r" => (r.x + r.w + 6.0, cy),
        "l" => (r.x - 6.0, cy),
        "b" => (cx, r.y + r.h + 6.0),
        _ => (cx, r.y - 6.0),
    }
}

/// The geometry of an arrow attached at both ends, as client/src/arrows.js works it out.
/// Browsers only do this for moves of their own.
pub fn route(arrow: &mut Value, from: &Value, to: &Value) {
    let (f, t) = (Rect::of(from), Rect::of(to));
    let ((fx, fy), (tx, ty)) = (middle(&f), middle(&t));
    let props = arrow.get("props").cloned().unwrap_or_else(|| json!({}));
    let mut props = props.as_object().cloned().unwrap_or_default();
    let straight = matches!(props.get("route").and_then(Value::as_str), None | Some("straight"));
    let (a, b) = if straight {
        props.remove("sa");
        props.remove("sb");
        (edge(from, (tx, ty)), edge(to, (fx, fy)))
    } else {
        let mind = |card: &Value| card.get("props").is_some_and(|p| p.get("mind").is_some_and(|m| !m.is_null()));
        let sideways = (mind(from) && mind(to)) || (tx - fx).abs() / ((f.w + t.w) / 2.0).max(1.0) >= (ty - fy).abs() / ((f.h + t.h) / 2.0).max(1.0);
        let (sa, sb) = match (sideways, tx >= fx, ty >= fy) {
            (true, true, _) => ("r", "l"),
            (true, false, _) => ("l", "r"),
            (false, _, true) => ("b", "t"),
            (false, _, false) => ("t", "b"),
        };
        props.insert("sa".into(), sa.into());
        props.insert("sb".into(), sb.into());
        (side_point(&f, sa), side_point(&t, sb))
    };
    let (x, y, w, h, flip_x, flip_y) = super::tools::arrow_box(a, b);
    props.insert("flip".into(), json!({ "x": flip_x, "y": flip_y }));
    for (key, value) in [("x", x), ("y", y), ("w", w), ("h", h)] {
        arrow[key] = json!(value);
    }
    arrow["props"] = Value::Object(props);
}

/// Arrows attached to any of these cards, drawn again for where the cards are now.
pub fn rerouted(doc: &Board, moved: &[Value]) -> Vec<Value> {
    let now = |id: &str| moved.iter().find(|card| text(card, "id") == id).or_else(|| doc.objects.get(id).map(AsRef::as_ref));
    let is_moved = |id: &str| moved.iter().any(|card| text(card, "id") == id);
    let mut out = Vec::new();
    for arrow in doc.objects.values().filter(|o| o["type"] == "arrow" && !is_moved(text(o, "id"))) {
        let Some(props) = arrow.get("props") else { continue };
        let (from, to) = (text(props, "from"), text(props, "to"));
        if !is_moved(from) && !is_moved(to) {
            continue;
        }
        if let (Some(from), Some(to)) = (now(from), now(to)) {
            let mut next = arrow.as_ref().clone();
            route(&mut next, from, to);
            out.push(next);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kanban_text_goes_both_ways_and_keeps_ids() {
        let (props, shown) = props_for("kanban", "## To do\n- [ ] Read\n- Write\n\n**Done**\n- [x] Plan", &Value::Null).unwrap();
        assert_eq!(shown, "To do (0/2 done)\n- [ ] Read\n- [ ] Write\nDone (1/1 done)\n- [x] Plan");
        // Writing back what was read, with one card moved.
        let (next, _) = props_for("kanban", "To do (0/1 done)\n- [ ] Write\nDone (1/2 done)\n- [x] Plan\n- [x] Read", &props).unwrap();
        assert_eq!(next["columns"][0]["id"], props["columns"][0]["id"]);
        assert_eq!(next["columns"][1]["cards"][1]["id"], props["columns"][0]["cards"][0]["id"], "a moved card is the same card");
        assert_eq!(next["columns"][1]["cards"][1]["done"], true);
        let (renamed, _) = props_for("kanban", "Next\n- [ ] Read\nDone\n", &props).unwrap();
        assert_eq!(renamed["columns"][0]["id"], props["columns"][0]["id"], "a renamed column is the same column");
    }

    #[test]
    fn several_lines_stay_one_card_and_empty_rows_stay() {
        let (props, shown) = props_for("kanban", "## A\n- [ ] one\n  - sub\n  two\n- [x] next\n## B", &Value::Null).unwrap();
        assert_eq!(props["columns"][0]["cards"][0]["text"], "one\n- sub\ntwo");
        assert_eq!(props["columns"].as_array().unwrap().len(), 2);
        assert_eq!(props_for("kanban", &shown, &props).unwrap().0, props);
        let (indented, _) = props_for("kanban", "A\n  - x\n  - y", &Value::Null).unwrap();
        assert_eq!(indented["columns"][0]["cards"].as_array().unwrap().len(), 2);

        let (table, shown) = props_for("table", "| a | b |\n|---|---|\n| - | - |\n| | |\n| x | |", &Value::Null).unwrap();
        assert_eq!(table["rows"].as_array().unwrap().len(), 3);
        assert_eq!(props_for("table", &shown, &table).unwrap().0, table);
    }

    #[test]
    fn tables_are_markdown_or_tabs() {
        let (props, shown) = props_for("table", "| Name | Price |\n|---|:--:|\n| Tea \\| milk | 3 |\n| Cake |", &Value::Null).unwrap();
        assert_eq!(shown, "Name\tPrice\nTea | milk\t3\nCake\t");
        let (next, again) = props_for("table", &shown.replace('3', "4"), &props).unwrap();
        assert_eq!(again, "Name\tPrice\nTea | milk\t4\nCake\t");
        assert_eq!(next["columns"], props["columns"]);
        assert_eq!(next["rows"][0]["id"], props["rows"][0]["id"]);
        assert_eq!(props_for("table", "", &Value::Null).unwrap().0["columns"].as_array().unwrap().len(), 1);
    }
}
