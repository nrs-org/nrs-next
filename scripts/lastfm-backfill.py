"""Backfill musiclib's listening history from a Last.fm scrobble export.

    lastfm-backfill.py            import scrobbles whose tracks are now in the library
    lastfm-backfill.py --dry-run  report what would be imported

nrs-cron runs this as the `lastfm-backfill` job, so scrobbles of tracks added
to the library later are imported on the next run. Files live in
$NRS_LASTFM_BACKFILL_DIR (default: lastfm-backfill/ beside musiclib.db):

    scrobbles.csv   the export: artist, album, track, "14 Nov 2026, 09:50" (UTC)
    overrides.json  [[[artist, album, track], entry_id], ...] for names the
                    matcher cannot pair, e.g. a video's English title
    imported.jsonl  ledger of imported scrobbles and their play_event ids
    unmatched.csv   rewritten each run: scrobbles still without a track

Scrobbles that musiclib sent itself are skipped: everything from its first
scrobble submission (or lastfm.json `since`) on, and any scrobble within ten
minutes of a play musiclib recorded of the same track. Each import counts the
track's full duration as listened, and is marked exported to NRS, so the NRS
bridge does not add the old listening time to NRS consumed impacts.

Exit status 3 means there was nothing new to import.
"""

import argparse
import collections
import csv
import itertools
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sqlite3
import statistics
import sys
import unicodedata


NOTHING_NEW = 3
DUPLICATE_WINDOW = 600
MIN_PLAY = 10
EDITIONS = {"derived_from", "alt_version", "live", "remix", "instrumental", "cover", "arrangement"}
DURATION_RANK = {"spotify": 0, "musicbrainz": 1}


def default_db():
    # Same resolution as musiclib and omecon.
    directory = os.environ.get("MUSICLIB_DATA_DIR") or str(
        Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local/share")) / "musiclib-rs")
    return Path(os.environ.get("MUSICLIB_DB", str(Path(directory) / "musiclib.db"))).expanduser()


def identity_map(relations):
    """Omecon's display identity: same_identity/variant unions that respect
    different_identity and provider edition relations."""
    parent = {}
    blocked = collections.defaultdict(set)

    def find(n):
        parent.setdefault(n, n)
        root = n
        while parent[root] != root:
            root = parent[root]
        while parent[n] != n:
            parent[n], n = root, parent[n]
        return root

    for a, b, kind, confidence, origin in relations:
        if kind == "different_identity" or (origin == "provider" and kind in EDITIONS):
            blocked[a].add(b)
            blocked[b].add(a)
            find(a)
            find(b)
    same = [r for r in relations if r[2] in ("same_identity", "variant")]
    same.sort(key=lambda r: (
        0 if r[4] in ("user", "manual") else 1 if r[4] in ("imported", "provider") else 2,
        -r[3], min(r[0], r[1]), max(r[0], r[1])))
    for r in same:
        a, b = sorted((find(r[0]), find(r[1])))
        if a == b or any(find(n) == b for n in blocked[a]):
            continue
        parent[b] = a
        blocked[a].update(blocked.pop(b, set()))
    return {n: find(n) for n in list(parent)}


def norm(s):
    s = unicodedata.normalize("NFKC", s or "").casefold()
    s = re.sub(r"[‐-―−〜～~]", "-", s)
    s = re.sub(r"[“”„\"]", '"', s)
    s = re.sub(r"[‘’`´]", "'", s)
    return re.sub(r"\s+", " ", s).strip()


FEAT = re.compile(r"\s*(?:[(\[]\s*(?:feat|ft)\.?\s[^)\]]*[)\]]|-\s*(?:feat|ft)\.?\s.*|\s(?:feat|ft)\.\s.*)$")


def split_artists(a):
    a = norm(a)
    parts = re.split(r"\s*(?:,|&|、|×| x | feat\.? | ft\.? | and | with |/)\s*", a)
    return {a} | {p.strip() for p in parts if p}


class Library:
    """Track names, credits, and releases, keyed by identity component."""

    def __init__(self, db):
        self.canonical = identity_map(list(db.execute(
            "SELECT entry_a, entry_b, kind, confidence, origin FROM entry_relation WHERE enabled=1")))
        etype = dict(db.execute("SELECT id, entry_type FROM entry"))
        pair_entry = {(s, i): e for s, i, e in db.execute("SELECT source, identifier, entry_id FROM entry_source")}
        self.durations = collections.defaultdict(list)
        for s, e, d in db.execute("SELECT source, entry_id, duration_ms FROM entry_source WHERE duration_ms > 0"):
            if etype.get(e) == "track":
                self.durations[self.canon(e)].append((DURATION_RANK.get(s, 2), -d))
        names = collections.defaultdict(set)
        # The member entry that carries a name, so a play survives an unmerge.
        self.member = {}
        for e, n in itertools.chain(
                ((pair_entry.get((s, i)), n) for s, i, n in db.execute(
                    "SELECT source, identifier, name FROM entry_alias")),
                db.execute("SELECT entry_id, name FROM entry_display_name")):
            if e is None or not n.strip():
                continue
            n = norm(n)
            names[self.canon(e)].add(n)
            for key in ((self.canon(e), n), (self.canon(e), FEAT.sub("", n))):
                self.member[key] = min(self.member.get(key, e), e)
        self.artists = collections.defaultdict(set)
        for s, i, a_s, a_i, extra in db.execute(
                "SELECT source, identifier, artist_source, artist_identifier, extra FROM contribution "
                "WHERE main_artist=1 OR role IN ('uploader', 'vocal', 'listed_artist')"):
            e = pair_entry.get((s, i))
            if e is None:
                continue
            artist = pair_entry.get((a_s, a_i))
            if artist is not None:
                self.artists[self.canon(e)] |= names.get(self.canon(artist), set())
            try:
                credited = (json.loads(extra) or {}).get("credited_name") if extra else None
            except (ValueError, AttributeError):
                credited = None
            if credited:
                self.artists[self.canon(e)].add(norm(credited))
        self.albums = collections.defaultdict(set)
        for ps, pi, cs, ci in db.execute(
                "SELECT parent_source, parent_identifier, child_source, child_identifier FROM entry_child"):
            child, release = pair_entry.get((cs, ci)), pair_entry.get((ps, pi))
            if child is not None and release is not None:
                self.albums[self.canon(child)] |= names.get(self.canon(release), set())
        self.by_title = collections.defaultdict(set)
        self.by_bare_title = collections.defaultdict(set)
        self.titles = []
        for e, ns in names.items():
            if etype.get(e) == "track":
                for n in ns:
                    self.by_title[n].add(e)
                    self.by_bare_title[FEAT.sub("", n)].add(e)
                self.titles.append((e, " / ".join(ns), " / ".join(self.artists.get(e, ()))))

    def canon(self, e):
        return self.canonical.get(e, e)

    def seconds(self, e):
        ranked = sorted(self.durations.get(self.canon(e), []))
        return -ranked[0][1] / 1000 if ranked else None

    def contained(self, t, a):
        """Tracks whose names hold `t` and whose names or credits hold `a`."""
        t, a = norm(t), norm(a)
        if len(t) < 2 or len(a) < 2:
            return set()
        return {e for e, ns, credits in self.titles if t in ns and (a in ns or a in credits)}

    def match(self, artist, album, track):
        candidates = self.by_title.get(norm(track), set())
        artists = split_artists(artist)
        hit = {e for e in candidates if artists & self.artists.get(e, set())}
        if not hit and candidates and album and norm(album) != norm(track):
            # A same-named single is no evidence: covers share the title.
            hit = {e for e in candidates if norm(album) in self.albums.get(e, set())}
            if len(hit) > 1:
                hit = set()
        if len(hit) > 1 and album:
            hit = {e for e in hit if norm(album) in self.albums.get(e, set())} or hit
        if not hit:
            # "(feat. X)" appears on one side only.
            bare = self.by_bare_title.get(FEAT.sub("", norm(track)), set())
            hit = {e for e in bare if artists & self.artists.get(e, set())}
        if not hit and not album:
            # Web-scrobbled videos: fields swapped, or names inside a video title.
            swapped = self.by_title.get(norm(artist), set())
            hit = {e for e in swapped if split_artists(track) & self.artists.get(e, set())}
            if not hit:
                hit = self.contained(track, artist) | self.contained(artist, track)
        if not hit:
            return None
        # Deterministic among remaining tracks: most credits, then lowest id.
        group = min(hit, key=lambda e: (-len(self.artists.get(e, ())), e))
        for name in (track, artist):
            for key in ((group, norm(name)), (group, FEAT.sub("", norm(name)))):
                if key in self.member:
                    return self.member[key]
        return group


def read_scrobbles(path):
    rows = []
    with open(path, encoding="utf-8-sig", newline="") as f:
        for record in csv.reader(f):
            if len(record) != 4:
                continue
            artist, album, track, when = record
            ts = datetime.strptime(when, "%d %b %Y, %H:%M").replace(tzinfo=timezone.utc)
            rows.append((int(ts.timestamp()), artist, album, track))
    return rows


def read_ledger(path, db):
    """Imported scrobbles whose play_event row is still there."""
    entries = []
    if path.exists():
        with open(path, encoding="utf-8") as f:
            entries = [json.loads(line) for line in f if line.strip()]
    present = {}
    for chunk in range(0, len(entries), 900):
        ids = [e["play_id"] for e in entries[chunk:chunk + 900]]
        present.update(db.execute(
            f"SELECT id, started_at FROM play_event WHERE id IN ({','.join('?' * len(ids))})", ids))
    return [e for e in entries if present.get(e["play_id"]) == e["ts"]]


def write_atomic(path, write):
    temporary = path.with_suffix(path.suffix + ".tmp")
    with open(temporary, "w", encoding="utf-8", newline="") as f:
        write(f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temporary, path)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--db", type=Path, default=default_db())
    parser.add_argument("--dir", type=Path)
    args = parser.parse_args()
    folder = args.dir or Path(os.environ.get("NRS_LASTFM_BACKFILL_DIR", args.db.parent / "lastfm-backfill"))
    if not (folder / "scrobbles.csv").exists():
        print(f"no export at {folder / 'scrobbles.csv'}")
        return NOTHING_NEW

    db = sqlite3.connect(args.db, timeout=60, isolation_level=None)
    scrobbles = read_scrobbles(folder / "scrobbles.csv")
    overrides = {}
    if (folder / "overrides.json").exists():
        overrides = {tuple(key): entry for key, entry in json.loads((folder / "overrides.json").read_text())}
    ledger = read_ledger(folder / "imported.jsonl", db)
    imported = collections.Counter((e["ts"], e["artist"], e["album"], e["track"]) for e in ledger)
    imported_ids = {e["play_id"] for e in ledger}

    cutoff = db.execute("SELECT MIN(json_extract(payload, '$.started_at')) FROM scrobble_submission").fetchone()[0]
    if cutoff is None and (args.db.parent / "lastfm.json").exists():
        cutoff = json.loads((args.db.parent / "lastfm.json").read_text()).get("since")
    # Last.fm rounds a scrobble down to its minute.
    pending = []
    for s in scrobbles:
        if cutoff is not None and s[0] >= cutoff - 60:
            continue
        if imported[s]:
            imported[s] -= 1
        else:
            pending.append(s)
    if not pending:
        print(f"all {len(scrobbles)} scrobbles imported or recorded by musiclib")
        return NOTHING_NEW

    library = Library(db)
    entries = {}
    for _, artist, album, track in pending:
        key = (artist, album, track)
        if key not in entries:
            entries[key] = overrides.get(key) or library.match(*key)
    native = collections.defaultdict(list)
    for play_id, entry, started in db.execute(
            "SELECT id, entry_id, started_at FROM play_event WHERE listened_seconds >= ?", (MIN_PLAY,)):
        if play_id not in imported_ids:
            native[library.canon(entry)].append(started)
    known = [s for s in (library.seconds(e) for e in entries.values() if e) if s]
    fallback = round(statistics.median(known)) if known else 240

    plays, unmatched, duplicates = [], collections.Counter(), 0
    for ts, artist, album, track in pending:
        entry = entries[(artist, album, track)]
        if entry is None:
            unmatched[(artist, album, track)] += 1
        elif any(abs(started - ts) <= DUPLICATE_WINDOW for started in native[library.canon(entry)]):
            duplicates += 1
        else:
            plays.append((ts, artist, album, track, entry, library.seconds(entry) or fallback))

    if not args.dry_run:
        def write_unmatched(f):
            out = csv.writer(f)
            out.writerow(["plays", "artist", "album", "track"])
            for key, n in unmatched.most_common():
                out.writerow([n, *key])
        write_atomic(folder / "unmatched.csv", write_unmatched)
    print(f"{len(plays)} to import, {sum(unmatched.values())} scrobbles of {len(unmatched)} tracks "
          f"unmatched, {duplicates} already recorded by musiclib")
    if not plays:
        return NOTHING_NEW
    if args.dry_run:
        for ts, artist, album, track, entry, _ in plays[:50]:
            print(f"  {datetime.fromtimestamp(ts, timezone.utc):%Y-%m-%d %H:%M} {artist} - {track} -> e{entry}")
        return 0

    plays.sort()
    db.execute("BEGIN IMMEDIATE")
    try:
        added = []
        for ts, artist, album, track, entry, seconds in plays:
            play_id = db.execute("INSERT INTO play_event (entry_id, started_at, listened_seconds) VALUES (?, ?, ?)",
                                 (entry, ts, float(seconds))).lastrowid
            db.execute("INSERT INTO play_export (play_id, target, exported_seconds) VALUES (?, 'nrs', ?)",
                       (play_id, float(seconds)))
            added.append({"ts": ts, "artist": artist, "album": album, "track": track,
                          "entry_id": entry, "play_id": play_id})
        # Ledger first: a failed commit leaves ids that read_ledger drops,
        # while a lost ledger would import these plays twice.
        write_atomic(folder / "imported.jsonl", lambda f: f.writelines(
            json.dumps(e, ensure_ascii=False) + "\n" for e in ledger + added))
        db.execute("COMMIT")
    except BaseException:
        db.execute("ROLLBACK")
        raise
    print(f"imported {len(added)} plays (play_event {added[0]['play_id']}-{added[-1]['play_id']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
