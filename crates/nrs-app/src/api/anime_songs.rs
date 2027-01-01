//! "Opening 2 of …" link suggestions: songs musiclib knows an anime use
//! for (AnisongDB, `extra.anime` of its `resolve`), where that anime is an
//! NRS entry and nothing links the two yet. Accepting one adds the
//! `feature_music` relation from the anime to the song; nothing is added
//! otherwise.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::Json;
use nrs_core::{EntryId, RelKind};
use nrs_entry_store::{Direction, Directions, EntryStore as _, HttpEntryStore};
use serde::{Deserialize, Serialize};

use super::adopt::StoreName;
use super::credit_suggestions::MusicCredit;
use super::{api_error, kind_hints, store_error, ApiError, ApiResult, EntrySummary};
use crate::{build_relation, dah_params_json, AppState, TrackedStore};

/// How long a store's answer about one URL is reused.
const TTL: Duration = Duration::from_secs(24 * 60 * 60);
const WORKERS: usize = 8;

type ApiErr = (StatusCode, Json<ApiError>);

/// One use of a song in an anime, as musiclib lists it.
#[derive(Debug, Clone, Deserialize)]
struct Use {
    ann_song_id: i64,
    kind: String,
    #[serde(default)]
    number: i64,
    #[serde(default)]
    song_name: String,
    #[serde(default)]
    song_artist: String,
    #[serde(default)]
    vintage: Option<String>,
    ids: Ids,
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
struct Ids {
    #[serde(default)]
    mal: Option<i64>,
    #[serde(default)]
    anilist: Option<i64>,
}

impl Ids {
    /// The MyAnimeList or AniList id in an anime's page URL.
    fn of_url(url: &str) -> Self {
        let number = |prefix: &str| {
            url.strip_prefix(prefix)
                .and_then(|id| id.split(['/', '?', '#']).next())
                .and_then(|id| id.parse().ok())
        };
        Self {
            mal: number("https://myanimelist.net/anime/"),
            anilist: number("https://anilist.co/anime/"),
        }
    }

    fn matches(self, other: Self) -> bool {
        let same = |a: Option<i64>, b: Option<i64>| a.is_some() && a == b;
        same(self.mal, other.mal) || same(self.anilist, other.anilist)
    }
}

/// What musiclib says about the song an NRS entry is bound to.
#[derive(Debug, Clone, Default)]
pub(super) struct Song {
    pub(super) store_id: String,
    uses: Vec<Use>,
    pub(super) kind: String,
    pub(super) credits: Vec<MusicCredit>,
    /// The URLs and ids musiclib knows it by.
    pub(super) urls: Vec<String>,
    pub(super) tracks: usize,
}

/// What musiclib links a song to: the releases listing it and the songs it
/// is a version of, each by the URLs it is known by.
#[derive(Debug, Clone, Default)]
struct Links {
    albums: Vec<Vec<String>>,
    originals: Vec<(String, Vec<String>)>,
}

type Cached<T> = Mutex<HashMap<String, (Instant, T)>>;

/// Store answers, by entry URL (`links` by musiclib id).
#[derive(Default)]
pub(crate) struct AnimeSongCache {
    songs: Cached<Song>,
    /// Held while asking for songs, so that two lists wanting the same ones
    /// ask once.
    fetching: Mutex<()>,
    links: Cached<Links>,
}

/// `keys`' answers from `cache`, asking `fetch` for the missing ones a few
/// at a time. The second value counts the keys that could not be asked.
fn cached<T: Clone + Send>(
    cache: &Cached<T>,
    keys: &BTreeSet<String>,
    fetch: impl Fn(&str) -> nrs_entry_store::Result<T> + Sync,
) -> (HashMap<String, T>, usize) {
    let mut found = HashMap::new();
    let mut missing = Vec::new();
    {
        let cache = cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        for key in keys {
            match cache.get(key) {
                Some((at, value)) if at.elapsed() < TTL => {
                    found.insert(key.clone(), value.clone());
                }
                _ => missing.push(key),
            }
        }
    }
    let per_worker = missing.len().div_ceil(WORKERS).max(1);
    let fetched: Vec<(&String, nrs_entry_store::Result<T>)> = std::thread::scope(|scope| {
        let workers: Vec<_> = missing
            .chunks(per_worker)
            .map(|chunk| {
                let fetch = &fetch;
                scope.spawn(move || {
                    chunk
                        .iter()
                        .map(|key| (*key, fetch(key)))
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        workers
            .into_iter()
            .flat_map(|worker| worker.join().unwrap_or_default())
            .collect()
    });
    let mut failed = 0;
    let mut cache = cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    for (key, value) in fetched {
        match value {
            Ok(value) => {
                cache.insert(key.clone(), (Instant::now(), value.clone()));
                found.insert(key.clone(), value);
            }
            Err(_) => failed += 1,
        }
    }
    (found, failed)
}

impl AnimeSongCache {
    /// What musiclib says about each of `urls`, and how many could not be
    /// asked.
    pub(super) fn songs(
        &self,
        urls: &BTreeSet<String>,
        client: &HttpEntryStore,
    ) -> (HashMap<String, Song>, usize) {
        let _one_at_a_time = self
            .fetching
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cached(&self.songs, urls, |url| fetch_song(client, url))
    }
}

fn fetch_song(client: &HttpEntryStore, url: &str) -> nrs_entry_store::Result<Song> {
    let Some(found) = client.lookup(url)? else {
        return Ok(Song::default());
    };
    let mut meta = client.resolve(&found.store_id)?;
    let uses = serde_json::from_value(meta.extra["anime"].take()).unwrap_or_default();
    let credits = serde_json::from_value(meta.extra["credits"].take()).unwrap_or_default();
    let urls = meta.extra["sources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|source| source["identifier"].as_str().map(str::to_string))
        .collect();
    let tracks = meta.extra["tracklist"].as_array().map_or(0, Vec::len);
    Ok(Song {
        store_id: found.store_id,
        uses,
        kind: meta.kind,
        credits,
        urls,
        tracks,
    })
}

fn fetch_links(client: &HttpEntryStore, store_id: &str) -> nrs_entry_store::Result<Links> {
    let mut links = Links::default();
    for suggestion in client.suggest_relations(store_id, Directions::Both)? {
        if suggestion.direction != Direction::Incoming {
            continue;
        }
        let urls = suggestion.target.map_or_else(Vec::new, |target| {
            target
                .canonical_url
                .into_iter()
                .chain(target.urls)
                .collect()
        });
        match suggestion.kind.as_str() {
            "contains" => links.albums.push(urls),
            "remix" => links.originals.push((suggestion.target_store_id, urls)),
            _ => {}
        }
    }
    Ok(links)
}

/// The NRS side of the question, read in one go.
struct Library {
    /// Display title by entry id.
    titles: HashMap<String, String>,
    /// Music entries: entry id to bound URL.
    music: BTreeMap<String, String>,
    /// Anime entries: entry id to bound URL.
    anime: BTreeMap<String, String>,
    /// Bound URL to entry id, over every URL entry.
    by_url: HashMap<String, String>,
    relations: Vec<(RelKind, String, String)>,
    dismissed: BTreeSet<(String, String)>,
}

impl Library {
    fn load(state: &AppState, store: &TrackedStore) -> Result<Self, ApiErr> {
        let hints = kind_hints(state, store)?;
        let mut library = Library {
            titles: HashMap::new(),
            music: BTreeMap::new(),
            anime: BTreeMap::new(),
            by_url: HashMap::new(),
            relations: store
                .relations()
                .map_err(|error| store_error("load relations", error))?
                .into_iter()
                .map(|r| (r.kind, r.from.0, r.to.0))
                .collect(),
            dismissed: store
                .dismissed_suggestions()
                .map_err(|error| store_error("load dismissed suggestions", error))?,
        };
        for entry in store
            .list_entries()
            .map_err(|error| store_error("load entries", error))?
        {
            let summary = EntrySummary::new(&entry, &hints);
            let id = entry.id.0;
            library.titles.insert(id.clone(), summary.title);
            if entry.store != "url" {
                continue;
            }
            let url = entry.store_id;
            library.by_url.insert(url.clone(), id.clone());
            match StoreName::of_url(&url) {
                StoreName::Anime => {
                    // Manga, novels and visual novels have no openings.
                    if !url.contains("/manga/") && !url.contains("vndb.org") {
                        library.anime.insert(id, url);
                    }
                }
                // Not filtered by kind: NRS infers "album" for many
                // tracks. Releases and artists just have no anime uses.
                StoreName::Music => {
                    library.music.insert(id, url);
                }
            }
        }
        Ok(library)
    }

    /// The entries with a relation to `anime`. Not the franchise that
    /// `contains` it: that holds the franchise's songs too, linked or not.
    fn linked(&self, anime: &str) -> BTreeSet<&str> {
        self.relations
            .iter()
            .filter_map(|(kind, from, to)| {
                if from == anime {
                    Some(to.as_str())
                } else if to == anime && *kind != RelKind::Contains {
                    Some(from.as_str())
                } else {
                    None
                }
            })
            .collect()
    }

    /// `ids` and every release holding one of them, through `contains`.
    fn with_containers<'a>(&'a self, ids: impl IntoIterator<Item = &'a str>) -> BTreeSet<&'a str> {
        let mut out: BTreeSet<&str> = ids.into_iter().collect();
        let mut queue: Vec<&str> = out.iter().copied().collect();
        while let Some(id) = queue.pop() {
            for (kind, from, to) in &self.relations {
                if *kind == RelKind::Contains && to == id && out.insert(from) {
                    queue.push(from);
                }
            }
        }
        out
    }

    /// `id` and every entry NRS records as a version of it.
    fn versions<'a>(&'a self, id: &'a str) -> BTreeSet<&'a str> {
        let mut out = BTreeSet::from([id]);
        let mut queue = vec![id];
        while let Some(id) = queue.pop() {
            for (kind, from, to) in &self.relations {
                if *kind != RelKind::DerivedFrom {
                    continue;
                }
                for (here, there) in [(from, to), (to, from)] {
                    if here == id && out.insert(there) {
                        queue.push(there);
                    }
                }
            }
        }
        out
    }

    fn entry_of_urls(&self, urls: &[String]) -> Option<&str> {
        urls.iter()
            .find_map(|url| self.by_url.get(url))
            .map(String::as_str)
    }
}

/// A title without what tells versions apart: bracketed and dash-led
/// suffixes, case and punctuation.
fn base_title(title: &str) -> String {
    let mut depth = 0usize;
    let mut out = String::new();
    let title = title.split(" - ").next().unwrap_or(title);
    for c in title.chars() {
        match c {
            '(' | '（' | '[' | '［' | '【' | '〔' => depth += 1,
            ')' | '）' | ']' | '］' | '】' | '〕' => depth = depth.saturating_sub(1),
            c if depth == 0 && c.is_alphanumeric() => out.extend(c.to_lowercase()),
            _ => {}
        }
    }
    out
}

/// "Opening 2", "Ending 1, insert song", ...
fn label(uses: &[&Use]) -> String {
    let parts: BTreeSet<(u8, i64)> = uses
        .iter()
        .map(|u| match u.kind.as_str() {
            "opening" => (0, u.number),
            "ending" => (1, u.number),
            _ => (2, 0),
        })
        .collect();
    let text = parts
        .into_iter()
        .map(|(kind, number)| {
            let name = ["opening", "ending", "insert song"][usize::from(kind)];
            match number {
                0 => name.to_string(),
                n => format!("{name} {n}"),
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    let mut chars = text.chars();
    chars.next().map_or_else(String::new, |first| {
        first.to_uppercase().chain(chars).collect()
    })
}

#[derive(Serialize)]
pub(crate) struct AnimeSongSuggestion {
    song: EntryRef,
    anime: EntryRef,
    label: String,
    /// Title, byline and season as AnisongDB writes them.
    song_name: String,
    song_artist: String,
    vintage: Option<String>,
    /// Another version of the song that is linked already; nothing is
    /// offered to add then.
    linked_version: Option<EntryRef>,
}

#[derive(Serialize, Clone)]
pub(super) struct EntryRef {
    pub(super) id: String,
    pub(super) title: String,
}

#[derive(Serialize)]
pub(crate) struct AnimeSongsResponse {
    suggestions: Vec<AnimeSongSuggestion>,
    /// Entries a store could not be asked about.
    failed: usize,
}

/// Which suggestions to work out.
enum Scope<'a> {
    All,
    Song(&'a str),
    Anime(&'a str),
}

/// The open suggestions of `scope`. Blocking: asks the stores.
fn suggest(
    library: &Library,
    scope: Scope,
    cache: &AnimeSongCache,
    music_store: &HttpEntryStore,
) -> (Vec<AnimeSongSuggestion>, usize) {
    // Every anime entry is bound by its MyAnimeList (or AniList) page.
    let anime: Vec<(&str, Ids)> = library
        .anime
        .iter()
        .filter(|(id, _)| !matches!(scope, Scope::Anime(only) if only != id.as_str()))
        .map(|(id, url)| (id.as_str(), Ids::of_url(url)))
        .collect();
    let song_urls: BTreeSet<String> = library
        .music
        .iter()
        .filter(|(id, _)| !matches!(scope, Scope::Song(only) if only != id.as_str()))
        .map(|(_, url)| url.clone())
        .collect();
    if anime.is_empty() || song_urls.is_empty() {
        return (Vec::new(), 0);
    }
    let (mut songs, mut failed) = cache.songs(&song_urls, music_store);
    if songs.values().all(|song| song.uses.is_empty()) {
        return (Vec::new(), failed);
    }
    // (anime, song) with the uses that join them.
    let mut candidates: Vec<(&str, &str, Vec<Use>)> = Vec::new();
    for (anime, ids) in &anime {
        for (id, url) in &library.music {
            let Some(song) = songs.get(url) else {
                continue;
            };
            let uses: Vec<Use> = song
                .uses
                .iter()
                .filter(|u| ids.matches(u.ids))
                .cloned()
                .collect();
            if !uses.is_empty() && !library.linked(anime).contains(id.as_str()) {
                candidates.push((anime, id, uses));
            }
        }
    }
    if candidates.is_empty() {
        return (Vec::new(), failed);
    }

    // What is linked to those anime may be a version of a candidate.
    let linked_urls: BTreeSet<String> = candidates
        .iter()
        .flat_map(|(anime, ..)| library.linked(anime))
        .filter_map(|id| library.music.get(id))
        .cloned()
        .collect();
    let (linked_songs, linked_failed) = cache.songs(&linked_urls, music_store);
    failed += linked_failed;
    songs.extend(linked_songs);
    let store_ids: BTreeSet<String> = candidates
        .iter()
        .filter_map(|(_, id, _)| library.music.get(*id))
        .chain(&linked_urls)
        .filter_map(|url| songs.get(url))
        .filter(|song| !song.store_id.is_empty())
        .map(|song| song.store_id.clone())
        .collect();
    let (links, links_failed) = cached(&cache.links, &store_ids, |id| {
        fetch_links(music_store, id)
    });
    failed += links_failed;

    let song_of = |id: &str| library.music.get(id).and_then(|url| songs.get(url));
    let links_of = |id: &str| song_of(id).and_then(|song| links.get(&song.store_id));
    let entry_ref = |id: &str| EntryRef {
        id: id.to_string(),
        title: library.titles.get(id).cloned().unwrap_or_default(),
    };

    let mut seen: HashSet<(&str, String)> = HashSet::new();
    let mut out = Vec::new();
    for (anime, id, uses) in &candidates {
        if library
            .dismissed
            .contains(&(id.to_string(), anime.to_string()))
        {
            continue;
        }
        let Some(own) = song_of(id) else {
            continue;
        };
        // Two entries for one musiclib song are suggested once.
        if !seen.insert((anime, own.store_id.clone())) {
            continue;
        }
        let linked = library.linked(anime);
        let albums = links_of(id)
            .into_iter()
            .flat_map(|links| &links.albums)
            .filter_map(|urls| library.entry_of_urls(urls));
        let holding = library.with_containers(albums.chain([*id]));
        if holding.iter().any(|entry| linked.contains(entry)) {
            continue;
        }

        let mut versions = library.versions(id);
        if let Some(own_links) = links_of(id) {
            for (_, urls) in &own_links.originals {
                if let Some(original) = library.entry_of_urls(urls) {
                    versions.extend(library.versions(original));
                }
            }
        }
        let title = base_title(&entry_ref(id).title);
        let names: HashSet<String> = uses
            .iter()
            .map(|u| base_title(&u.song_name))
            .chain([title])
            .filter(|name| !name.is_empty())
            .collect();
        for other in &linked {
            let same_song = song_of(other).is_some_and(|song| {
                !song.store_id.is_empty()
                    && (song.store_id == own.store_id
                        || song
                            .uses
                            .iter()
                            .any(|u| uses.iter().any(|mine| mine.ann_song_id == u.ann_song_id)))
            });
            let derived = links_of(other).is_some_and(|links| {
                links
                    .originals
                    .iter()
                    .any(|(original, _)| *original == own.store_id)
            });
            let namesake = library
                .titles
                .get(*other)
                .is_some_and(|title| names.contains(&base_title(title)));
            if same_song || derived || namesake {
                versions.insert(other);
            }
        }
        versions.remove(id);
        let covered = library.with_containers(versions.iter().copied());
        let linked_version = covered.iter().find(|entry| linked.contains(*entry));

        let first = &uses[0];
        out.push(AnimeSongSuggestion {
            song: entry_ref(id),
            anime: entry_ref(anime),
            label: label(&uses.iter().collect::<Vec<_>>()),
            song_name: first.song_name.clone(),
            song_artist: first.song_artist.clone(),
            vintage: first.vintage.clone(),
            linked_version: linked_version.map(|entry| entry_ref(entry)),
        });
    }
    out.sort_by(|a, b| {
        (&a.anime.title, &a.anime.id, &a.label, &a.song.title).cmp(&(
            &b.anime.title,
            &b.anime.id,
            &b.label,
            &b.song.title,
        ))
    });
    (out, failed)
}

fn locked(state: &AppState) -> Result<std::sync::MutexGuard<'_, TrackedStore>, ApiErr> {
    state
        .store
        .as_ref()
        .ok_or_else(|| {
            api_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "song suggestions require database mode",
            )
        })?
        .lock()
        .map_err(|_| api_error(StatusCode::INTERNAL_SERVER_ERROR, "store lock poisoned"))
}

/// The suggestions for one entry (a song's or an anime's), or all of them.
async fn suggestions(
    state: &Arc<AppState>,
    entry: Option<String>,
) -> Result<AnimeSongsResponse, ApiErr> {
    let library = {
        let store = locked(state)?;
        Library::load(state, &store)?
    };
    let state = state.clone();
    let (suggestions, failed) = tokio::task::spawn_blocking(move || {
        let scope = match entry.as_deref() {
            None => Scope::All,
            Some(id) if library.anime.contains_key(id) => Scope::Anime(id),
            Some(id) => Scope::Song(id),
        };
        suggest(
            &library,
            scope,
            &state.anime_songs,
            &state.music_store,
        )
    })
    .await
    .map_err(|error| store_error("look for anime songs", error))?;
    Ok(AnimeSongsResponse {
        suggestions,
        failed,
    })
}

#[derive(Deserialize)]
pub(crate) struct AnimeSongsQuery {
    entry: Option<String>,
}

pub(crate) async fn anime_songs(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AnimeSongsQuery>,
) -> ApiResult<AnimeSongsResponse> {
    suggestions(&state, query.entry).await.map(Json)
}

#[derive(Deserialize)]
pub(crate) struct AnimeSongPick {
    song: String,
    anime: String,
}

#[derive(Serialize)]
pub(crate) struct Done {
    ok: bool,
}

/// Records one suggested link. It must still be on offer.
pub(crate) async fn anime_song_add(
    State(state): State<Arc<AppState>>,
    Json(pick): Json<AnimeSongPick>,
) -> ApiResult<Done> {
    let offered = suggestions(&state, Some(pick.song.clone())).await?;
    if !offered.suggestions.iter().any(|s| {
        s.song.id == pick.song && s.anime.id == pick.anime && s.linked_version.is_none()
    }) {
        return Err(api_error(
            StatusCode::CONFLICT,
            "this link is no longer suggested",
        ));
    }
    let mut store = locked(&state)?;
    let (anime, song) = (EntryId(pick.anime), EntryId(pick.song));
    // Checked again under the lock, so a double click adds one link.
    if store
        .relations_for_entry(&song)
        .map_err(|error| store_error("load relations", error))?
        .iter()
        .any(|r| r.from == anime || r.to == anime)
    {
        return Ok(Json(Done { ok: true }));
    }
    let fields = HashMap::from([
        ("kind".to_string(), "feature_music".to_string()),
        ("from_entry".to_string(), anime.0.clone()),
        ("to_entry".to_string(), song.0.clone()),
    ]);
    let relation = build_relation("feature_music", anime, song, &fields)
        .map_err(|error| api_error(StatusCode::BAD_REQUEST, error))?;
    let id = store
        .add_relation(
            relation.kind,
            &relation.from,
            &relation.to,
            &relation.transform,
        )
        .map_err(|error| store_error("add relation", error))?;
    if let Err(error) = store.set_relation_dah(&id, &dah_params_json(&fields)) {
        let _ = store.delete_relation(&id);
        return Err(store_error("save relation metadata", error));
    }
    Ok(Json(Done { ok: true }))
}

fn set_dismissed(state: &AppState, pick: AnimeSongPick, dismissed: bool) -> ApiResult<Done> {
    locked(state)?
        .set_suggestion_dismissed(&EntryId(pick.song), &EntryId(pick.anime), dismissed)
        .map_err(|error| store_error("save dismissal", error))?;
    Ok(Json(Done { ok: true }))
}

pub(crate) async fn anime_song_dismiss(
    State(state): State<Arc<AppState>>,
    Json(pick): Json<AnimeSongPick>,
) -> ApiResult<Done> {
    set_dismissed(&state, pick, true)
}

pub(crate) async fn anime_song_restore(
    State(state): State<Arc<AppState>>,
    Json(pick): Json<AnimeSongPick>,
) -> ApiResult<Done> {
    set_dismissed(&state, pick, false)
}

#[cfg(test)]
mod tests;
