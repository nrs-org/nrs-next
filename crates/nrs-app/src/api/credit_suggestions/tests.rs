use super::*;

use std::sync::Mutex;

use axum::extract::Path;
use axum::response::IntoResponse as _;
use axum::routing::get;
use axum::Router;
use nrs_entry_store::HttpEntryStore;
use serde_json::{json, Value};

const SONG: &str = "https://youtu.be/song";

/// A musiclib artist, bound by `https://musicbrainz.org/artist/{id}`.
fn line(id: &str, roles: Value, billing: Option<&str>) -> Value {
    let roles: Vec<Value> = match roles {
        Value::Array(roles) => roles
            .into_iter()
            .map(|role| match role {
                Value::String(role) => json!({"role": role, "known": true}),
                other => other,
            })
            .collect(),
        _ => Vec::new(),
    };
    json!({"artist": {"store_id": id, "urls": [artist_url(id)]}, "name": id,
        "roles": roles, "billing": billing, "member_of": [], "origin": "provider",
        "source": {"source": "musicbrainz", "identifier": SONG}})
}

fn artist_url(id: &str) -> String {
    format!("https://musicbrainz.org/artist/{id}")
}

/// musiclib with one song, `SONG`, credited as `credits`.
async fn mock_store(credits: Vec<Value>) -> String {
    let router = Router::new()
        .route(
            "/nrs-store/v1/capabilities",
            get(|| async {
                Json(json!({"store": "musiclib", "protocol_version": "0.5",
                    "operations": {"resolve": true, "lookup": true,
                        "ingest": false, "suggest_relations": false},
                    "jobs": {"streaming": false}}))
            }),
        )
        .route(
            "/nrs-store/v1/lookup",
            get(|Query(q): Query<HashMap<String, String>>| async move {
                if q["query"] == SONG {
                    Json(json!({"store_id": "1"})).into_response()
                } else {
                    StatusCode::NOT_FOUND.into_response()
                }
            }),
        )
        .route(
            "/nrs-store/v1/entries/{id}",
            get(move |Path(id): Path<String>| {
                let credits = credits.clone();
                async move {
                    Json(json!({"store_id": id, "title": "t", "kind": "track",
                        "extra": {"credits": credits, "tracklist": [],
                            "sources": [{"identifier": SONG}]}}))
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{address}")
}

struct Fixture {
    state: Arc<AppState>,
    song: String,
    /// By musiclib id.
    artists: HashMap<&'static str, String>,
}

impl Fixture {
    fn store(&self) -> MutexGuard<'_, TrackedStore> {
        locked(&self.state).unwrap()
    }

    fn credit(&self, artist: &str, roles: &str) -> String {
        let fields = HashMap::from([
            ("from_entry".to_string(), self.artists[artist].clone()),
            ("to_entry".to_string(), self.song.clone()),
            ("roles".to_string(), roles.to_string()),
        ]);
        write_credit(&mut self.store(), None, &fields).unwrap()
    }

    fn contains(&self, group: &str, member: &str) {
        self.store()
            .add_relation(
                RelKind::Contains,
                &EntryId(self.artists[group].clone()),
                &EntryId(self.artists[member].clone()),
                &Transform::Scalar(1.0),
            )
            .unwrap();
    }

    /// `(artist, existing, expression)` of the open suggestions.
    async fn open(&self) -> Vec<(String, Option<String>, String)> {
        let mut out: Vec<_> = suggestions(&self.state, None)
            .await
            .unwrap()
            .suggestions
            .into_iter()
            .map(|s| {
                assert_eq!(s.problem, None);
                (s.artist.title, s.existing, s.expression)
            })
            .collect();
        out.sort();
        out
    }

    fn roles(&self) -> Vec<(String, Transform)> {
        let work = EntryId(self.song.clone());
        credit_rows(&self.store(), &work)
            .unwrap()
            .into_iter()
            .map(|row| {
                let params: Value = serde_json::from_str(&row.dah_params.unwrap()).unwrap();
                (params["roles"].as_str().unwrap().to_string(), row.transform)
            })
            .collect()
    }

    fn pick(&self, artist: &str, expression: &str, existing: Option<&str>) -> Json<CreditPick> {
        Json(CreditPick {
            song: self.song.clone(),
            artist: self.artists[artist].clone(),
            expression: expression.to_string(),
            existing: existing.map(str::to_string),
        })
    }

    async fn accept(&self, artist: &str, expression: &str, existing: Option<&str>) -> i64 {
        credit_suggestion_add(
            State(self.state.clone()),
            self.pick(artist, expression, existing),
        )
        .await
        .map_err(|(_, Json(e))| e.error)
        .unwrap()
        .0
        .undo
    }

    async fn undo(&self, undo: i64) -> bool {
        credit_suggestion_undo(State(self.state.clone()), Json(Undo { undo }))
            .await
            .is_ok()
    }
}

/// The song and the artists `ids` as NRS entries, titled by musiclib id.
async fn fixture(ids: &[&'static str], credits: Vec<Value>) -> Fixture {
    let mut store = nrs_store::Store::open_in_memory().unwrap();
    let song = store.add_entry("url", SONG, Some("Song")).unwrap().0;
    let artists = ids
        .iter()
        .map(|id| {
            let entry = store.add_entry("url", &artist_url(id), Some(id)).unwrap().0;
            (*id, entry)
        })
        .collect();
    let url = mock_store(credits).await;
    let state = Arc::new(AppState {
        snapshot: store.load_snapshot().unwrap().0,
        store: Some(Mutex::new(TrackedStore::new(store))),
        // Nothing listens on the discard port.
        anime_store: HttpEntryStore::new("http://127.0.0.1:9").unwrap(),
        music_store: HttpEntryStore::new(&url).unwrap(),
        music_store_url: None,
        anime_store_url: None,
        scores_cache: Default::default(),
        kind_hints: Default::default(),
        entry_index: Default::default(),
        anime_songs: Default::default(),
    });
    Fixture {
        state,
        song,
        artists,
    }
}

fn new(artist: &str, expression: &str) -> (String, Option<String>, String) {
    (artist.to_string(), None, expression.to_string())
}

#[tokio::test(flavor = "multi_thread")]
async fn maps_stated_roles_and_billing() {
    let backing = json!({"role": "vocal", "attributes": ["background vocals"], "known": true});
    let guessed = json!({"role": "composer", "known": true, "guessed": true});
    let f = fixture(
        &["a", "b", "c", "d", "e", "f", "g"],
        vec![
            line("a", json!(["composer", "arranger"]), Some("main")),
            line("b", json!(["lyricist", "writer"]), None),
            line("c", json!(["vocal"]), Some("featured")),
            line("d", json!(["writer"]), Some("main")),
            line("e", json!([backing, guessed, "instrument"]), None),
            line("f", json!([]), Some("uploader")),
            line("g", json!(["remixer"]), Some("main")),
            // Not in NRS.
            line("z", json!(["composer"]), None),
        ],
    )
    .await;
    assert_eq!(
        f.open().await,
        [
            new("a", "compose/2+arrange/2+image/3"),
            new("b", "lyrics"),
            new("c", "vocal+image_feat"),
            new("g", "arrange/2+image/3"),
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn composites_include_their_roles() {
    let all = json!(["composer", "arranger", "lyricist", "vocal"]);
    let f = fixture(&["a", "b"], vec![line("a", all, Some("main"))]).await;
    f.credit("a", "prod+image");
    assert_eq!(
        f.open().await,
        [("a".into(), Some("prod+image".into()), "vocal".into())]
    );
    let f = fixture(
        &["a"],
        vec![line("a", json!(["composer", "vocal"]), Some("main"))],
    )
    .await;
    f.credit("a", "total");
    assert!(f.open().await.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn shared_roles_are_split() {
    let f = fixture(
        &["a", "b"],
        vec![
            line("a", json!(["vocal"]), Some("main")),
            line("b", json!(["vocal"]), Some("main")),
        ],
    )
    .await;
    assert_eq!(
        f.open().await,
        [new("a", "vocal/2+image/2"), new("b", "vocal/2+image/2")]
    );
    // One singer has the whole share already: the other gets half, with a
    // warning.
    f.credit("a", "vocal+image");
    let response = suggestions(&f.state, Some(f.song.clone())).await.unwrap();
    assert_eq!(response.suggestions[0].expression, "vocal/2+image/2");
    assert!(response.suggestions[0]
        .notes
        .iter()
        .any(|n| n.contains("a already has 1 of vocal")));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_group_and_its_members_are_credited_once() {
    let lines = || {
        vec![
            line("group", json!(["vocal"]), Some("main")),
            line("a", json!(["vocal", "lyricist"]), None),
        ]
    };
    let f = fixture(&["group", "a"], lines()).await;
    f.contains("group", "a");
    f.credit("group", "vocal+image");
    assert_eq!(f.open().await, [new("a", "lyrics")]);

    let f = fixture(&["group", "a"], lines()).await;
    f.contains("group", "a");
    f.credit("a", "vocal");
    assert_eq!(
        f.open().await,
        [("a".into(), Some("vocal".into()), "lyrics".into())]
    );

    // musiclib's own word for it.
    let mut member = line("a", json!(["vocal"]), None);
    member["member_of"] = json!(["group"]);
    let f = fixture(
        &["group", "a"],
        vec![line("group", json!(["vocal"]), Some("main")), member],
    )
    .await;
    f.credit("group", "vocal+image");
    assert!(f.open().await.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_member_nrs_lacks_adds_to_the_groups_credit() {
    let mut member = line("a", json!(["lyricist"]), None);
    member["member_of"] = json!(["group"]);
    let f = fixture(
        &["group"],
        vec![line("group", json!([]), Some("main")), member],
    )
    .await;
    // No credit of the group's yet: nothing is made up for it.
    assert!(f.open().await.is_empty());
    f.credit("group", "vocal+image");
    assert_eq!(
        f.open().await,
        [("group".into(), Some("vocal+image".into()), "lyrics".into())]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn voices_behind_a_billed_name_are_not_added() {
    let f = fixture(
        &["band", "a"],
        vec![
            line("band", json!([]), Some("main")),
            line("a", json!(["vocal"]), None),
        ],
    )
    .await;
    f.credit("band", "vocal+image");
    assert!(f.open().await.is_empty());
}

/// Credits `artist` with `roles` on `count` other songs.
fn elsewhere(f: &Fixture, artist: &str, roles: &str, count: usize) {
    for i in 0..count {
        let url = format!("https://youtu.be/{artist}{i}");
        let mut store = f.store();
        let song = store.add_entry("url", &url, Some("Other")).unwrap().0;
        let fields = HashMap::from([
            ("from_entry".to_string(), f.artists[artist].clone()),
            ("to_entry".to_string(), song),
            ("roles".to_string(), roles.to_string()),
        ]);
        write_credit(&mut store, None, &fields).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_billed_singer_is_taken_to_sing() {
    let lines = || {
        vec![
            line("a", json!([]), Some("main")),
            line("b", json!([]), Some("main")),
        ]
    };
    let f = fixture(&["a", "b"], lines()).await;
    elsewhere(&f, "a", "vocal+image", 2);
    assert!(f.open().await.is_empty());
    // Two songs say too little, three do; a producer takes no share.
    let f = fixture(&["a", "b"], lines()).await;
    elsewhere(&f, "a", "vocal+image", 3);
    elsewhere(&f, "b", "inst+image", 3);
    assert_eq!(f.open().await, [new("a", "vocal+image/2")]);
    // Someone unknown does.
    let f = fixture(&["a", "b"], lines()).await;
    elsewhere(&f, "a", "vocal+image", 3);
    assert_eq!(f.open().await, [new("a", "vocal/2+image/2")]);
    // One song without vocals, and it isn't what they always do.
    elsewhere(&f, "b", "lyrics", 1);
    let id = f.artists["a"].clone();
    let mut store = f.store();
    let song = store
        .add_entry("url", "https://youtu.be/x", Some("X"))
        .unwrap()
        .0;
    let fields = HashMap::from([
        ("from_entry".to_string(), id),
        ("to_entry".to_string(), song),
        ("roles".to_string(), "lyrics".to_string()),
    ]);
    write_credit(&mut store, None, &fields).unwrap();
    drop(store);
    assert!(f.open().await.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_billed_singer_gives_way_to_named_ones() {
    let f = fixture(
        &["a", "b"],
        vec![
            line("a", json!([]), Some("main")),
            line("b", json!(["vocal"]), None),
        ],
    )
    .await;
    elsewhere(&f, "a", "vocal+image", 3);
    assert_eq!(f.open().await, [new("b", "vocal")]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_character_takes_no_share_from_its_voice() {
    let f = fixture(
        &["a"],
        vec![
            line("band", json!([]), Some("main")),
            line("character", json!([]), Some("featured")),
            line("a", json!([]), Some("voice")),
        ],
    )
    .await;
    elsewhere(&f, "a", "vocal+image_feat", 3);
    assert_eq!(f.open().await, [new("a", "vocal+image_feat")]);
}

#[test]
fn a_character_and_its_voice_are_one_person() {
    assert!(same_voice("ちゅーたん(CV:早見沙織)", "早見沙織"));
    assert!(same_voice("ちゅーたん", "ちゅーたん (CV.早見沙織)"));
    assert!(!same_voice("平沢唯(CV:豊崎愛生)", "秋山澪(CV:日笠陽子)"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dismissed_role_stays_away_but_a_new_one_comes() {
    let f = fixture(
        &["a"],
        vec![line("a", json!(["composer", "lyricist"]), None)],
    )
    .await;
    let pick = |roles: &[&str]| {
        Json(CreditDismissal {
            song: f.song.clone(),
            artist: f.artists["a"].clone(),
            roles: roles.iter().map(|r| r.to_string()).collect(),
        })
    };
    let state = || State(f.state.clone());
    let _ = credit_suggestion_dismiss(state(), pick(&["compose"]))
        .await
        .unwrap();
    assert_eq!(f.open().await, [new("a", "lyrics")]);
    let _ = credit_suggestion_restore(state(), pick(&["compose"]))
        .await
        .unwrap();
    assert_eq!(f.open().await, [new("a", "compose+lyrics")]);
    assert!(f.roles().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn accepting_writes_the_credit_and_its_siblings_and_can_be_undone() {
    let f = fixture(
        &["a", "b"],
        vec![
            line("a", json!(["composer", "lyricist"]), Some("main")),
            line("b", json!(["vocal"]), Some("featured")),
        ],
    )
    .await;
    f.credit("a", "compose+image");
    let before = f.roles();

    // Appended to what the user wrote, which is otherwise left alone.
    let appended = f.accept("a", "lyrics", Some("compose+image")).await;
    assert_eq!(f.roles()[0].0, "compose+image+lyrics");
    assert!(f.undo(appended).await);
    assert_eq!(f.roles(), before);
    assert!(!f.undo(appended).await);

    // A new featured credit changes the sibling's image share too.
    let added = f.accept("b", "vocal+image_feat", None).await;
    let after = f.roles();
    assert_eq!(after.len(), 2);
    assert_ne!(after[0].1, before[0].1);
    assert!(credit_suggestion_add(
        State(f.state.clone()),
        f.pick("b", "vocal+image_feat", None)
    )
    .await
    .is_err());
    assert!(f.undo(added).await);
    assert_eq!(f.roles(), before);
}
