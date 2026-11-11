//! An entry's names: its NRS title, whether it was renamed in the app,
//! and what its type store calls it (`entry_names`); renaming it
//! (`entry_title_set`); and taking the store's title again
//! (`entry_title_refresh`), which keeps a rename unless asked to reset.
//!
//! Only entries bound by URL (store `"url"`) have a store to ask; the
//! URL picks it the way `entry_ingest` does.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use nrs_core::EntryId;
use nrs_entry_store::{EntryMeta, EntryStore as _};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::adopt::{blocking, StoreName};
use super::{api_error, store_error, ApiError, ApiResult, MutationResponse};
use crate::{AppState, TrackedStore};

type ApiErr = (StatusCode, Json<ApiError>);

#[derive(Serialize)]
pub(crate) struct EntryNames {
    /// The NRS title, and whether it was set in the app.
    title: String,
    renamed: bool,
    /// The store's title, then every other name it knows; `None` when
    /// the entry has no store record (or `store_error` says why).
    store_title: Option<String>,
    aliases: Vec<String>,
    store_error: Option<String>,
}

fn locked_store(state: &AppState) -> Result<std::sync::MutexGuard<'_, TrackedStore>, ApiErr> {
    state
        .store
        .as_ref()
        .ok_or_else(|| {
            api_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "entry writes require database mode",
            )
        })?
        .lock()
        .map_err(|_| api_error(StatusCode::INTERNAL_SERVER_ERROR, "store lock poisoned"))
}

/// `entry_id`'s NRS title, whether it's renamed, and its bound URL.
fn nrs_names(state: &AppState, entry_id: &str) -> Result<(String, bool, Option<String>), ApiErr> {
    let store = locked_store(state)?;
    let entry = store
        .list_entries()
        .map_err(|error| store_error("load entries", error))?
        .into_iter()
        .find(|entry| entry.id.0 == entry_id)
        .ok_or_else(|| api_error(StatusCode::NOT_FOUND, "entry not found"))?;
    let renamed = store
        .entry_title_renamed(&entry.id)
        .map_err(|error| store_error("load entry title", error))?;
    let title = entry.title_cache.unwrap_or_else(|| entry.id.0.clone());
    let url = (entry.store == "url").then_some(entry.store_id);
    Ok((title, renamed, url))
}

/// The store record bound to `url`, if the store has one.
async fn store_record(state: &AppState, url: String) -> Result<Option<EntryMeta>, ApiErr> {
    let store = StoreName::of_url(&url);
    let client = store.client(state);
    blocking("resolve store entry", move || match store {
        // The anime store has no `lookup`; `ingest` maps a URL to its
        // record, a no-op for one already ingested.
        StoreName::Anime => client.ingest(&url).and_then(|id| client.resolve(&id)).map(Some),
        StoreName::Music => match client.lookup(&url)? {
            Some(found) => client.resolve(&found.store_id).map(Some),
            None => Ok(None),
        },
    })
    .await
}

/// `meta`'s title, then the other names its store gives: the anime
/// store's display titles and synonyms, musiclib's best alias and each
/// source's own title.
fn store_names(meta: &EntryMeta) -> Vec<String> {
    let extra = &meta.extra;
    let display = &extra["display"];
    let content = |value: &'_ Value| -> Option<String> {
        value
            .as_str()
            .or_else(|| value["content"].as_str())
            .map(String::from)
    };
    let others = display["titles"]
        .as_array()
        .into_iter()
        .chain(display["synonyms"].as_array())
        .flatten()
        .chain(std::iter::once(&extra["entry_title"]))
        .chain(
            extra["sources"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|source| &source["title"]),
        )
        .filter_map(content);
    let mut names: Vec<String> = Vec::new();
    for name in std::iter::once(meta.title.clone()).chain(others) {
        let name = name.trim();
        if !name.is_empty() && !names.iter().any(|known| known == name) {
            names.push(name.to_string());
        }
    }
    names
}

pub(crate) async fn entry_names(
    State(state): State<Arc<AppState>>,
    Path(entry_id): Path<String>,
) -> ApiResult<EntryNames> {
    let (title, renamed, url) = nrs_names(&state, &entry_id)?;
    let (record, store_error) = match url {
        None => (None, None),
        Some(url) => match store_record(&state, url).await {
            Ok(record) => (record, None),
            Err((_, Json(error))) => (None, Some(error.error)),
        },
    };
    let aliases = record.as_ref().map(store_names).unwrap_or_default();
    Ok(Json(EntryNames {
        title,
        renamed,
        store_title: aliases.first().cloned(),
        aliases,
        store_error,
    }))
}

#[derive(Deserialize)]
pub(crate) struct TitleUpdate {
    title: String,
}

pub(crate) async fn entry_title_set(
    State(state): State<Arc<AppState>>,
    Path(entry_id): Path<String>,
    Json(update): Json<TitleUpdate>,
) -> ApiResult<MutationResponse> {
    if update.title.trim().is_empty() {
        return Err(api_error(StatusCode::BAD_REQUEST, "entry title is empty"));
    }
    locked_store(&state)?
        .set_entry_title(&EntryId(entry_id.clone()), &update.title)
        .map_err(|error| store_error("set entry title", error))?;
    Ok(Json(MutationResponse {
        ok: true,
        id: Some(entry_id),
    }))
}

#[derive(Deserialize, Default)]
pub(crate) struct TitleRefresh {
    /// Drops an app rename too, going back to the store's title.
    #[serde(default)]
    reset: bool,
}

/// Takes the store's current title (see `Store::refresh_entry_title`)
/// and returns the entry's names after.
pub(crate) async fn entry_title_refresh(
    State(state): State<Arc<AppState>>,
    Path(entry_id): Path<String>,
    Json(request): Json<TitleRefresh>,
) -> ApiResult<EntryNames> {
    let (_, _, url) = nrs_names(&state, &entry_id)?;
    let url = url.ok_or_else(|| {
        api_error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "entry isn't bound to a store URL",
        )
    })?;
    let record = store_record(&state, url).await?.ok_or_else(|| {
        api_error(
            StatusCode::NOT_FOUND,
            "the store has no record for this entry's URL",
        )
    })?;
    let aliases = store_names(&record);
    let store_title = aliases.first().cloned().ok_or_else(|| {
        api_error(StatusCode::BAD_GATEWAY, "the store's title is empty")
    })?;
    locked_store(&state)?
        .refresh_entry_title(&EntryId(entry_id.clone()), &store_title, request.reset)
        .map_err(|error| store_error("refresh entry title", error))?;
    let (title, renamed, _) = nrs_names(&state, &entry_id)?;
    Ok(Json(EntryNames {
        title,
        renamed,
        store_title: Some(store_title),
        aliases,
        store_error: None,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(title: &str, extra: Value) -> EntryMeta {
        serde_json::from_value(serde_json::json!({
            "store_id": "1",
            "title": title,
            "kind": "anime",
            "cover_url": null,
            "release_date": null,
            "extra": extra,
        }))
        .unwrap()
    }

    #[test]
    fn store_names_lead_with_the_title_and_drop_repeats() {
        let anime = meta(
            "Sousou no Frieren",
            serde_json::json!({"display": {
                "titles": [{"content": "Sousou no Frieren"}, {"content": "Frieren: Beyond Journey's End"}],
                "synonyms": ["Frieren at the Funeral", " "],
            }}),
        );
        assert_eq!(
            store_names(&anime),
            [
                "Sousou no Frieren",
                "Frieren: Beyond Journey's End",
                "Frieren at the Funeral"
            ]
        );

        let music = meta(
            "IDOLY PRIDE (TV)",
            serde_json::json!({
                "entry_title": "IDOLY PRIDE",
                "sources": [{"title": "IDOLY PRIDE"}, {"title": null}, {"title": "アイドリープライド"}],
            }),
        );
        assert_eq!(
            store_names(&music),
            ["IDOLY PRIDE (TV)", "IDOLY PRIDE", "アイドリープライド"]
        );
    }
}
