//! Credit suggestions: who musiclib says composed, wrote, arranged or sang a
//! song, where the song and the artist are NRS entries and NRS doesn't say
//! so yet. Accepting one writes the credit the way the credit form does;
//! nothing is written otherwise, since credits change scores.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, MutexGuard};

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::Json;
use nrs_core::{EntryId, RelKind, Transform};
use nrs_import::roles::{self, AtomicRole};
use nrs_store::EntryRelation;
use serde::{Deserialize, Serialize};

use super::adopt::StoreName;
use super::anime_songs::{EntryRef, Song};
use super::{
    api_error, credit_writes, relation_params, store_error, write_credit, ApiError, ApiResult,
};
use crate::{entry_display_name, AppState, TrackedStore};

type ApiErr = (StatusCode, Json<ApiError>);

/// One line of `extra.credits` from musiclib.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(super) struct MusicCredit {
    artist: Option<MusicArtist>,
    name: String,
    roles: Vec<MusicRole>,
    billing: Option<String>,
    /// Musiclib ids of the groups billed on the song that the artist is in.
    member_of: Vec<String>,
    origin: String,
    source: Option<MusicSource>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct MusicArtist {
    store_id: String,
    canonical_url: Option<String>,
    urls: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct MusicRole {
    role: String,
    attributes: Vec<String>,
    known: bool,
    guessed: bool,
    inherited: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
struct MusicSource {
    source: String,
}

/// The roles that are suggested, in the order expressions are written in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Term {
    Vocal,
    Compose,
    Arrange,
    Lyrics,
}

impl Term {
    fn name(self) -> &'static str {
        match self {
            Term::Vocal => "vocal",
            Term::Compose => "compose",
            Term::Arrange => "arrange",
            Term::Lyrics => "lyrics",
        }
    }

    fn atomic(self) -> AtomicRole {
        match self {
            Term::Vocal => AtomicRole::Vocal,
            Term::Compose => AtomicRole::Compose,
            Term::Arrange => AtomicRole::Arrange,
            Term::Lyrics => AtomicRole::Lyrics,
        }
    }
}

/// What a provider's role says in NRS terms.
enum Reading {
    Term(Term),
    /// A remixer: mostly arranging, with half the image.
    Remix,
    /// Words or music: never converted.
    Writer,
    Backing,
    /// Read into what the source left unsaid, or taken from the original.
    NotStated,
    Other,
}

fn read_role(role: &MusicRole) -> Reading {
    let has = |name: &str| role.attributes.iter().any(|a| a.eq_ignore_ascii_case(name));
    let reading = match role.role.to_ascii_lowercase().as_str() {
        _ if !role.known => return Reading::Other,
        "composer" if !has("original") => Reading::Term(Term::Compose),
        "lyricist" => Reading::Term(Term::Lyrics),
        "arranger"
            if !role
                .attributes
                .iter()
                .any(|a| a.to_ascii_lowercase().contains("additional")) =>
        {
            Reading::Term(Term::Arrange)
        }
        "vocal"
            if !has("lead vocals")
                && [
                    "background vocals",
                    "choir vocals",
                    "other vocals",
                    "additional",
                    "breath",
                ]
                .iter()
                .any(|name| has(name)) =>
        {
            Reading::Backing
        }
        "vocal" => Reading::Term(Term::Vocal),
        "remixer" => Reading::Remix,
        "writer" => Reading::Writer,
        _ => return Reading::Other,
    };
    if role.guessed || role.inherited {
        Reading::NotStated
    } else {
        reading
    }
}

/// Everything musiclib says about one artist on one song.
#[derive(Default)]
struct Person {
    /// The NRS entry, when the artist is one.
    entry: Option<String>,
    name: String,
    /// Each stated role and who states it.
    terms: BTreeMap<Term, BTreeSet<String>>,
    remix: bool,
    writer: bool,
    backing: bool,
    not_stated: bool,
    other: bool,
    main: bool,
    /// Behind a "feat.", or the voice of a character.
    featured: bool,
    /// Billed right before their voice: `character(CV.voice)`.
    character: bool,
    uploader: bool,
    manual: bool,
    /// Keys of the groups musiclib says the artist is in.
    groups: BTreeSet<String>,
}

fn provider(credit: &MusicCredit) -> String {
    let source = credit.source.as_ref().map_or("", |s| s.source.as_str());
    match credit.origin.as_str() {
        "manual" => "your musiclib edit".to_string(),
        "text" | "description" => format!("{source} description"),
        _ => source.to_string(),
    }
}

/// The artists of `song`'s credits, keyed by NRS entry, or by musiclib id
/// for those NRS doesn't have.
fn people(library: &Library, song: &Song) -> BTreeMap<String, Person> {
    let mut entries: HashMap<&str, &str> = HashMap::new();
    for artist in song.credits.iter().filter_map(|c| c.artist.as_ref()) {
        let found = artist
            .canonical_url
            .iter()
            .chain(&artist.urls)
            .find_map(|url| library.by_url.get(url));
        if let Some(entry) = found {
            entries.insert(&artist.store_id, entry);
        }
    }
    let key = |id: &str| {
        entries
            .get(id)
            .map_or_else(|| format!("musiclib:{id}"), |entry| entry.to_string())
    };
    let mut people: BTreeMap<String, Person> = BTreeMap::new();
    let mut before: Option<String> = None;
    for credit in &song.credits {
        let previous = before.take();
        let Some(artist) = &credit.artist else {
            continue;
        };
        if credit.billing.is_some() {
            before = Some(key(&artist.store_id));
        }
        if credit.billing.as_deref() == Some("voice") {
            if let Some(character) = previous.and_then(|key| people.get_mut(&key)) {
                character.character = true;
            }
        }
        let person = people.entry(key(&artist.store_id)).or_default();
        person.entry = entries.get(artist.store_id.as_str()).map(|e| e.to_string());
        if person.name.is_empty() {
            person.name.clone_from(&credit.name);
        }
        person
            .groups
            .extend(credit.member_of.iter().map(|g| key(g)));
        match credit.billing.as_deref() {
            Some("main") => person.main = true,
            Some("featured" | "voice") => person.featured = true,
            Some("uploader") => person.uploader = true,
            _ => {}
        }
        for role in &credit.roles {
            let term = match read_role(role) {
                Reading::Term(term) => term,
                Reading::Remix => {
                    person.remix = true;
                    Term::Arrange
                }
                Reading::Writer => {
                    person.writer = true;
                    continue;
                }
                Reading::Backing => {
                    person.backing = true;
                    continue;
                }
                Reading::NotStated => {
                    person.not_stated = true;
                    continue;
                }
                Reading::Other => {
                    person.other = true;
                    continue;
                }
            };
            person.manual |= credit.origin == "manual";
            person
                .terms
                .entry(term)
                .or_default()
                .insert(provider(credit));
        }
    }
    people
}

/// Songs an artist has to be credited on before what they did there says
/// what they usually do.
const USUAL_SONGS: usize = 3;

/// Whether NRS credits `artist` as a singer: on how many songs besides
/// `twins`, and on how many of them with vocals.
fn sung(library: &Library, artist: &str, twins: &BTreeSet<String>) -> (usize, usize) {
    let mut songs: BTreeMap<&str, bool> = BTreeMap::new();
    for credit in library
        .relations
        .iter()
        .filter(|r| r.kind == RelKind::Credit && r.from.0 == artist && !twins.contains(&r.to.0))
    {
        if let Some(shares) = shares_of(credit) {
            *songs.entry(&credit.to.0).or_default() |= shares.contains_key(&AtomicRole::Vocal);
        }
    }
    (songs.len(), songs.values().filter(|sang| **sang).count())
}

/// Whether `other` shares the vocals of `person`, who is only billed: billed
/// the same way, just as silently, and not known for something else.
fn sings_beside(
    other: &Person,
    person: &Person,
    library: &Library,
    twins: &BTreeSet<String>,
) -> bool {
    other.terms.is_empty()
        && !other.character
        && other.featured == person.featured
        && (other.main || other.featured)
        && other
            .entry
            .as_ref()
            .is_none_or(|artist| !matches!(sung(library, artist, twins), (1.., 0)))
}

/// Whether the title says nobody sings.
fn instrumental(title: &str) -> bool {
    let title = title.to_lowercase();
    ["instrumental", "off vocal", "karaoke", "カラオケ"]
        .iter()
        .any(|word| title.contains(word))
}

/// The character and voice of a name like `チノ (CV.水瀬いのり)`.
fn voiced(name: &str) -> Option<(String, String)> {
    let name: String = name.chars().filter(|c| !c.is_whitespace()).collect();
    let (character, rest) = name.split_once("CV")?;
    let voice = rest
        .trim_start_matches(['.', ':', '：', '．'])
        .split([')', '）'])
        .next()?;
    let character = character.trim_end_matches(['(', '（']);
    (!voice.is_empty()).then(|| (character.to_string(), voice.to_string()))
}

/// Whether two credited names are one person: a voice and their character.
fn same_voice(a: &str, b: &str) -> bool {
    let bare = |name: &str| {
        name.chars()
            .filter(|c| !c.is_whitespace())
            .collect::<String>()
    };
    let of = |cast: &(String, String), other: &str| {
        cast.0 == bare(other)
            || cast.1 == bare(other)
            || voiced(other).is_some_and(|o| o.1 == cast.1)
    };
    voiced(a).is_some_and(|cast| of(&cast, b)) || voiced(b).is_some_and(|cast| of(&cast, a))
}

/// The NRS side of the question, read in one go.
struct Library {
    titles: HashMap<String, String>,
    /// Music entries: entry id to bound URL.
    music: BTreeMap<String, String>,
    /// Bound URL to entry id, over every URL entry.
    by_url: HashMap<String, String>,
    relations: Vec<EntryRelation>,
    /// `(song, artist, role)`.
    dismissed: BTreeSet<(String, String, String)>,
}

impl Library {
    fn load(store: &nrs_store::Store) -> Result<Self, ApiErr> {
        let mut library = Library {
            titles: HashMap::new(),
            music: BTreeMap::new(),
            by_url: HashMap::new(),
            relations: store
                .relations()
                .map_err(|error| store_error("load relations", error))?,
            dismissed: store
                .dismissed_credits()
                .map_err(|error| store_error("load dismissed suggestions", error))?,
        };
        for entry in store
            .list_entries()
            .map_err(|error| store_error("load entries", error))?
        {
            let id = entry.id.0.clone();
            library
                .titles
                .insert(id.clone(), entry_display_name(&entry).to_string());
            if entry.store != "url" {
                continue;
            }
            library.by_url.insert(entry.store_id.clone(), id.clone());
            if matches!(StoreName::of_url(&entry.store_id), StoreName::Music) {
                library.music.insert(id, entry.store_id);
            }
        }
        Ok(library)
    }

    fn title(&self, id: &str) -> String {
        self.titles.get(id).cloned().unwrap_or_default()
    }

    fn entry_ref(&self, id: &str) -> EntryRef {
        EntryRef {
            id: id.to_string(),
            title: self.title(id),
        }
    }

    /// The entries that `contains` links to `id`, all the way up
    /// (`up`) or down.
    fn contained(&self, id: &str, up: bool) -> BTreeSet<String> {
        let mut out = BTreeSet::new();
        let mut queue = vec![id.to_string()];
        while let Some(id) = queue.pop() {
            for relation in &self.relations {
                let (here, there) = if up {
                    (&relation.to.0, &relation.from.0)
                } else {
                    (&relation.from.0, &relation.to.0)
                };
                if relation.kind == RelKind::Contains && *here == id && out.insert(there.clone()) {
                    queue.push(there.clone());
                }
            }
        }
        out
    }

    fn credits_on<'a>(&'a self, songs: &BTreeSet<String>) -> Vec<&'a EntryRelation> {
        self.relations
            .iter()
            .filter(|r| r.kind == RelKind::Credit && songs.contains(&r.to.0))
            .collect()
    }
}

/// Whether the entry bound to `url` is one song: not a release, an artist
/// or anything holding other music.
fn is_song(library: &Library, id: &str, url: &str, song: &Song) -> bool {
    matches!(song.kind.as_str(), "track" | "release")
        && song.tracks == 0
        && !url.contains("/release")
        && !url.contains("/album")
        && !library.relations.iter().any(|r| {
            r.kind == RelKind::Contains && r.from.0 == id && library.music.contains_key(&r.to.0)
        })
}

/// The entries bound to one of the URLs musiclib knows this song by.
fn twins(library: &Library, id: &str, song: &Song) -> BTreeSet<String> {
    song.urls
        .iter()
        .filter_map(|url| library.by_url.get(url))
        .filter(|twin| library.music.contains_key(*twin))
        .cloned()
        .chain([id.to_string()])
        .collect()
}

fn credit_roles(relation: &EntryRelation) -> Option<String> {
    relation_params(
        relation.kind,
        &relation.transform,
        relation.dah_params.as_deref(),
    )
    .and_then(|params| params["roles"].as_str().map(String::from))
}

fn shares_of(relation: &EntryRelation) -> Option<BTreeMap<AtomicRole, f32>> {
    credit_roles(relation).and_then(|roles| roles::atomic_shares(&roles).ok())
}

/// `keys` without members whose group is among them too.
fn without_members(
    keys: &BTreeSet<String>,
    groups: &dyn Fn(&str) -> BTreeSet<String>,
) -> BTreeSet<String> {
    keys.iter()
        .filter(|key| groups(key).is_disjoint(keys))
        .cloned()
        .collect()
}

#[derive(Serialize, Clone)]
struct Evidence {
    role: &'static str,
    by: Vec<String>,
}

#[derive(Serialize, Clone)]
pub(crate) struct CreditSuggestion {
    song: EntryRef,
    artist: EntryRef,
    /// The artist's expression on the song now; `None` for a new credit.
    existing: Option<String>,
    /// What to add: the whole expression of a new credit, or what goes
    /// after `existing`.
    expression: String,
    roles: Vec<&'static str>,
    evidence: Vec<Evidence>,
    notes: Vec<String>,
    /// Why accepting it would fail.
    problem: Option<String>,
    /// The credit `expression` is appended to, and the song it is on.
    #[serde(skip)]
    relation: Option<(String, String)>,
}

/// Song and artist pairs musiclib lists that are not suggested, by why.
type Skipped = BTreeMap<&'static str, usize>;

/// The open suggestions for one song entry.
fn for_song(
    library: &Library,
    id: &str,
    song: &Song,
    skipped: &mut Skipped,
) -> Vec<CreditSuggestion> {
    let twins = twins(library, id, song);
    let credits = library.credits_on(&twins);
    // A song NRS has twice is asked about once: on the entry that has the
    // most credits already.
    let canonical = twins
        .iter()
        .filter(|twin| is_song(library, twin, &library.music[*twin], song))
        .min_by_key(|twin| {
            let count = credits.iter().filter(|c| c.to.0 == **twin).count();
            (std::cmp::Reverse(count), (*twin).clone())
        });
    if canonical.map(String::as_str) != Some(id) {
        return Vec::new();
    }
    let people = people(library, song);

    let ancestors: HashMap<String, BTreeSet<String>> = people
        .keys()
        .cloned()
        .chain(credits.iter().map(|c| c.from.0.clone()))
        .map(|key| {
            let mut groups = library.contained(&key, true);
            if let Some(person) = people.get(&key) {
                groups.extend(person.groups.iter().cloned());
            }
            (key, groups)
        })
        .collect();
    let groups = |key: &str| ancestors.get(key).cloned().unwrap_or_default();
    let title_of = |key: &str| {
        people
            .get(key)
            .map_or_else(|| library.title(key), |p| p.name.clone())
    };

    let mut out = Vec::new();
    for (key, person) in &people {
        let Some(artist) = &person.entry else {
            if !person.terms.is_empty() {
                *skipped.entry("artist not in NRS").or_default() += 1;
            }
            continue;
        };
        if twins.contains(artist) {
            continue;
        }
        // A member NRS doesn't have did it for the group's credit.
        let mut terms = person.terms.clone();
        let mut members: BTreeMap<Term, Vec<&str>> = BTreeMap::new();
        if credits.iter().any(|c| c.from.0 == *artist) {
            for member in people
                .values()
                .filter(|m| m.entry.is_none() && m.groups.contains(key))
            {
                for (term, by) in &member.terms {
                    if !person.terms.contains_key(term) {
                        terms.entry(*term).or_default().extend(by.iter().cloned());
                        members.entry(*term).or_default().push(&member.name);
                    }
                }
            }
        }
        // Billed without a word on what they did, by someone who sings on
        // every other song NRS credits them on.
        let silent = terms.is_empty() && !(person.writer || person.backing || person.other);
        let (elsewhere, sang) = if silent
            && (person.main || person.featured)
            && !person.character
            && !credits.iter().any(|c| c.from.0 == *artist)
            && !instrumental(&library.title(id))
        {
            sung(library, artist, &twins)
        } else {
            (0, 0)
        };
        let usual = elsewhere >= USUAL_SONGS && sang == elsewhere;
        if usual {
            terms.insert(Term::Vocal, BTreeSet::from(["usual role".to_string()]));
        }
        if terms.is_empty() {
            let why = if person.writer {
                "only writer"
            } else if person.backing {
                "only backing vocals"
            } else if person.not_stated {
                "only guessed or inherited"
            } else if person.other {
                "only roles NRS has no term for"
            } else {
                "only billing"
            };
            *skipped.entry(why).or_default() += 1;
            continue;
        }
        // The artist, its groups and its members.
        let mut related = groups(artist);
        related.extend(library.contained(artist, false));
        related.extend(
            people
                .keys()
                .filter(|other| groups(other).contains(key))
                .cloned(),
        );
        related.insert(artist.clone());

        // The singers are named, and this isn't one of them.
        if usual
            && people
                .iter()
                .any(|(other, p)| p.terms.contains_key(&Term::Vocal) && !related.contains(other))
        {
            *skipped.entry("only billing").or_default() += 1;
            continue;
        }

        if library.relations.iter().any(|r| {
            r.kind == RelKind::Contains && related.contains(&r.from.0) && twins.contains(&r.to.0)
        }) {
            *skipped.entry("artist contains the song").or_default() += 1;
            continue;
        }

        let own: Vec<&&EntryRelation> = credits.iter().filter(|c| c.from.0 == *artist).collect();
        let mut covered: BTreeSet<AtomicRole> = BTreeSet::new();
        let mut covered_by_own: BTreeSet<AtomicRole> = BTreeSet::new();
        for credit in credits.iter().filter(|c| related.contains(&c.from.0)) {
            let Some(shares) = shares_of(credit) else {
                continue;
            };
            covered.extend(shares.keys().copied());
            if credit.from.0 == *artist {
                covered_by_own.extend(shares.keys().copied());
            }
        }
        let mut missing: Vec<Term> = terms
            .keys()
            .copied()
            .filter(|term| !covered.contains(&term.atomic()))
            .collect();
        if missing.is_empty() {
            let mine = terms
                .keys()
                .all(|term| covered_by_own.contains(&term.atomic()));
            let why = if mine {
                "already credited"
            } else {
                "credited through a group or member"
            };
            *skipped.entry(why).or_default() += 1;
            continue;
        }
        // Someone no billing names, singing on a song whose billed artist
        // has the vocals already: one of the voices behind that name.
        let behind = !(person.main || person.featured || person.uploader)
            && credits.iter().any(|c| {
                !related.contains(&c.from.0)
                    && people.get(&c.from.0).is_some_and(|p| p.main)
                    && shares_of(c).is_some_and(|s| s.contains_key(&AtomicRole::Vocal))
            });
        if behind {
            missing.retain(|term| *term != Term::Vocal);
            if missing.is_empty() {
                *skipped.entry("sings under another's billing").or_default() += 1;
                continue;
            }
        }
        missing.retain(|term| {
            !twins.iter().any(|twin| {
                library
                    .dismissed
                    .contains(&(twin.clone(), artist.clone(), term.name().to_string()))
            })
        });
        if missing.is_empty() {
            *skipped.entry("dismissed").or_default() += 1;
            continue;
        }

        // How many people share a role, or a billing, on this song: a
        // group stands for its members, except those related to this one.
        let divisor = |sharers: BTreeSet<String>| {
            let mut others: BTreeSet<String> = sharers
                .into_iter()
                .filter(|other| !related.contains(other) && other != key)
                .collect();
            others = without_members(&others, &groups);
            // One person under a character's name too, or a placeholder
            // named by its URL, doesn't take a share.
            let mut counted = BTreeSet::from([key.clone()]);
            for other in others {
                let name = title_of(&other);
                if !name.contains("://") && !counted.iter().any(|k| same_voice(&title_of(k), &name))
                {
                    counted.insert(other);
                }
            }
            counted
        };
        let mut notes = Vec::new();
        let mut parts = Vec::new();
        let mut add =
            |name: &'static str, atomic: AtomicRole, sharers: BTreeSet<String>, least: usize| {
                let count = sharers.len().max(least);
                parts.push(if count > 1 {
                    format!("{name}/{count}")
                } else {
                    name.to_string()
                });
                if sharers.len() > 1 {
                    let names: Vec<String> = sharers.iter().map(|k| title_of(k)).collect();
                    notes.push(format!(
                        "{name} is shared by {}: {}",
                        sharers.len(),
                        names.join(", ")
                    ));
                }
                let mut taken = 0.0;
                let mut holders = Vec::new();
                for credit in credits.iter().filter(|c| !related.contains(&c.from.0)) {
                    if let Some(share) = shares_of(credit).and_then(|s| s.get(&atomic).copied()) {
                        taken += share;
                        holders.push(title_of(&credit.from.0));
                    }
                }
                if taken > 0.0 && taken + 1.0 / count as f32 > 1.001 {
                    notes.push(format!(
                        "{} already has {} of {name} here; check theirs, or the total goes over",
                        holders.join(", "),
                        (taken * 100.0).round() / 100.0,
                    ));
                }
            };
        for term in &missing {
            let sharers = people
                .iter()
                .filter(|(_, p)| {
                    p.terms.contains_key(term) || usual && sings_beside(p, person, library, &twins)
                })
                .map(|(k, _)| k.clone())
                .chain(
                    credits
                        .iter()
                        .filter(|c| shares_of(c).is_some_and(|s| s.contains_key(&term.atomic())))
                        .map(|c| c.from.0.clone()),
                )
                .collect();
            add(term.name(), term.atomic(), divisor(sharers), 1);
        }
        // Image goes with a new credit only: an existing one is the user's.
        let imaged =
            covered.contains(&AtomicRole::Image) || covered.contains(&AtomicRole::ImageFeat);
        if own.is_empty() && !imaged {
            let billed = |featured: bool| {
                people
                    .iter()
                    .filter(|(_, p)| {
                        if p.character {
                            false
                        } else if featured {
                            p.featured
                        } else {
                            p.main && !p.featured
                        }
                    })
                    .map(|(k, _)| k.clone())
                    .collect::<BTreeSet<_>>()
            };
            let image = if person.featured {
                Some(("image_feat", AtomicRole::ImageFeat, true))
            } else if person.main || person.uploader {
                Some(("image", AtomicRole::Image, false))
            } else {
                None
            };
            if let Some((name, atomic, featured)) = image {
                let least = if person.remix { 2 } else { 1 };
                add(name, atomic, divisor(billed(featured)), least);
            }
        }
        if usual && missing.contains(&Term::Vocal) {
            notes.push(format!(
                "No source says what they did here; they sing on all {elsewhere} other songs you credited them on"
            ));
        }
        if person.writer {
            notes.push("Also listed as writer (words or music), which is not added".into());
        }
        if person.remix {
            notes.push("Remixer: taken as arrange".into());
        }
        for (term, names) in &members {
            if missing.contains(term) {
                notes.push(format!(
                    "{} is named for a member: {}",
                    term.name(),
                    names.join(", ")
                ));
            }
        }
        for other in &related {
            let shares_a_role = people.get(other).is_some_and(|p| {
                p.entry.is_some() && missing.iter().any(|term| p.terms.contains_key(term))
            });
            if other != artist && shares_a_role {
                notes.push(format!(
                    "{} is a related group or member; add only one of the two",
                    title_of(other)
                ));
            }
        }

        let existing = own.iter().find_map(|credit| {
            credit_roles(credit).map(|roles| (credit.id.clone(), credit.to.0.clone(), roles))
        });
        let problem = (!own.is_empty() && existing.is_none())
            .then(|| "the existing credit has no roles expression".to_string());
        out.push(CreditSuggestion {
            song: library.entry_ref(id),
            artist: library.entry_ref(artist),
            expression: parts.join("+"),
            roles: missing.iter().map(|term| term.name()).collect(),
            evidence: missing
                .iter()
                .map(|term| Evidence {
                    role: term.name(),
                    by: terms[term].iter().cloned().collect(),
                })
                .collect(),
            notes,
            problem,
            relation: existing
                .as_ref()
                .map(|(relation, to, _)| (relation.clone(), to.clone())),
            existing: existing.map(|(.., roles)| roles),
        });
    }
    out
}

/// What accepting `suggestion` with `added` would write.
fn full_expression(suggestion: &CreditSuggestion, added: &str) -> String {
    match &suggestion.existing {
        Some(existing) => format!("{existing}+{added}"),
        None => added.to_string(),
    }
}

/// Marks the suggestions whose work's credits can't be recalculated.
fn check(store: &nrs_store::Store, suggestions: &mut [CreditSuggestion]) {
    for suggestion in suggestions.iter_mut().filter(|s| s.problem.is_none()) {
        let (relation, work) = match &suggestion.relation {
            Some((relation, work)) => (Some(relation.as_str()), work.clone()),
            None => (None, suggestion.song.id.clone()),
        };
        let roles = full_expression(suggestion, &suggestion.expression);
        if let Err((_, Json(error))) = credit_writes(store, relation, &EntryId(work), &roles) {
            suggestion.problem = Some(error.error);
        }
    }
}

fn locked(state: &AppState) -> Result<MutexGuard<'_, TrackedStore>, ApiErr> {
    state
        .store
        .as_ref()
        .ok_or_else(|| {
            api_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "credit suggestions require database mode",
            )
        })?
        .lock()
        .map_err(|_| api_error(StatusCode::INTERNAL_SERVER_ERROR, "store lock poisoned"))
}

#[derive(Serialize)]
pub(crate) struct CreditSuggestionsResponse {
    suggestions: Vec<CreditSuggestion>,
    /// Entries a store could not be asked about.
    failed: usize,
    skipped: Skipped,
}

/// The suggestions for one song entry, or all of them.
async fn suggestions(
    state: &Arc<AppState>,
    entry: Option<String>,
) -> Result<CreditSuggestionsResponse, ApiErr> {
    let library = {
        let store = locked(state)?;
        Library::load(&store)?
    };
    let state_for_task = state.clone();
    let mut response = tokio::task::spawn_blocking(move || {
        let urls: BTreeSet<String> = library
            .music
            .iter()
            .filter(|(id, _)| entry.as_ref().is_none_or(|only| only == *id))
            .map(|(_, url)| url.clone())
            .collect();
        let (songs, failed) = state_for_task
            .anime_songs
            .songs(&urls, &state_for_task.music_store);
        let mut skipped = Skipped::new();
        let mut seen = BTreeSet::new();
        let mut suggestions = Vec::new();
        for (id, url) in &library.music {
            let Some(song) = songs.get(url) else {
                continue;
            };
            if entry.as_ref().is_some_and(|only| only != id) {
                continue;
            }
            for suggestion in for_song(&library, id, song, &mut skipped) {
                if seen.insert((song.store_id.clone(), suggestion.artist.id.clone())) {
                    suggestions.push(suggestion);
                }
            }
        }
        suggestions.sort_by(|a, b| {
            (&a.song.title, &a.song.id, &a.artist.title).cmp(&(
                &b.song.title,
                &b.song.id,
                &b.artist.title,
            ))
        });
        CreditSuggestionsResponse {
            suggestions,
            failed,
            skipped,
        }
    })
    .await
    .map_err(|error| store_error("look for credits", error))?;
    check(&**locked(state)?, &mut response.suggestions);
    Ok(response)
}

#[derive(Deserialize)]
pub(crate) struct CreditSuggestionsQuery {
    entry: Option<String>,
}

pub(crate) async fn credit_suggestions(
    State(state): State<Arc<AppState>>,
    Query(query): Query<CreditSuggestionsQuery>,
) -> ApiResult<CreditSuggestionsResponse> {
    suggestions(&state, query.entry).await.map(Json)
}

/// A credit as an accept found or left it.
#[derive(Serialize, Deserialize, PartialEq)]
struct CreditRow {
    id: String,
    from: String,
    to: String,
    transform: Transform,
    dah_params: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Accepted {
    work: String,
    /// The credit the accept added, if it added one.
    created: Option<String>,
    /// Every credit it wrote, as it left it.
    rows: Vec<CreditRow>,
}

fn credit_rows(store: &nrs_store::Store, work: &EntryId) -> Result<Vec<CreditRow>, ApiErr> {
    Ok(store
        .relations_for_entry(work)
        .map_err(|error| store_error("load credits", error))?
        .into_iter()
        .filter(|r| r.kind == RelKind::Credit && &r.to == work)
        .map(|r| CreditRow {
            id: r.id,
            from: r.from.0,
            to: r.to.0,
            transform: r.transform,
            dah_params: r.dah_params,
        })
        .collect())
}

#[derive(Deserialize)]
pub(crate) struct CreditPick {
    song: String,
    artist: String,
    /// What to add, as the user left it.
    expression: String,
    /// The artist's expression when the suggestion was shown.
    existing: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct Added {
    /// Pass to the undo route.
    undo: i64,
}

/// Writes one suggested credit. It must still be on offer.
pub(crate) async fn credit_suggestion_add(
    State(state): State<Arc<AppState>>,
    Json(pick): Json<CreditPick>,
) -> Result<Json<Added>, ApiErr> {
    let added = pick.expression.trim().to_string();
    roles::parse_credit_roles(&added).map_err(|error| api_error(StatusCode::BAD_REQUEST, error))?;
    let gone = || api_error(StatusCode::CONFLICT, "this credit is no longer suggested");
    let offered = suggestions(&state, Some(pick.song.clone())).await?;
    let suggestion = offered
        .suggestions
        .into_iter()
        .find(|s| s.artist.id == pick.artist && s.existing == pick.existing)
        .ok_or_else(gone)?;

    let mut store = locked(&state)?;
    let (relation, work) = match &suggestion.relation {
        Some((relation, work)) => (Some(relation.clone()), EntryId(work.clone())),
        None => (None, EntryId(pick.song.clone())),
    };
    let before = credit_rows(&store, &work)?;
    // Checked again under the lock, so a double click adds one credit.
    let unchanged = match &relation {
        None => !before.iter().any(|row| row.from == pick.artist),
        Some(id) => before.iter().any(|row| {
            &row.id == id
                && relation_params(RelKind::Credit, &row.transform, row.dah_params.as_deref())
                    .is_some_and(|p| p["roles"].as_str() == pick.existing.as_deref())
        }),
    };
    if !unchanged {
        return Err(gone());
    }
    let fields = HashMap::from([
        ("kind".to_string(), "credit".to_string()),
        ("from_entry".to_string(), pick.artist.clone()),
        ("to_entry".to_string(), work.0.clone()),
        ("roles".to_string(), full_expression(&suggestion, &added)),
    ]);
    let written = write_credit(&mut store, relation.as_deref(), &fields)?;

    let mut rows = credit_rows(&store, &work)?;
    rows.retain(|row| !before.contains(row));
    let previous: Vec<&CreditRow> = before
        .iter()
        .filter(|old| rows.iter().any(|row| row.id == old.id))
        .collect();
    let accepted = Accepted {
        work: work.0,
        created: relation.is_none().then_some(written),
        rows,
    };
    let json = |error: serde_json::Error| store_error("record the accept", error);
    let undo = store
        .record_suggestion_accept(
            &EntryId(pick.song),
            &serde_json::to_string(&previous).map_err(json)?,
            &serde_json::to_string(&accepted).map_err(json)?,
        )
        .map_err(|error| store_error("record the accept", error))?;
    Ok(Json(Added { undo }))
}

#[derive(Deserialize)]
pub(crate) struct Undo {
    undo: i64,
}

#[derive(Serialize)]
pub(crate) struct Done {
    ok: bool,
}

/// Takes an accepted suggestion back, unless its credits were changed
/// since.
pub(crate) async fn credit_suggestion_undo(
    State(state): State<Arc<AppState>>,
    Json(undo): Json<Undo>,
) -> ApiResult<Done> {
    let mut store = locked(&state)?;
    let (before, after) = store
        .suggestion_accept(undo.undo)
        .map_err(|error| store_error("load the accept", error))?
        .ok_or_else(|| api_error(StatusCode::NOT_FOUND, "nothing to undo"))?;
    let json = |error: serde_json::Error| store_error("read the accept", error);
    let before: Vec<CreditRow> = serde_json::from_str(&before).map_err(json)?;
    let accepted: Accepted = serde_json::from_str(&after).map_err(json)?;
    let now = credit_rows(&store, &EntryId(accepted.work.clone()))?;
    if !accepted.rows.iter().all(|row| now.contains(row)) {
        return Err(api_error(
            StatusCode::CONFLICT,
            "these credits changed since; edit them on the song's page",
        ));
    }
    if let Some(id) = &accepted.created {
        store
            .delete_relation(id)
            .map_err(|error| store_error("delete credit", error))?;
    }
    for row in before {
        store
            .edit_relation(
                &row.id,
                RelKind::Credit,
                &EntryId(row.from),
                &EntryId(row.to),
                &row.transform,
            )
            .map_err(|error| store_error("restore credit", error))?;
        store
            .set_relation_dah(&row.id, row.dah_params.as_deref().unwrap_or("{}"))
            .map_err(|error| store_error("restore credit roles", error))?;
    }
    Ok(Json(Done { ok: true }))
}

#[derive(Deserialize)]
pub(crate) struct CreditDismissal {
    song: String,
    artist: String,
    roles: Vec<String>,
}

fn set_dismissed(state: &AppState, pick: CreditDismissal, dismissed: bool) -> ApiResult<Done> {
    locked(state)?
        .set_credit_dismissed(
            &EntryId(pick.song),
            &EntryId(pick.artist),
            &pick.roles,
            dismissed,
        )
        .map_err(|error| store_error("save dismissal", error))?;
    Ok(Json(Done { ok: true }))
}

pub(crate) async fn credit_suggestion_dismiss(
    State(state): State<Arc<AppState>>,
    Json(pick): Json<CreditDismissal>,
) -> ApiResult<Done> {
    set_dismissed(&state, pick, true)
}

pub(crate) async fn credit_suggestion_restore(
    State(state): State<Arc<AppState>>,
    Json(pick): Json<CreditDismissal>,
) -> ApiResult<Done> {
    set_dismissed(&state, pick, false)
}

#[cfg(test)]
mod tests;
