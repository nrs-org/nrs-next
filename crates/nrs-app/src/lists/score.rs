//! List ratings use the ten DAH_anime_normalize references, rescored
//! with the database's palette and params on every sync. Anime consumption
//! is evaluated at the references' runtime, in the export snapshot only.

use std::collections::HashMap;

use nrs_core::{EntryId, ImpactId, Isotonic, Params, Snapshot};
use nrs_store::ProgressStatus;

use super::{plan::Row, Medium, SiteRef};

const REFERENCE: &str = include_str!("reference_anime.xml");
const LEVELS: u8 = 10;
const REFERENCE_MINUTES: f32 = 12.0 * 20.0;

/// Raw `V`: the store's calibration curve (if any) left out.
fn raw(params: &Params) -> Params {
    Params { calibration: Isotonic::default(), ..params.clone() }
}

/// The 1-10 curve under `snapshot`'s palette and `params`; an error when
/// the reference document doesn't import cleanly, or its base anime
/// don't score in order (the scale would then not be monotone).
pub fn scale(snapshot: &Snapshot, params: &Params) -> Result<Isotonic, String> {
    let today = time::OffsetDateTime::now_utc().date();
    let document = nrs_import::xml::parse_str(REFERENCE, today).map_err(|e| e.to_string())?;
    if !document.warnings.is_empty() {
        return Err(format!("reference anime: {}", document.warnings.join("; ")));
    }
    let (mut reference, _, warnings) = nrs_import::build_snapshot(&document);
    if !warnings.is_empty() {
        return Err(format!("reference anime: {}", warnings.join("; ")));
    }
    reference.palette = snapshot.palette.clone();
    let values = nrs_core::score(&reference, &raw(params)).values;
    let mut knots = Vec::new();
    for level in 1..=LEVELS {
        let id = EntryId(format!("A-MAL-{level}"));
        let value =
            *values.get(&id).ok_or_else(|| format!("reference anime {} didn't score", id.0))?;
        if let Some(&(previous, _)) = knots.last() {
            if value <= previous {
                return Err(format!(
                    "reference anime out of order: level {level} scores {value}, \
                     level {} {previous}",
                    level - 1
                ));
            }
        }
        knots.push((value, f32::from(level)));
    }
    Ok(Isotonic { knots })
}

/// The last reference is the first MAL 10. Continue the slope from 9
/// through 9.5 so AniList still has the full range up to 100.
fn anime_rating(scale: &Isotonic, value: f32) -> f32 {
    let n = scale.knots.len();
    let great = scale.knots[n - 2].0;
    let masterpiece = scale.knots[n - 1].0;
    if value <= great {
        return scale.apply(value);
    }
    let rating = 9.0 + 0.5 * ((value - great) / (masterpiece - great));
    if value < masterpiece {
        // A value just below the threshold can round up to 9.5 in f32.
        rating.min(9.5_f32.next_down())
    } else {
        rating.min(10.0)
    }
}

/// Change only the consumption impact managed by each anime progress row.
/// Rescale its magnitude to retain any contributor share. Zero progress,
/// missing durations and manually detached impacts provide no basis for
/// this adjustment.
fn standardize_consumption(snapshot: &mut Snapshot, rows: &[Row]) {
    let linked: HashMap<&ImpactId, _> = rows
        .iter()
        .filter(|row| row.site_ref.map(SiteRef::medium) == Some(Medium::Anime))
        .map(|row| &row.progress)
        .filter(|p| p.scored && p.status != ProgressStatus::Planned && p.current > 0.0)
        .filter_map(|p| Some((p.consumed_impact.as_ref()?, p)))
        .collect();
    for impact in &mut snapshot.impacts {
        let Some(p) = linked.get(&impact.id) else { continue };
        if impact.target != p.entry {
            continue;
        }
        let Some(minutes) = p.unit_minutes else { continue };
        let boredom = p.boredom.unwrap_or(1.0);
        let original = nrs_import::consumed_magnitude(boredom, p.current * minutes);
        if original > 0.0 {
            let standard = nrs_import::consumed_magnitude(boredom, REFERENCE_MINUTES);
            for atom in &mut impact.atoms {
                atom.magnitude = (atom.magnitude / original) * standard;
            }
        }
    }
}

pub(super) fn score_rows(
    mut snapshot: Snapshot,
    params: &Params,
    rows: &mut [Row],
) -> Result<(), String> {
    let scale = scale(&snapshot, params)?;
    let params = raw(params);
    // Manga can borrow from anime through relations, so score it before
    // changing any anime impacts. Skip absent media entirely.
    for medium in [Medium::Manga, Medium::Anime] {
        let matches = |row: &Row| row.site_ref.map(SiteRef::medium) == Some(medium);
        if !rows.iter().any(matches) {
            continue;
        }
        if medium == Medium::Anime {
            standardize_consumption(&mut snapshot, rows);
        }
        let values = nrs_core::score(&snapshot, &params).values;
        for row in rows.iter_mut().filter(|row| matches(row)) {
            row.score = values.get(&row.progress.entry).map(|&v| match medium {
                Medium::Anime => anime_rating(&scale, v),
                Medium::Manga => scale.apply(v),
            });
        }
    }
    Ok(())
}

/// `score` (1-10) on a site's `points` scale: MAL's 10 rounds to whole
/// points, AniList's 100 to tenths, as nrs-impl did.
pub fn on_scale(score: f32, points: u32) -> u32 {
    (score * points as f32 / f32::from(LEVELS)).round() as u32
}

#[cfg(test)]
mod tests {
    use super::*;
    use nrs_store::{Progress, ProgressUnit};

    fn references() -> Snapshot {
        let today = time::macros::date!(2026 - 10 - 16);
        let document = nrs_import::xml::parse_str(REFERENCE, today).unwrap();
        assert!(document.warnings.is_empty(), "{:?}", document.warnings);
        let (reference, _, warnings) = nrs_import::build_snapshot(&document);
        assert!(warnings.is_empty(), "{warnings:?}");
        reference
    }

    #[test]
    fn the_reference_document_imports_cleanly() {
        let reference = references();
        assert_eq!(reference.entries.len(), 14);
        assert_eq!(reference.relations.len(), 4, "A-MAL-10's featured music");
    }

    #[test]
    fn masterpiece_is_the_first_ten_and_anilist_can_go_higher() {
        let scale = Isotonic { knots: vec![(12.0, 9.0), (16.0, 10.0)] };
        let rating = |v| anime_rating(&scale, v);
        assert_eq!(rating(12.0), 9.0);
        assert_eq!(rating(14.0), 9.25);
        assert_eq!(on_scale(rating(16.0_f32.next_down()), 10), 9);
        assert_eq!(on_scale(rating(16.0), 10), 10);
        assert_eq!(on_scale(rating(16.0), 100), 95);
        assert_eq!(on_scale(rating(18.0), 100), 98);
        assert_eq!(on_scale(rating(21.0), 100), 100);
    }

    /// Give the "average" reference a different runtime and link its progress.
    fn with_runtime(minutes: f32) -> (Snapshot, Row) {
        let mut snap = references();
        let id = EntryId("A-MAL-5".into());
        let impact = snap
            .impacts
            .iter_mut()
            .find(|i| i.target == id && i.atoms[0].blend[0].0 == nrs_import::anchors::boredom())
            .unwrap();
        let mut p = Progress::new(id, ProgressStatus::Completed, ProgressUnit::Episode);
        p.consumed_impact = Some(impact.id.clone());
        p.boredom = Some(0.8);
        p.current = 1.0;
        p.unit_minutes = Some(minutes);
        impact.atoms = nrs_import::consumed(impact.atoms[0].source.clone(), 0.8, minutes);
        let row = Row {
            title: "average".into(),
            site_ref: Some(SiteRef::Mal(Medium::Anime, 5)),
            progress: p,
            score: None,
        };
        (snap, row)
    }

    #[test]
    fn anime_export_is_runtime_independent_and_manga_uses_original_values() {
        for minutes in [7.0, 10.0, 119.0, 120.0, 240.0, 960.0] {
            let (snap, anime) = with_runtime(minutes);
            let params = Params { k_feat: snap.palette.k_feat.clone(), ..Params::default() };
            let mut manga = anime.clone();
            manga.site_ref = Some(SiteRef::AniList(Medium::Manga, 5));
            let original = nrs_core::score(&snap, &params).values[&anime.progress.entry];
            let expected = scale(&snap, &params).unwrap().apply(original);
            let mut rows = [anime, manga];
            score_rows(snap, &params, &mut rows).unwrap();
            assert_eq!(rows[0].score, Some(5.0), "{minutes} minutes");
            assert_eq!(rows[1].score, Some(expected));
        }
    }

    #[test]
    fn standardization_preserves_shares_and_skips_detached_or_unwatched_rows() {
        let (mut snap, mut row) = with_runtime(24.0);
        let id = row.progress.consumed_impact.clone().unwrap();
        let at = snap.impacts.iter().position(|i| i.id == id).unwrap();
        snap.impacts[at].atoms[0].magnitude *= 0.5;
        let mut expected = snap.impacts.clone();
        row.progress.scored = false;
        standardize_consumption(&mut snap, &[row.clone()]);
        row.progress.scored = true;
        row.progress.current = 0.0;
        standardize_consumption(&mut snap, &[row.clone()]);
        assert_eq!(snap.impacts, expected);
        row.progress.current = 1.0;
        standardize_consumption(&mut snap, &[row]);
        expected[at].atoms[0].magnitude = 0.4;
        assert_eq!(snap.impacts, expected);
    }

    #[test]
    fn site_scales_round_like_nrs_impl() {
        assert_eq!(on_scale(7.46, 10), 7);
        assert_eq!(on_scale(7.46, 100), 75);
        assert_eq!(on_scale(1.0, 100), 10);
        assert_eq!(on_scale(10.0, 10), 10);
    }
}
