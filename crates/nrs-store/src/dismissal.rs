//! Suggestions the user turned down: links (`dismissed_suggestion`, V18) by
//! the song and anime they would have joined, and credit roles
//! (`dismissed_credit`, V19) by song, artist and role. Accepted credit
//! suggestions are also recorded here, so that they can be taken back.

use std::collections::BTreeSet;

use rusqlite::{params, OptionalExtension as _};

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

    /// Every dismissed `(song, artist, role)`.
    pub fn dismissed_credits(&self) -> Result<BTreeSet<(String, String, String)>> {
        let mut stmt = self
            .conn
            .prepare("SELECT song, artist, role FROM dismissed_credit")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        rows.collect::<std::result::Result<_, _>>()
            .map_err(Into::into)
    }

    /// Dismisses the suggestion that `artist` did `roles` on `song`, or
    /// restores it.
    pub fn set_credit_dismissed(
        &mut self,
        song: &EntryId,
        artist: &EntryId,
        roles: &[String],
        dismissed: bool,
    ) -> Result<()> {
        let tx = self.conn.transaction()?;
        let sql = if dismissed {
            "INSERT OR IGNORE INTO dismissed_credit (song, artist, role) VALUES (?1, ?2, ?3)"
        } else {
            "DELETE FROM dismissed_credit WHERE song = ?1 AND artist = ?2 AND role = ?3"
        };
        let kind = if dismissed {
            EventKind::SuggestionDismiss
        } else {
            EventKind::SuggestionRestore
        };
        for role in roles {
            if tx.execute(sql, params![song.0, artist.0, role])? > 0 {
                let value = serde_json::json!({ "artist": artist.0, "role": role }).to_string();
                append_event(&tx, kind, Some(&song.0), None, Some(&value), None)?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Records an accepted credit suggestion on `song`: the credits it
    /// changed as they were and as it left them. Returns the event to
    /// undo it by.
    pub fn record_suggestion_accept(
        &mut self,
        song: &EntryId,
        before: &str,
        after: &str,
    ) -> Result<i64> {
        let tx = self.conn.transaction()?;
        append_event(
            &tx,
            EventKind::SuggestionAccept,
            Some(&song.0),
            Some(before),
            Some(after),
            None,
        )?;
        let seq = tx.last_insert_rowid();
        tx.commit()?;
        Ok(seq)
    }

    /// The `(before, after)` of the accepted suggestion recorded as `seq`.
    pub fn suggestion_accept(&self, seq: i64) -> Result<Option<(String, String)>> {
        self.conn
            .query_row(
                "SELECT before, after FROM event WHERE seq = ?1 AND kind = ?2",
                params![seq, EventKind::SuggestionAccept.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(Into::into)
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

    #[test]
    fn dismisses_credit_roles_one_by_one() {
        let mut store = Store::open_in_memory().unwrap();
        let song = store.add_entry("s", "1", None).unwrap();
        let artist = store.add_entry("s", "2", None).unwrap();
        let copy = store.add_entry("s", "3", None).unwrap();
        let roles = ["compose".to_string(), "lyrics".to_string()];
        store.set_credit_dismissed(&song, &artist, &roles, true).unwrap();
        store.set_credit_dismissed(&song, &artist, &roles[..1], false).unwrap();
        store.merge_entries(&artist, &copy, None).unwrap();
        assert_eq!(
            store.dismissed_credits().unwrap(),
            [(song.0, copy.0, "lyrics".to_string())].into()
        );
    }
}
