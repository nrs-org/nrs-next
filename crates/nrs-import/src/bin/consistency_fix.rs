//! One-off fixes from the December 2026 consistency audit, each written
//! as an event-logged relation edit:
//!
//! - `credit` and `killed_by` relations get weights for the anchors split
//!   out of a legacy box after import (`anchors::extend_to_descendants`).
//!   They were 0 until now.
//! - `--swap ID[,ID...]` swaps `from` and `to` of derivation links that
//!   point from the derivative to its source.
//!
//! Usage: `cargo run -p nrs-import --bin consistency_fix -- <path to .db>
//! [--swap ID,...] [--apply]`
//!
//! Dry run by default. `--apply` first copies the database next to it as
//! `*.pre-consistency-fix-<unix time>`.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::exit;

use nrs_core::{RelKind, Transform};
use nrs_import::anchors;
use nrs_store::{EntryRelation, Store};

fn fail(what: &str, e: impl std::fmt::Display) -> ! {
    eprintln!("{what}: {e}");
    exit(1)
}

fn backup_path(path: &Path, stamp: i64) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".pre-consistency-fix-{stamp}"));
    PathBuf::from(name)
}

fn all_relations(store: &Store) -> BTreeMap<String, EntryRelation> {
    let mut out = BTreeMap::new();
    for entry in store
        .list_entries()
        .unwrap_or_else(|e| fail("failed to load entries", e))
    {
        for row in store
            .relations_for_entry(&entry.id)
            .unwrap_or_else(|e| fail("failed to load relations", e))
        {
            out.entry(row.id.clone()).or_insert(row);
        }
    }
    out
}

fn main() {
    let usage = "usage: consistency_fix <path to .db> [--swap ID,...] [--apply]";
    let (mut db, mut apply, mut swaps) = (None, false, BTreeSet::new());
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--apply" => apply = true,
            "--swap" => {
                let ids = args
                    .next()
                    .unwrap_or_else(|| fail(usage, "--swap needs ids"));
                swaps.extend(
                    ids.split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from),
                );
            }
            _ if db.is_none() && !arg.starts_with("--") => db = Some(PathBuf::from(arg)),
            _ => fail(usage, arg),
        }
    }
    let db = db.unwrap_or_else(|| fail(usage, "missing database path"));
    if !db.exists() {
        fail("no database at", db.display());
    }
    let mut store = Store::open(&db).unwrap_or_else(|e| fail("failed to open database", e));
    let relations = all_relations(&store);

    let mut fills = Vec::new();
    for row in relations.values() {
        if !matches!(row.kind, RelKind::Credit | RelKind::KilledBy) {
            continue;
        }
        if let Transform::Regional(map) = &row.transform {
            let mut filled = map.clone();
            anchors::extend_to_descendants(&mut filled);
            if filled.len() != map.len() {
                fills.push((row, Transform::Regional(filled)));
            }
        }
    }
    let mut swap_rows = Vec::new();
    for id in &swaps {
        let row = relations
            .get(id)
            .unwrap_or_else(|| fail("no relation with id", id));
        if row.kind != RelKind::DerivedFrom {
            fail("not a derivation link", id);
        }
        swap_rows.push(row);
    }

    let count = |kind| fills.iter().filter(|(row, _)| row.kind == kind).count();
    println!(
        "fill descendant anchors: {} credit, {} killed_by",
        count(RelKind::Credit),
        count(RelKind::KilledBy)
    );
    for row in &swap_rows {
        println!(
            "swap {}: {} -> {} becomes {} -> {}",
            row.id, row.from.0, row.to.0, row.to.0, row.from.0
        );
    }
    if !apply {
        println!("dry run; pass --apply to write");
        return;
    }

    let stamp = time::OffsetDateTime::now_utc().unix_timestamp();
    let backup = backup_path(&db, stamp);
    std::fs::copy(&db, &backup).unwrap_or_else(|e| fail("failed to back up database", e));
    println!("backup: {}", backup.display());
    for (row, transform) in &fills {
        store
            .edit_relation(&row.id, row.kind, &row.from, &row.to, transform)
            .unwrap_or_else(|e| fail("failed to fill anchors", e));
    }
    for row in &swap_rows {
        store
            .edit_relation(&row.id, row.kind, &row.to, &row.from, &row.transform)
            .unwrap_or_else(|e| fail("failed to swap", e));
    }
    println!(
        "applied {} fills and {} swaps",
        fills.len(),
        swap_rows.len()
    );
}
