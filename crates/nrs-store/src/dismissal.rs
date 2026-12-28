//! Suggested links the user turned down (the `dismissed_suggestion` table,
//! V18), by the song and anime they would have joined.

use std::collections::BTreeSet;

use rusqlite::params;

use nrs_core::EntryId;

use crate::crud::append_event;
use crate::error::Result;
use crate::event::EventKind;
use crate::Store;

impl Store {
    /// Every dismissed `(song, anime)` pair.
    pub fn dismissed_suggestions(&self) -> Result<BTreeSet<(String, String)>> {
        let mut stmt = self
            .conn
            .prepare("SELECT song, anime FROM dismissed_suggestion")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.collect::<std::result::Result<_, _>>()
            .map_err(Into::into)
    }

    /// Dismisses the suggestion linking `song` and `anime`, or restores it.
    pub fn set_suggestion_dismissed(
        &mut self,
        song: &EntryId,
        anime: &EntryId,
        dismissed: bool,
    ) -> Result<()> {
        let tx = self.conn.transaction()?;
        let sql = if dismissed {
            "INSERT OR IGNORE INTO dismissed_suggestion (song, anime) VALUES (?1, ?2)"
        } else {
            "DELETE FROM dismissed_suggestion WHERE song = ?1 AND anime = ?2"
        };
        if tx.execute(sql, params![song.0, anime.0])? == 0 {
            return Ok(());
        }
        let kind = if dismissed {
            EventKind::SuggestionDismiss
        } else {
            EventKind::SuggestionRestore
        };
        let value = serde_json::json!({ "anime": anime.0 }).to_string();
        append_event(&tx, kind, Some(&song.0), None, Some(&value), None)?;
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use crate::Store;

    #[test]
    fn dismisses_restores_and_follows_a_merge() {
        let mut store = Store::open_in_memory().unwrap();
        let song = store.add_entry("s", "1", None).unwrap();
        let copy = store.add_entry("s", "2", None).unwrap();
        let anime = store.add_entry("s", "3", None).unwrap();
        store.set_suggestion_dismissed(&song, &anime, true).unwrap();
        store.set_suggestion_dismissed(&song, &anime, true).unwrap();
        store.merge_entries(&song, &copy, None).unwrap();
        assert_eq!(
            store.dismissed_suggestions().unwrap(),
            [(copy.0.clone(), anime.0.clone())].into()
        );
        store
            .set_suggestion_dismissed(&copy, &anime, false)
            .unwrap();
        assert!(store.dismissed_suggestions().unwrap().is_empty());
    }
}
