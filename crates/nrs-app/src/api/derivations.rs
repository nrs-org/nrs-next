use std::collections::{BTreeMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use nrs_core::{AnchorId, EntryId, RelKind, Transform};
use nrs_store::{split_shares, validate_split, EntryRelation, SplitNode, SplitRule, Store};
use serde::{Deserialize, Serialize};

use super::{
    api_error, entry_display_name, relation_transform, store_error, ApiError, ApiResult, AppState,
    MutationResponse, RelationTransform,
};

type ApiErr = (StatusCode, Json<ApiError>);

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum DerivationType {
    Cover,
    Remix,
    Arrangement,
    Adaptation,
    Inspiration,
}

impl DerivationType {
    const ALL: [Self; 5] = [
        Self::Cover,
        Self::Remix,
        Self::Arrangement,
        Self::Adaptation,
        Self::Inspiration,
    ];

    fn default_weight(self) -> f32 {
        match self {
            Self::Cover => 0.30,
            Self::Remix => 0.20,
            Self::Arrangement => 0.15,
            Self::Adaptation => 0.10,
            Self::Inspiration => 0.02,
        }
    }
}

/// A standalone derivation link of `transformation` (e.g. "cover") at its
/// preset weight: the transform and the `dah_params` the editor reads.
pub(crate) fn preset_link(transformation: &str) -> Option<(Transform, String)> {
    let kind: DerivationType =
        serde_json::from_value(serde_json::Value::from(transformation)).ok()?;
    let settings = Settings {
        transformation: kind,
        share: None,
        weight: None,
        anchor_weights: BTreeMap::new(),
    };
    Some((
        Transform::Scalar(kind.default_weight()),
        serde_json::to_string(&settings).ok()?,
    ))
}

#[derive(Deserialize, Serialize)]
struct Settings {
    transformation: DerivationType,
    /// The allocated share of a split. Standalone links use their full weight.
    share: Option<f64>,
    weight: Option<f32>,
    #[serde(default)]
    anchor_weights: BTreeMap<AnchorId, f32>,
}

impl Settings {
    fn transform(&self, anchors: &HashSet<AnchorId>) -> Result<Transform, ApiErr> {
        let weight = self
            .weight
            .unwrap_or_else(|| self.transformation.default_weight());
        let share = self.share.unwrap_or(1.0);
        if !(0.0..=1.0).contains(&share) || !(0.0..=1.0).contains(&weight) {
            return Err(bad_request(
                "source shares and weights must be between 0 and 1",
            ));
        }
        let factor = (share * f64::from(weight)) as f32;
        if self.anchor_weights.is_empty() {
            return Ok(Transform::Scalar(factor));
        }
        let mut weights = BTreeMap::new();
        for (anchor, &weight) in &self.anchor_weights {
            if !anchors.contains(anchor) {
                return Err(bad_request(format!("unknown anchor {}", anchor.0)));
            }
            if !(0.0..=1.0).contains(&weight) {
                return Err(bad_request("anchor weights must be between 0 and 1"));
            }
            weights.insert(anchor.clone(), (share * f64::from(weight)) as f32);
        }
        Ok(Transform::ScalarWithOverrides { factor, weights })
    }
}

#[derive(Serialize)]
pub(crate) struct Derivations {
    title: String,
    revision: String,
    anchors: Vec<String>,
    weights: Vec<(DerivationType, f32)>,
    sources: Vec<Source>,
    split: SplitNode,
}

#[derive(Serialize)]
struct Source {
    id: String,
    source: EntryId,
    title: String,
    transform: RelationTransform,
    settings: Option<Settings>,
}

#[derive(Deserialize)]
pub(crate) struct DerivationUpdate {
    revision: String,
    sources: Vec<SourceUpdate>,
    split: Option<SplitNode>,
}

#[derive(Deserialize)]
struct SourceUpdate {
    id: Option<String>,
    source: EntryId,
    settings: Option<Settings>,
}

fn bad_request(message: impl Into<String>) -> ApiErr {
    api_error(StatusCode::BAD_REQUEST, message)
}

fn conflict() -> ApiErr {
    api_error(
        StatusCode::CONFLICT,
        "source links changed while you were editing. Reopen the editor and try again.",
    )
}

fn links(store: &Store, work: &EntryId) -> Result<Vec<EntryRelation>, ApiErr> {
    Ok(store
        .relations_for_entry(work)
        .map_err(|e| store_error("load sources", e))?
        .into_iter()
        .filter(|row| row.kind == RelKind::DerivedFrom && &row.to == work)
        .collect())
}

fn revision(rows: &[EntryRelation], split: Option<&SplitNode>) -> Result<String, ApiErr> {
    let mut hash = DefaultHasher::new();
    for row in rows {
        (&row.id, &row.from, &row.dah_params).hash(&mut hash);
        serde_json::to_string(&row.transform)
            .map_err(|e| store_error("encode source weights", e))?
            .hash(&mut hash);
    }
    serde_json::to_string(&split)
        .map_err(|e| store_error("encode source split", e))?
        .hash(&mut hash);
    Ok(format!("{:016x}", hash.finish()))
}

fn current_split(sources: &[Source], stored: Option<SplitNode>) -> SplitNode {
    // Individual relation edits and entry merges also change the flat links.
    // Use their shares if a stored tree no longer describes those links.
    let shares: BTreeMap<_, _> = sources
        .iter()
        .filter_map(|source| Some((source.source.clone(), source.settings.as_ref()?.share?)))
        .collect();
    if let Some(tree) = stored {
        if validate_split(&tree).is_ok()
            && split_shares(&tree).into_iter().collect::<BTreeMap<_, _>>() == shares
        {
            return tree;
        }
    }
    SplitNode::Group {
        rule: SplitRule::Explicit,
        label: None,
        share: 0.0,
        weight: 0.0,
        children: sources
            .iter()
            .filter_map(|source| {
                Some(SplitNode::Member {
                    entry: source.source.clone(),
                    share: source.settings.as_ref()?.share?,
                    weight: 0.0,
                })
            })
            .collect(),
    }
}

pub(crate) async fn derivation_get(
    State(state): State<Arc<AppState>>,
    Path(work): Path<String>,
) -> ApiResult<Derivations> {
    let store = state.store.as_ref().ok_or_else(|| {
        api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "sources require database mode",
        )
    })?;
    let store = store
        .lock()
        .map_err(|_| api_error(StatusCode::INTERNAL_SERVER_ERROR, "store lock poisoned"))?;
    let work = EntryId(work);
    let entries: BTreeMap<_, _> = store
        .list_entries()
        .map_err(|e| store_error("load entries", e))?
        .into_iter()
        .map(|entry| (entry.id.clone(), entry))
        .collect();
    let entry = entries
        .get(&work)
        .ok_or_else(|| api_error(StatusCode::NOT_FOUND, "derived work not found"))?;
    let rows = links(&store, &work)?;
    let stored_split = store
        .derivation_split(&work)
        .map_err(|e| store_error("load source split", e))?;
    let revision = revision(&rows, stored_split.as_ref())?;
    let anchors = store
        .list_anchors()
        .map_err(|e| store_error("load anchors", e))?;
    let sources: Vec<_> = rows
        .into_iter()
        .map(|row| Source {
            id: row.id,
            title: entries
                .get(&row.from)
                .map(entry_display_name)
                .unwrap_or(&row.from.0)
                .to_owned(),
            source: row.from,
            transform: relation_transform(&row.transform),
            settings: row
                .dah_params
                .as_deref()
                .and_then(|params| serde_json::from_str(params).ok()),
        })
        .collect();
    let split = current_split(&sources, stored_split);
    Ok(Json(Derivations {
        title: entry_display_name(entry).to_owned(),
        revision,
        anchors: anchors.into_iter().map(|a| a.id.0).collect(),
        weights: DerivationType::ALL
            .into_iter()
            .map(|kind| (kind, kind.default_weight()))
            .collect(),
        sources,
        split,
    }))
}

pub(crate) async fn derivation_save(
    State(state): State<Arc<AppState>>,
    Path(work): Path<String>,
    Json(update): Json<DerivationUpdate>,
) -> ApiResult<MutationResponse> {
    let store = state.store.as_ref().ok_or_else(|| {
        api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "sources require database mode",
        )
    })?;
    let mut store = store
        .lock()
        .map_err(|_| api_error(StatusCode::INTERNAL_SERVER_ERROR, "store lock poisoned"))?;
    let work = EntryId(work);
    let entries: HashSet<_> = store
        .list_entries()
        .map_err(|e| store_error("load entries", e))?
        .into_iter()
        .map(|entry| entry.id)
        .collect();
    if !entries.contains(&work) {
        return Err(api_error(StatusCode::NOT_FOUND, "derived work not found"));
    }
    let existing = links(&store, &work)?;
    let stored_split = store
        .derivation_split(&work)
        .map_err(|e| store_error("load source split", e))?;
    if revision(&existing, stored_split.as_ref())? != update.revision {
        return Err(conflict());
    }
    let mut shares = update
        .split
        .as_ref()
        .map(|tree| {
            validate_split(tree).map_err(bad_request)?;
            Ok::<_, ApiErr>(split_shares(tree).into_iter().collect::<BTreeMap<_, _>>())
        })
        .transpose()?;
    let anchors: HashSet<_> = store
        .list_anchors()
        .map_err(|e| store_error("load anchors", e))?
        .into_iter()
        .map(|anchor| anchor.id)
        .collect();
    let mut seen_ids = HashSet::new();
    let mut seen_sources = HashSet::new();
    let mut total_share = 0.0;
    let mut sources = Vec::with_capacity(update.sources.len());
    for input in update.sources {
        if !entries.contains(&input.source) || input.source == work {
            return Err(bad_request(
                "choose an existing source other than the derived work",
            ));
        }
        if !seen_sources.insert(input.source.clone()) {
            return Err(bad_request("each source can appear only once"));
        }
        let previous = input
            .id
            .as_ref()
            .map(|id| {
                if !seen_ids.insert(id.clone()) {
                    return Err(bad_request("a source link can be edited only once"));
                }
                existing
                    .iter()
                    .find(|row| &row.id == id)
                    .ok_or_else(|| bad_request("source link belongs to a different work"))
            })
            .transpose()?;
        let Some(mut settings) = input.settings else {
            let row = previous
                .filter(|row| {
                    row.from == input.source
                        && row
                            .dah_params
                            .as_deref()
                            .and_then(|params| serde_json::from_str::<Settings>(params).ok())
                            .is_none()
                })
                .ok_or_else(|| bad_request("new or changed sources need a type and share"))?;
            sources.push(row.clone());
            continue;
        };
        if let Some(shares) = &mut shares {
            if settings.share.is_some() {
                settings.share = Some(shares.remove(&input.source).ok_or_else(|| {
                    bad_request("each source with a share must appear in the split")
                })?);
            }
        }
        let transform = settings.transform(&anchors)?;
        total_share += settings.share.unwrap_or(0.0);
        sources.push(EntryRelation {
            id: input.id.unwrap_or_default(),
            kind: RelKind::DerivedFrom,
            from: input.source,
            to: work.clone(),
            transform,
            dah_params: Some(
                serde_json::to_string(&settings)
                    .map_err(|e| store_error("encode source settings", e))?,
            ),
        });
    }
    if total_share > 1.0 + 1e-9 {
        return Err(bad_request("source shares must add up to at most 100%"));
    }
    if shares.is_some_and(|shares| !shares.is_empty()) {
        return Err(bad_request("each entry in the split needs a source type"));
    }
    if !store
        .save_derivation_sources(
            &work,
            &existing,
            stored_split.as_ref(),
            &sources,
            update.split.as_ref(),
        )
        .map_err(|e| store_error("save sources", e))?
    {
        return Err(conflict());
    }
    Ok(Json(MutationResponse { ok: true, id: None }))
}
