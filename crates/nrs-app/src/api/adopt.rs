//! Adopting type-store entries into NRS without pasting URLs: searching
//! what both stores already hold (`stores_search`), what their providers
//! know (`store_discover`, e.g. a season of anime), binding one result
//! (`entry_adopt`), and the relations a store suggests around an entry,
//! with the entries at their other ends (`entry_related`,
//! `entry_related_add`).
//!
//! Entries bind by URL (store `"url"`), so an entry is "already in NRS"
//! when any URL a store knows it by is bound.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::Json;
use nrs_core::{EntryId, RelKind};
use nrs_entry_store::{
    Candidate, Direction, Directions, EntryMeta, EntryStore as _, EntrySummary, HttpEntryStore,
};
use serde::{Deserialize, Serialize};

use super::derivations::preset_link;
use super::{api_error, store_error, ApiError, ApiResult, MutationResponse};
use crate::{build_relation, dah_params_json, kind_from_store, AppState, TrackedStore};

type ApiErr = (StatusCode, Json<ApiError>);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum StoreName {
    Anime,
    Music,
}

impl StoreName {
    fn name(self) -> &'static str {
        match self {
            Self::Anime => "anime",
            Self::Music => "music",
        }
    }

    pub(super) fn client(self, state: &AppState) -> HttpEntryStore {
        match self {
            Self::Anime => state.anime_store.clone(),
            Self::Music => state.music_store.clone(),
        }
    }

    /// The store an entry URL belongs to: anime-store URLs to the anime
    /// store, every other URL to musiclib (as `entry_ingest` routes them).
    pub(super) fn of_url(url: &str) -> Self {
        match nrs_import::canonical_anime_url(url) {
            Some(_) => Self::Anime,
            None => Self::Music,
        }
    }
}

/// `url` in the shape NRS binds it: anime-store URLs canonical, others as
/// the store gives them.
fn bind_form(url: &str) -> String {
    nrs_import::canonical_anime_url(url).unwrap_or_else(|| url.to_string())
}

fn locked_store(state: &AppState) -> Result<std::sync::MutexGuard<'_, TrackedStore>, ApiErr> {
    state
        .store
        .as_ref()
        .ok_or_else(|| {
            api_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "adopting store entries requires database mode",
            )
        })?
        .lock()
        .map_err(|_| api_error(StatusCode::INTERNAL_SERVER_ERROR, "store lock poisoned"))
}

/// The NRS entry bound to any of `urls`.
fn bound_entry<'a>(
    store: &TrackedStore,
    urls: impl IntoIterator<Item = &'a String>,
) -> Result<Option<EntryId>, ApiErr> {
    for url in urls {
        if let Some(id) = store
            .find_entry("url", &bind_form(url))
            .map_err(|error| store_error("look up bound entry", error))?
        {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

/// The entry bound to `bind_url` or any of `other_urls`, else a new one
/// bound to `bind_url`, titled `title` and kinded from the store's `kind`.
/// The `bool` is whether the entry is new.
pub(super) fn bind_entry(
    store: &mut TrackedStore,
    bind_url: &str,
    other_urls: &[String],
    title: &str,
    store_kind: &str,
) -> Result<(EntryId, bool), ApiErr> {
    let bind_url = bind_form(bind_url);
    if let Some(id) = bound_entry(store, std::iter::once(&bind_url).chain(other_urls))? {
        return Ok((id, false));
    }
    let id = store
        .add_entry("url", &bind_url, Some(title))
        .map_err(|error| store_error("add entry", error))?;
    if let Some(kind) = kind_from_store(store_kind) {
        store
            .set_entry_kind(&id, Some(kind))
            .map_err(|error| store_error("set entry kind", error))?;
    }
    Ok((id, true))
}

/// `bind_entry` for a store's summary of an entry, bound by its canonical
/// URL.
fn bind_summary(
    store: &mut TrackedStore,
    summary: &EntrySummary,
) -> Result<(EntryId, bool), ApiErr> {
    let bind_url = summary
        .canonical_url
        .as_ref()
        .or(summary.urls.first())
        .ok_or_else(|| {
            api_error(
                StatusCode::UNPROCESSABLE_ENTITY,
                format!("the store gives no URL to bind {}", summary.title),
            )
        })?;
    bind_entry(
        store,
        bind_url,
        &summary.urls,
        &summary.title,
        &summary.kind,
    )
}

fn summary_of(meta: EntryMeta) -> EntrySummary {
    EntrySummary {
        store_id: meta.store_id,
        title: meta.title,
        kind: meta.kind,
        subtitle: meta.subtitle,
        cover_url: meta.cover_url,
        release_date: meta.release_date,
        canonical_url: meta.canonical_url,
        urls: meta.urls,
        edition_group: meta.edition_group,
    }
}

/// Runs a blocking store call off the async runtime.
pub(super) async fn blocking<T: Send + 'static>(
    action: &'static str,
    call: impl FnOnce() -> nrs_entry_store::Result<T> + Send + 'static,
) -> Result<T, ApiErr> {
    tokio::task::spawn_blocking(call)
        .await
        .map_err(|error| store_error(action, error))?
        .map_err(|error| api_error(StatusCode::BAD_GATEWAY, format!("{action}: {error}")))
}

#[derive(Deserialize)]
pub(crate) struct StoreSearchQuery {
    #[serde(default)]
    q: String,
    limit: Option<usize>,
}

#[derive(Serialize)]
pub(crate) struct StoreSearchResponse {
    results: Vec<StoreHit>,
    /// Stores that couldn't be searched, with why.
    errors: Vec<String>,
}

#[derive(Serialize)]
struct StoreHit {
    store: StoreName,
    #[serde(flatten)]
    summary: EntrySummary,
    /// The NRS entry already bound to it.
    entry_id: Option<String>,
    /// Further results in its edition group, folded into this one.
    other_editions: usize,
}

/// Both stores' `search` for `q`, each best first, anime first, plus the
/// stores that couldn't be searched, with why.
async fn search_both(
    state: &Arc<AppState>,
    q: &str,
    limit: usize,
) -> Result<(Vec<(StoreName, EntrySummary)>, Vec<String>), ApiErr> {
    let search = |name: StoreName| {
        let client = name.client(state);
        let q = q.to_string();
        tokio::task::spawn_blocking(move || (name, client.search(&q, None, limit)))
    };
    let (anime, music) = tokio::join!(search(StoreName::Anime), search(StoreName::Music));

    let mut found = Vec::new();
    let mut errors = Vec::new();
    for joined in [anime, music] {
        let (name, result) = joined.map_err(|error| store_error("search stores", error))?;
        match result {
            Ok(summaries) => found.extend(summaries.into_iter().map(|summary| (name, summary))),
            Err(error) => errors.push(format!("{} store: {error}", name.name())),
        }
    }
    Ok((found, errors))
}

/// How long `searched_entries` waits for the stores before answering
/// without them: entry pickers search as you type.
const ENTRY_SEARCH_TIMEOUT: Duration = Duration::from_secs(3);

/// The NRS entries bound to what both stores' `search` finds for `q`
/// (best first, anime first), so entry search matches the aliases the
/// stores keep and NRS doesn't. Stores that couldn't be searched in
/// time are reported, not fatal.
pub(super) async fn searched_entries(
    state: &Arc<AppState>,
    q: &str,
    limit: usize,
) -> Result<(Vec<EntryId>, Vec<String>), ApiErr> {
    let (found, errors) =
        match tokio::time::timeout(ENTRY_SEARCH_TIMEOUT, search_both(state, q, limit)).await {
            Ok(searched) => searched?,
            Err(_) => (
                Vec::new(),
                vec![format!("stores: no answer within {ENTRY_SEARCH_TIMEOUT:?}")],
            ),
        };
    let store = locked_store(state)?;
    let mut entries = Vec::new();
    for (_, summary) in &found {
        if let Some(id) = bound_entry(&store, summary.canonical_url.iter().chain(&summary.urls))? {
            if !entries.contains(&id) {
                entries.push(id);
            }
        }
    }
    Ok((entries, errors))
}

/// Both stores' `search`, each best first, anime first. Editions of one
/// work (`edition_group`) are one result: the edition NRS has, else the
/// best-ranked.
pub(crate) async fn stores_search(
    State(state): State<Arc<AppState>>,
    Query(query): Query<StoreSearchQuery>,
) -> ApiResult<StoreSearchResponse> {
    drop(locked_store(&state)?);
    let q = query.q.trim().to_string();
    if q.is_empty() {
        return Ok(Json(StoreSearchResponse {
            results: Vec::new(),
            errors: Vec::new(),
        }));
    }
    let limit = query.limit.unwrap_or(20).clamp(1, 50);
    let (found, errors) = search_both(&state, &q, limit).await?;
    let store = locked_store(&state)?;
    let results = found
        .into_iter()
        .map(|(store_name, summary)| {
            let entry_id = bound_entry(&store, summary.canonical_url.iter().chain(&summary.urls))?;
            Ok(StoreHit {
                store: store_name,
                summary,
                entry_id: entry_id.map(|id| id.0),
                other_editions: 0,
            })
        })
        .collect::<Result<Vec<_>, ApiErr>>()?;
    let mut folded: Vec<StoreHit> = Vec::new();
    for hit in results {
        let same_work = |shown: &&mut StoreHit| {
            shown.store == hit.store
                && hit.summary.edition_group.is_some()
                && shown.summary.edition_group == hit.summary.edition_group
        };
        match folded.iter_mut().find(same_work) {
            Some(shown) => {
                let others = shown.other_editions + 1;
                if shown.entry_id.is_none() && hit.entry_id.is_some() {
                    *shown = hit;
                }
                shown.other_editions = others;
            }
            None => folded.push(hit),
        }
    }
    Ok(Json(StoreSearchResponse {
        results: folded,
        errors,
    }))
}

#[derive(Deserialize)]
pub(crate) struct DiscoverQuery {
    q: Option<String>,
    season: Option<String>,
    kind: Option<String>,
    page: Option<u32>,
    limit: Option<usize>,
}

#[derive(Serialize)]
pub(crate) struct DiscoverResponse {
    candidates: Vec<DiscoverHit>,
    next_page: Option<u32>,
}

#[derive(Serialize)]
struct DiscoverHit {
    #[serde(flatten)]
    candidate: Candidate,
    /// The NRS entry already bound to it.
    entry_id: Option<String>,
}

/// One page of a store's `discover`: `q` or `season`. A candidate is added
/// through `entry_ingest` with its `query`.
pub(crate) async fn store_discover(
    State(state): State<Arc<AppState>>,
    Path(store_name): Path<StoreName>,
    Query(query): Query<DiscoverQuery>,
) -> ApiResult<DiscoverResponse> {
    drop(locked_store(&state)?);
    let filter = match (query.q, query.season) {
        (Some(q), None) if !q.trim().is_empty() => ("q", q.trim().to_string()),
        (None, Some(season)) => ("season", season),
        _ => {
            return Err(api_error(
                StatusCode::BAD_REQUEST,
                "give exactly one of q and season",
            ))
        }
    };
    let client = store_name.client(&state);
    let (kind, page) = (query.kind, query.page.unwrap_or(1));
    let limit = query.limit.unwrap_or(20).clamp(1, 50);
    let found = blocking("discover store records", move || {
        client.discover((filter.0, &filter.1), kind.as_deref(), limit, page)
    })
    .await?;
    let store = locked_store(&state)?;
    let candidates = found
        .candidates
        .into_iter()
        .map(|candidate| {
            let urls = candidate.canonical_url.iter().chain(&candidate.urls);
            let entry_id = bound_entry(&store, urls.chain(std::iter::once(&candidate.query)))?;
            Ok(DiscoverHit {
                candidate,
                entry_id: entry_id.map(|id| id.0),
            })
        })
        .collect::<Result<_, ApiErr>>()?;
    Ok(Json(DiscoverResponse {
        candidates,
        next_page: found.next_page,
    }))
}

#[derive(Deserialize)]
pub(crate) struct AdoptRequest {
    store: StoreName,
    store_id: String,
}

/// Binds a store entry to NRS (or finds the entry already bound to it).
pub(crate) async fn entry_adopt(
    State(state): State<Arc<AppState>>,
    Json(request): Json<AdoptRequest>,
) -> ApiResult<MutationResponse> {
    drop(locked_store(&state)?);
    let client = request.store.client(&state);
    let store_id = request.store_id;
    let meta = blocking("resolve store entry", move || client.resolve(&store_id)).await?;
    let mut store = locked_store(&state)?;
    let (id, _) = bind_summary(&mut store, &summary_of(meta))?;
    Ok(Json(MutationResponse {
        ok: true,
        id: Some(id.0),
    }))
}

/// One store suggestion around an entry, in NRS terms.
struct Suggestion {
    kind: RelKind,
    kind_name: String,
    direction: Direction,
    evidence: String,
    store: StoreName,
    target: EntrySummary,
}

/// The entry and what its store suggests around it: relation kinds NRS
/// writes generically (not `credit`), both directions, each with its
/// target's summary. Empty for an entry not bound by URL or a store
/// without `lookup`.
async fn suggestions_for(
    state: &Arc<AppState>,
    entry_id: &str,
) -> Result<(EntryId, Vec<Suggestion>), ApiErr> {
    let bind = {
        let store = locked_store(state)?;
        let entries = store
            .list_entries()
            .map_err(|error| store_error("load entries", error))?;
        let entry = entries
            .into_iter()
            .find(|entry| entry.id.0 == entry_id)
            .ok_or_else(|| api_error(StatusCode::NOT_FOUND, "entry not found"))?;
        (entry.store == "url").then_some(entry.store_id)
    };
    let id = EntryId(entry_id.to_string());
    let Some(url) = bind else {
        return Ok((id, Vec::new()));
    };
    let store_name = StoreName::of_url(&url);
    let client = store_name.client(state);
    let suggested = blocking("load store suggestions", move || {
        let capabilities = client.capabilities()?;
        if !capabilities.operations.lookup || !capabilities.operations.suggest_relations {
            return Ok(Vec::new());
        }
        let Some(found) = client.lookup(&url)? else {
            return Ok(Vec::new());
        };
        let mut out = Vec::new();
        for suggestion in client.suggest_relations(&found.store_id, Directions::Both)? {
            let target = match suggestion.target.clone() {
                Some(target) => target,
                None => summary_of(client.resolve(&suggestion.target_store_id)?),
            };
            out.push((suggestion, target));
        }
        Ok(out)
    })
    .await?;
    let suggestions = suggested
        .into_iter()
        .filter_map(|(suggestion, target)| {
            let kind = match suggestion.kind.as_str() {
                "contains" => RelKind::Contains,
                "remix" => RelKind::DerivedFrom,
                "feature_music" => RelKind::FeatureMusic,
                "killed_by" => RelKind::KilledBy,
                _ => return None,
            };
            Some(Suggestion {
                kind,
                kind_name: suggestion.kind,
                direction: suggestion.direction,
                evidence: suggestion.evidence,
                store: store_name,
                target,
            })
        })
        .collect();
    Ok((id, suggestions))
}

/// `(from, to)` of a suggestion's relation, with `target` at its other
/// end.
fn ends(entry: &EntryId, target: &EntryId, direction: Direction) -> (EntryId, EntryId) {
    match direction {
        Direction::Outgoing => (entry.clone(), target.clone()),
        Direction::Incoming => (target.clone(), entry.clone()),
    }
}

fn relation_exists(
    relations: &[nrs_store::EntryRelation],
    kind: RelKind,
    (from, to): &(EntryId, EntryId),
) -> bool {
    relations
        .iter()
        .any(|relation| relation.kind == kind && &relation.from == from && &relation.to == to)
}

#[derive(Serialize)]
pub(crate) struct RelatedResponse {
    suggestions: Vec<RelatedSuggestion>,
}

/// One store suggestion for one work: its editions (`edition_group`, e.g.
/// an album's pressings across providers) fold into one, so a track
/// suggests its album once.
#[derive(Serialize)]
struct RelatedSuggestion {
    kind: String,
    direction: Direction,
    evidence: String,
    store: StoreName,
    /// The edition to relate: one NRS records the relation with, else one
    /// NRS has, else the one the store knows by the most URLs.
    target: EntrySummary,
    /// The NRS entry already bound to the target.
    target_entry_id: Option<String>,
    /// Whether NRS already records this relation, with any edition.
    relation_exists: bool,
    /// Every edition suggested, `target` first.
    editions: Vec<RelatedEdition>,
}

#[derive(Serialize)]
struct RelatedEdition {
    target: EntrySummary,
    target_entry_id: Option<String>,
}

/// A suggestion with what NRS has of it.
struct Known {
    suggestion: Suggestion,
    target_entry: Option<EntryId>,
    relation_exists: bool,
}

/// `known` folded by work (see `RelatedSuggestion`), in first-seen order.
fn fold_editions(known: Vec<Known>) -> Vec<RelatedSuggestion> {
    let mut groups: Vec<(String, Vec<Known>)> = Vec::new();
    for item in known {
        let target = &item.suggestion.target;
        let work = match &target.edition_group {
            Some(group) => format!("group {group}"),
            None => format!("entry {}", target.store_id),
        };
        let key = format!(
            "{} {:?} {work}",
            item.suggestion.kind_name, item.suggestion.direction
        );
        match groups.iter_mut().find(|(k, _)| *k == key) {
            Some((_, members)) => members.push(item),
            None => groups.push((key, vec![item])),
        }
    }
    groups
        .into_iter()
        .map(|(_, mut members)| {
            let rank = |k: &Known| {
                (
                    k.relation_exists,
                    k.target_entry.is_some(),
                    k.suggestion.target.urls.len(),
                )
            };
            let mut best = 0;
            for (i, member) in members.iter().enumerate() {
                if rank(member) > rank(&members[best]) {
                    best = i;
                }
            }
            let chosen = members.remove(best);
            let relation_exists =
                chosen.relation_exists || members.iter().any(|m| m.relation_exists);
            let edition = |k: &Known| RelatedEdition {
                target: k.suggestion.target.clone(),
                target_entry_id: k.target_entry.as_ref().map(|id| id.0.clone()),
            };
            let editions = std::iter::once(&chosen)
                .chain(&members)
                .map(edition)
                .collect();
            RelatedSuggestion {
                kind: chosen.suggestion.kind_name,
                direction: chosen.suggestion.direction,
                evidence: chosen.suggestion.evidence,
                store: chosen.suggestion.store,
                target: chosen.suggestion.target,
                target_entry_id: chosen.target_entry.map(|id| id.0),
                relation_exists,
                editions,
            }
        })
        .collect()
}

pub(crate) async fn entry_related(
    State(state): State<Arc<AppState>>,
    Path(entry_id): Path<String>,
) -> ApiResult<RelatedResponse> {
    let (id, suggestions) = suggestions_for(&state, &entry_id).await?;
    let store = locked_store(&state)?;
    let relations = store
        .relations_for_entry(&id)
        .map_err(|error| store_error("load relations", error))?;
    let known = suggestions
        .into_iter()
        .map(|suggestion| {
            let target_entry = bound_entry(
                &store,
                suggestion
                    .target
                    .canonical_url
                    .iter()
                    .chain(&suggestion.target.urls),
            )?;
            let relation_exists = target_entry.as_ref().is_some_and(|target| {
                relation_exists(
                    &relations,
                    suggestion.kind,
                    &ends(&id, target, suggestion.direction),
                )
            });
            Ok(Known {
                suggestion,
                target_entry,
                relation_exists,
            })
        })
        .collect::<Result<_, ApiErr>>()?;
    Ok(Json(RelatedResponse {
        suggestions: fold_editions(known),
    }))
}

#[derive(Deserialize)]
pub(crate) struct RelatedAddRequest {
    items: Vec<RelatedPick>,
}

#[derive(Deserialize)]
struct RelatedPick {
    store_id: String,
    kind: String,
    direction: Direction,
    /// A derivation link's type ("cover", "adaptation", ...). Defaults to
    /// the store's own relation kind when it names one, else "remix".
    #[serde(default)]
    transformation: Option<String>,
}

/// The derivation type a store suggestion implies: musiclib's evidence
/// names its relation ("musiclib cover").
fn suggested_transformation(evidence: &str) -> &'static str {
    match evidence.rsplit(' ').next() {
        Some("cover") => "cover",
        Some("arrangement") => "arrangement",
        _ => "remix",
    }
}

#[derive(Serialize)]
pub(crate) struct RelatedAddResponse {
    ok: bool,
    /// Entries this added to NRS.
    entries_added: usize,
    relations_added: usize,
}

/// Records picked suggestions: binds each target not yet in NRS, then adds
/// the relation unless NRS already has it. A pick must be one of the
/// entry's current suggestions.
pub(crate) async fn entry_related_add(
    State(state): State<Arc<AppState>>,
    Path(entry_id): Path<String>,
    Json(request): Json<RelatedAddRequest>,
) -> ApiResult<RelatedAddResponse> {
    let (id, suggestions) = suggestions_for(&state, &entry_id).await?;
    let picked = request
        .items
        .iter()
        .map(|pick| {
            suggestions
                .iter()
                .find(|s| {
                    s.target.store_id == pick.store_id
                        && s.kind_name == pick.kind
                        && s.direction == pick.direction
                })
                .map(|suggestion| (suggestion, pick.transformation.as_deref()))
                .ok_or_else(|| {
                    api_error(
                        StatusCode::BAD_REQUEST,
                        format!("{} is not a current suggestion", pick.store_id),
                    )
                })
        })
        .collect::<Result<Vec<_>, ApiErr>>()?;

    let mut store = locked_store(&state)?;
    let mut entries_added = 0;
    let mut relations_added = 0;
    for (suggestion, transformation) in picked {
        let (target, new) = bind_summary(&mut store, &suggestion.target)?;
        entries_added += usize::from(new);
        let relations = store
            .relations_for_entry(&id)
            .map_err(|error| store_error("load relations", error))?;
        let (from, to) = ends(&id, &target, suggestion.direction);
        if relation_exists(&relations, suggestion.kind, &(from.clone(), to.clone())) {
            continue;
        }
        let fields = HashMap::from([
            ("kind".to_string(), suggestion.kind_name.clone()),
            ("from_entry".to_string(), from.0.clone()),
            ("to_entry".to_string(), to.0.clone()),
        ]);
        let mut relation = build_relation(&suggestion.kind_name, from, to, &fields)
            .map_err(|error| api_error(StatusCode::BAD_REQUEST, error))?;
        let mut params = dah_params_json(&fields);
        if relation.kind == RelKind::DerivedFrom {
            let kind =
                transformation.unwrap_or_else(|| suggested_transformation(&suggestion.evidence));
            let (transform, settings) = preset_link(kind).ok_or_else(|| {
                api_error(
                    StatusCode::BAD_REQUEST,
                    format!("unknown derivation type {kind}"),
                )
            })?;
            relation.transform = transform;
            params = settings;
        }
        let relation_id = store
            .add_relation(
                relation.kind,
                &relation.from,
                &relation.to,
                &relation.transform,
            )
            .map_err(|error| store_error("add relation", error))?;
        if let Err(error) = store.set_relation_dah(&relation_id, &params) {
            let _ = store.delete_relation(&relation_id);
            return Err(store_error("save relation metadata", error));
        }
        relations_added += 1;
    }
    Ok(Json(RelatedAddResponse {
        ok: true,
        entries_added,
        relations_added,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::get;
    use serde_json::{json, Value};

    const TRACK_URL: &str = "https://musicbrainz.org/recording/t";
    const TRACK_ALT_URL: &str = "https://youtu.be/t";
    const ALBUM_URL: &str = "https://musicbrainz.org/release/a";
    const ALBUM_EDITION_URL: &str = "https://www.discogs.com/release/b";

    fn track() -> Value {
        json!({"store_id": "1", "title": "Track", "kind": "track", "subtitle": "Artist",
               "canonical_url": TRACK_URL, "urls": [TRACK_URL, TRACK_ALT_URL]})
    }

    fn album() -> Value {
        json!({"store_id": "2", "title": "Album", "kind": "release",
               "canonical_url": ALBUM_URL, "urls": [ALBUM_URL], "edition_group": "rg:9"})
    }

    /// Another edition of `album`.
    fn album_edition() -> Value {
        json!({"store_id": "3", "title": "Album (Limited)", "kind": "release",
               "canonical_url": ALBUM_EDITION_URL, "urls": [ALBUM_EDITION_URL],
               "edition_group": "rg:9"})
    }

    /// A musiclib stand-in: track 1 on album 2.
    async fn mock_music_store() -> String {
        let router = axum::Router::new()
            .route(
                "/nrs-store/v1/capabilities",
                get(|| async {
                    Json(json!({"store": "musiclib", "protocol_version": "0.3",
                        "operations": {"resolve": true, "lookup": true, "search": true,
                                       "discover": true, "ingest": false,
                                       "suggest_relations": true},
                        "discover": {"filters": ["q"]},
                        "jobs": {"streaming": false}}))
                }),
            )
            .route(
                "/nrs-store/v1/search",
                get(|| async { Json(json!({"results": [track()]})) }),
            )
            .route(
                "/nrs-store/v1/discover",
                get(|| async {
                    Json(json!({"candidates": [
                        {"query": TRACK_ALT_URL, "store_id": "1", "title": "Track",
                         "kind": "track", "urls": [TRACK_ALT_URL]},
                        {"query": "https://example.com/new", "store_id": null,
                         "title": "New", "kind": "track"},
                    ], "next_page": 2}))
                }),
            )
            .route(
                "/nrs-store/v1/lookup",
                get(|Query(q): Query<HashMap<String, String>>| async move {
                    match q["query"].as_str() {
                        TRACK_URL | TRACK_ALT_URL => Ok(Json(json!({"store_id": "1"}))),
                        ALBUM_URL => Ok(Json(json!({"store_id": "2"}))),
                        ALBUM_EDITION_URL => Ok(Json(json!({"store_id": "3"}))),
                        _ => Err((
                            StatusCode::NOT_FOUND,
                            Json(json!({"code": "not_found", "message": "no"})),
                        )),
                    }
                }),
            )
            .route(
                "/nrs-store/v1/entries/{id}",
                get(|Path(id): Path<String>| async move {
                    let mut meta = match id.as_str() {
                        "1" => track(),
                        "2" => album(),
                        _ => album_edition(),
                    };
                    meta["extra"] = json!({});
                    Json(meta)
                }),
            )
            .route(
                "/nrs-store/v1/entries/{id}/suggested-relations",
                get(
                    |Path(id): Path<String>, Query(q): Query<HashMap<String, String>>| async move {
                        let both = q.get("directions").map(String::as_str) == Some("both");
                        let suggestions = match (id.as_str(), both) {
                            ("1", true) => vec![
                                json!({"kind": "contains", "direction": "incoming",
                                    "target_store_id": "2", "target": album(),
                                    "confidence": 1.0, "evidence": "tracklist track 1"}),
                                json!({"kind": "contains", "direction": "incoming",
                                    "target_store_id": "3", "target": album_edition(),
                                    "confidence": 1.0, "evidence": "tracklist track 1"}),
                            ],
                            ("2", _) => vec![json!({"kind": "contains", "direction": "outgoing",
                                "target_store_id": "1", "target": track(),
                                "confidence": 1.0, "evidence": "tracklist track 1"})],
                            _ => vec![],
                        };
                        Json(json!({"suggestions": suggestions}))
                    },
                ),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        format!("http://{address}")
    }

    async fn state_with(store: nrs_store::Store) -> Arc<AppState> {
        let snapshot = store.load_snapshot().unwrap().0;
        Arc::new(AppState {
            snapshot,
            store: Some(std::sync::Mutex::new(TrackedStore::new(store))),
            // Nothing listens on the discard port.
            anime_store: HttpEntryStore::new("http://127.0.0.1:9").unwrap(),
            music_store: HttpEntryStore::new(&mock_music_store().await).unwrap(),
            music_store_url: None,
            anime_store_url: None,
            scores_cache: Default::default(),
            kind_hints: Default::default(),
            entry_index: Default::default(),
            anime_songs: Default::default(),
        })
    }

    fn search_query(q: &str) -> Query<StoreSearchQuery> {
        Query(StoreSearchQuery {
            q: q.into(),
            limit: None,
        })
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn search_marks_entries_bound_under_any_store_url() {
        let mut store = nrs_store::Store::open_in_memory().unwrap();
        let bound = store
            .add_entry("url", TRACK_ALT_URL, Some("Track"))
            .unwrap();
        let state = state_with(store).await;

        let response = stores_search(State(state), search_query("track"))
            .await
            .unwrap()
            .0;
        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].store, StoreName::Music);
        assert_eq!(
            response.results[0].entry_id.as_deref(),
            Some(bound.0.as_str())
        );
        // The unreachable anime store is reported, not fatal.
        assert_eq!(response.errors.len(), 1);
        assert!(response.errors[0].starts_with("anime store:"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn discover_marks_bound_candidates() {
        let mut store = nrs_store::Store::open_in_memory().unwrap();
        let bound = store
            .add_entry("url", TRACK_ALT_URL, Some("Track"))
            .unwrap();
        let state = state_with(store).await;
        let discover = |q: Option<&str>, season: Option<&str>| {
            store_discover(
                State(state.clone()),
                Path(StoreName::Music),
                Query(DiscoverQuery {
                    q: q.map(String::from),
                    season: season.map(String::from),
                    kind: None,
                    page: None,
                    limit: None,
                }),
            )
        };

        let page = discover(Some("track"), None).await.unwrap().0;
        assert_eq!(page.next_page, Some(2));
        assert_eq!(
            page.candidates[0].entry_id.as_deref(),
            Some(bound.0.as_str())
        );
        assert_eq!(page.candidates[1].entry_id, None);

        for (q, season) in [
            (None, None),
            (Some("a"), Some("2026-fall")),
            (Some(" "), None),
        ] {
            let result = discover(q, season).await;
            assert_eq!(result.err().unwrap().0, StatusCode::BAD_REQUEST);
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn adopt_then_add_the_album_a_track_is_on() {
        let state = state_with(nrs_store::Store::open_in_memory().unwrap()).await;
        let adopt = |state: Arc<AppState>| {
            entry_adopt(
                State(state),
                Json(AdoptRequest {
                    store: StoreName::Music,
                    store_id: "1".into(),
                }),
            )
        };
        let track_id = adopt(state.clone()).await.unwrap().0.id.unwrap();
        assert_eq!(adopt(state.clone()).await.unwrap().0.id.unwrap(), track_id);
        {
            let store = state.store.as_ref().unwrap().lock().unwrap();
            assert_eq!(
                store.find_entry("url", TRACK_URL).unwrap(),
                Some(EntryId(track_id.clone()))
            );
            assert_eq!(
                store
                    .entry_kinds()
                    .unwrap()
                    .get(&track_id)
                    .map(String::as_str),
                Some("track")
            );
        }

        let related = entry_related(State(state.clone()), Path(track_id.clone()))
            .await
            .unwrap()
            .0;
        // Both editions of the album are one suggestion.
        assert_eq!(related.suggestions.len(), 1);
        let suggestion = &related.suggestions[0];
        assert_eq!(suggestion.direction, Direction::Incoming);
        assert_eq!(suggestion.target.title, "Album");
        assert_eq!(suggestion.editions.len(), 2);
        assert_eq!(suggestion.target_entry_id, None);
        assert!(!suggestion.relation_exists);

        let add = |state: Arc<AppState>| {
            entry_related_add(
                State(state),
                Path(track_id.clone()),
                Json(RelatedAddRequest {
                    items: vec![RelatedPick {
                        store_id: "2".into(),
                        kind: "contains".into(),
                        direction: Direction::Incoming,
                        transformation: None,
                    }],
                }),
            )
        };
        let added = add(state.clone()).await.unwrap().0;
        assert_eq!((added.entries_added, added.relations_added), (1, 1));
        let again = add(state.clone()).await.unwrap().0;
        assert_eq!((again.entries_added, again.relations_added), (0, 0));

        let related = entry_related(State(state.clone()), Path(track_id.clone()))
            .await
            .unwrap()
            .0;
        let album_id = related.suggestions[0].target_entry_id.clone().unwrap();
        assert!(related.suggestions[0].relation_exists);
        let store = state.store.as_ref().unwrap().lock().unwrap();
        let relations = store.relations_for_entry(&EntryId(track_id)).unwrap();
        assert_eq!(relations.len(), 1);
        assert_eq!(relations[0].kind, RelKind::Contains);
        assert_eq!(relations[0].from, EntryId(album_id));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn related_prefers_the_edition_nrs_has() {
        let mut store = nrs_store::Store::open_in_memory().unwrap();
        let track = store.add_entry("url", TRACK_URL, Some("Track")).unwrap();
        let limited = store
            .add_entry("url", ALBUM_EDITION_URL, Some("Album (Limited)"))
            .unwrap();
        let state = state_with(store).await;

        let related = entry_related(State(state.clone()), Path(track.0.clone()))
            .await
            .unwrap()
            .0;
        assert_eq!(related.suggestions.len(), 1);
        let suggestion = &related.suggestions[0];
        assert_eq!(suggestion.target.store_id, "3");
        assert_eq!(
            suggestion.target_entry_id.as_deref(),
            Some(limited.0.as_str())
        );
        assert_eq!(suggestion.editions[1].target.store_id, "2");

        let added = entry_related_add(
            State(state.clone()),
            Path(track.0.clone()),
            Json(RelatedAddRequest {
                items: vec![RelatedPick {
                    store_id: "3".into(),
                    kind: "contains".into(),
                    direction: Direction::Incoming,
                    transformation: None,
                }],
            }),
        )
        .await
        .unwrap()
        .0;
        assert_eq!((added.entries_added, added.relations_added), (0, 1));
        let related = entry_related(State(state), Path(track.0)).await.unwrap().0;
        assert!(related.suggestions[0].relation_exists);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn related_add_rejects_a_pick_the_store_does_not_suggest() {
        let mut store = nrs_store::Store::open_in_memory().unwrap();
        let track = store.add_entry("url", TRACK_URL, Some("Track")).unwrap();
        let state = state_with(store).await;
        let result = entry_related_add(
            State(state),
            Path(track.0),
            Json(RelatedAddRequest {
                items: vec![RelatedPick {
                    store_id: "2".into(),
                    kind: "contains".into(),
                    direction: Direction::Outgoing,
                    transformation: None,
                }],
            }),
        )
        .await;
        assert_eq!(result.err().unwrap().0, StatusCode::BAD_REQUEST);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn entry_search_finds_entries_by_store_alias() {
        let mut store = nrs_store::Store::open_in_memory().unwrap();
        // Titled unlike anything typed: only the store's search finds it.
        let aliased = store
            .add_entry("url", TRACK_ALT_URL, Some("Toraku"))
            .unwrap();
        let titled = store.add_entry("none", "x", Some("Other alias")).unwrap();
        let state = state_with(store).await;

        let response = super::super::entries_index(
            State(state),
            Query(super::super::EntriesQuery {
                q: Some("alias".into()),
                offset: None,
                limit: None,
            }),
        )
        .await
        .unwrap()
        .0;
        let ids: Vec<&str> = response.entries.iter().map(|e| e.id.as_str()).collect();
        // A title match ranks above an alias hit.
        assert_eq!(ids, [titled.0.as_str(), aliased.0.as_str()]);
        assert_eq!(response.total, 2);
        // The unreachable anime store is reported, not fatal.
        assert_eq!(response.errors.len(), 1);
    }

    #[test]
    fn derivation_type_follows_store_evidence() {
        assert_eq!(suggested_transformation("musiclib cover"), "cover");
        assert_eq!(suggested_transformation("musiclib arrangement"), "arrangement");
        assert_eq!(suggested_transformation("musiclib remix"), "remix");
        assert_eq!(suggested_transformation("something else"), "remix");
    }
}
