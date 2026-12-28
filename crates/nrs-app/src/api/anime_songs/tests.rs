use super::*;

use axum::response::IntoResponse as _;

use axum::extract::Path;
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};

const ANIME: &str = "https://myanimelist.net/anime/5";

fn song_url(n: u32) -> String {
    format!("https://youtu.be/song{n}")
}

/// Songs 1-4 are uses of anime 5: opening 1, opening 1 (another cut, the
/// same AnisongDB song), ending 2, and an insert. Song 5 has none.
async fn mock_stores() -> String {
    let router = Router::new()
        .route(
            "/nrs-store/v1/capabilities",
            get(|| async {
                Json(json!({"store": "musiclib", "protocol_version": "0.5",
                    "operations": {"resolve": true, "lookup": true,
                        "ingest": false, "suggest_relations": true},
                    "jobs": {"streaming": false}}))
            }),
        )
        .route(
            "/nrs-store/v1/lookup",
            get(|Query(q): Query<HashMap<String, String>>| async move {
                let url = &q["query"];
                match url.strip_prefix("https://youtu.be/song") {
                    Some(n) => Json(json!({"store_id": n})).into_response(),
                    None => StatusCode::NOT_FOUND.into_response(),
                }
            }),
        )
        .route(
            "/nrs-store/v1/entries/{id}",
            get(|Path(id): Path<String>| async move {
                let uses = |ann: u32, kind: &str, number: u32| {
                    json!([{"ann_song_id": ann, "kind": kind, "number": number,
                        "song_name": format!("Song {ann}"), "song_artist": "A",
                        "ids": {"mal": 5}}])
                };
                let anime: Value = match id.as_str() {
                    "1" | "2" => uses(1, "opening", 1),
                    "3" => uses(3, "ending", 2),
                    "4" => uses(4, "insert", 0),
                    _ => json!([]),
                };
                Json(json!({"store_id": id, "title": "t", "kind": "track",
                    "extra": {"anime": anime}}))
            }),
        )
        .route(
            "/nrs-store/v1/entries/{id}/suggested-relations",
            get(|Path(id): Path<String>| async move {
                // Song 3 is on an album.
                let suggestions = match id.as_str() {
                    "3" => vec![json!({"kind": "contains", "direction": "incoming",
                        "target_store_id": "9", "confidence": 1.0, "evidence": "",
                        "target": {"store_id": "9", "title": "Album", "kind": "album",
                            "urls": ["https://musicbrainz.org/release/a"]}})],
                    _ => vec![],
                };
                Json(json!({"suggestions": suggestions}))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{address}")
}

struct Fixture {
    state: Arc<AppState>,
    anime: String,
    album: String,
    songs: Vec<String>,
}

async fn fixture(link: impl FnOnce(&mut nrs_store::Store, &Fixture)) -> Fixture {
    let mut store = nrs_store::Store::open_in_memory().unwrap();
    let mut add = |url: &str, title: &str| {
        store.add_entry("url", url, Some(title)).unwrap().0
    };
    let anime = add(ANIME, "Show");
    let album = add("https://musicbrainz.org/release/a", "Album");
    let songs = (1..=5)
        .map(|n| add(&song_url(n), &format!("Track {n}")))
        .collect();
    let url = mock_stores().await;
    let mut fixture = Fixture {
        state: Arc::new(AppState {
            snapshot: store.load_snapshot().unwrap().0,
            store: None,
            // Nothing listens on the discard port: the URL alone is used.
            anime_store: HttpEntryStore::new("http://127.0.0.1:9").unwrap(),
            music_store: HttpEntryStore::new(&url).unwrap(),
            music_store_url: None,
            anime_store_url: None,
            scores_cache: Default::default(),
            kind_hints: Default::default(),
            entry_index: Default::default(),
            anime_songs: Default::default(),
        }),
        anime,
        album,
        songs,
    };
    link(&mut store, &fixture);
    Arc::get_mut(&mut fixture.state).unwrap().store =
        Some(Mutex::new(TrackedStore::new(store)));
    fixture
}

/// `(song number, label, covered by song number)`, by song.
async fn open(f: &Fixture, entry: Option<&str>) -> Vec<(usize, String, Option<usize>)> {
    let number = |id: &str| f.songs.iter().position(|s| s == id).unwrap() + 1;
    let mut out: Vec<_> = suggestions(&f.state, entry.map(str::to_string))
        .await
        .unwrap()
        .suggestions
        .into_iter()
        .map(|s| {
            let covered = s.linked_version.map(|v| number(&v.id));
            (number(&s.song.id), s.label, covered)
        })
        .collect();
    out.sort();
    out
}

fn contribute(store: &mut nrs_store::Store, kind: RelKind, from: &str, to: &str) {
    store
        .add_relation(
            kind,
            &EntryId(from.into()),
            &EntryId(to.into()),
            &nrs_core::Transform::Scalar(0.2),
        )
        .unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn suggests_each_use_until_it_is_added_or_dismissed() {
    let f = fixture(|_, _| {}).await;
    let all = [
        (1, "Opening 1".to_string(), None),
        (2, "Opening 1".to_string(), None),
        (3, "Ending 2".to_string(), None),
        (4, "Insert song".to_string(), None),
    ];
    assert_eq!(open(&f, None).await, all);
    assert_eq!(open(&f, Some(&f.anime)).await, all);
    assert_eq!(open(&f, Some(&f.songs[2])).await, all[2..3]);
    assert!(open(&f, Some(&f.songs[4])).await.is_empty());

    let pick = |n: usize| {
        Json(AnimeSongPick {
            song: f.songs[n - 1].clone(),
            anime: f.anime.clone(),
        })
    };
    let state = || State(f.state.clone());
    anime_song_add(state(), pick(1)).await.unwrap();
    anime_song_dismiss(state(), pick(4)).await.unwrap();
    // The other cut of the opening now points at the linked one.
    assert_eq!(
        open(&f, None).await,
        [(2, "Opening 1".to_string(), Some(1)), all[2].clone()]
    );
    assert!(anime_song_add(state(), pick(1)).await.is_err());
    assert!(anime_song_add(state(), pick(2)).await.is_err());
    assert!(anime_song_add(state(), pick(4)).await.is_err());

    let relations = locked(&f.state).unwrap().relations().unwrap();
    assert_eq!(relations.len(), 1);
    assert_eq!(relations[0].kind, RelKind::FeatureMusic);
    assert_eq!(relations[0].from.0, f.anime);
    assert_eq!(
        serde_json::to_value(&relations[0].transform).unwrap(),
        json!({"Regional": {"music": 0.2_f32}})
    );

    anime_song_restore(state(), pick(4)).await.unwrap();
    assert_eq!(open(&f, Some(&f.songs[3])).await, all[3..]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_link_through_a_release_or_version_counts() {
    // The anime features the album musiclib lists song 3 on, the album NRS
    // says holds song 4, and a song NRS derives song 1 from.
    let f = fixture(|store, f| {
        contribute(store, RelKind::FeatureMusic, &f.anime, &f.album);
        contribute(store, RelKind::Contains, &f.album, &f.songs[3]);
        contribute(store, RelKind::DerivedFrom, &f.songs[4], &f.songs[0]);
        contribute(store, RelKind::FeatureMusic, &f.anime, &f.songs[4]);
    })
    .await;
    assert_eq!(
        open(&f, None).await,
        [
            (1, "Opening 1".to_string(), Some(5)),
            (2, "Opening 1".to_string(), None),
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_franchise_holding_both_is_not_a_link() {
    let f = fixture(|store, f| {
        let franchise = store.add_entry("s", "f", Some("Franchise")).unwrap().0;
        contribute(store, RelKind::Contains, &franchise, &f.anime);
        contribute(store, RelKind::Contains, &franchise, &f.songs[2]);
    })
    .await;
    assert_eq!(
        open(&f, Some(&f.songs[2])).await,
        [(3, "Ending 2".to_string(), None)]
    );
}

#[test]
fn base_titles_drop_version_suffixes() {
    assert_eq!(base_title("Sign (TV size)"), "sign");
    assert_eq!(base_title("Sign - Instrumental"), "sign");
    assert_eq!(base_title("SIGN【Off Vocal】"), "sign");
}

#[test]
fn anime_urls_give_their_ids() {
    let mal = Ids::of_url("https://myanimelist.net/anime/5114");
    assert!(mal.matches(Ids {
        mal: Some(5114),
        anilist: Some(1)
    }));
    assert!(!mal.matches(Ids::of_url("https://myanimelist.net/manga/5114")));
}
