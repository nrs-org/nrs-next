# nrs-next

Rust implementation of NRS (personal anime/manga/music scoring system),
per `../INFRA.md`.

## Dev environment

`direnv allow` (or `nix develop`) picks up `flake.nix` — rustc/cargo/clippy/
rustfmt/rust-analyzer, pinned to this machine's nixos-unstable revision.
`../musiclib-rs` pins the same revision. Both shells link with mold, and
dependencies build with line tables only, to keep incremental builds fast.

## Package

`nix build` builds `nrs-app` (`packages.default`). The package installs the
browser client under `share/nrs-app/assets` and serves it from there. Source
builds serve `crates/nrs-app/assets` from the checkout instead. Run it as
`nrs-app <database> [port]`. Set the store URLs with `NRS_ANIME_STORE_URL` and
`NRS_MUSIC_STORE_URL`. The anime store and musiclib are packaged in their own
repositories.

## Crates

- `nrs-core` — pure scoring engine (INFRA.md §4). No I/O, no store deps.
- `nrs-store` — the central `nrs.db` persistence and event log. It stores only
  opaque `(store, store_id)` references for entries.
- `nrs-entry-store` — client for the language-independent NRS Store Protocol.
- `nrs-import` — legacy XML import and DAH formula compatibility.
- `nrs-app` — the local Axum UI and CRUD surface.

## Entry stores

Anime, manga, novel, and visual-novel metadata is provided by the Go service
in `../nrs-anime-store-go`; music metadata by `../musiclib-rs`'s `server`.
The development launcher manages these along with musiclib's yt-dlp and
ytmusicapi helpers. Keep the three checkouts next to each other, then run:

```sh
./dev
```

This enters the pinned Nix shell automatically, builds the services, and opens
Process Compose's terminal UI. Open `http://127.0.0.1:3737/` once `nrs-app` is
healthy. Stores start before the app; the music store waits for both helpers.
Failed services restart up to three times, with a three-second backoff.
Readiness checks use local HTTP responses and do not fetch provider metadata.
The first start may take several minutes to fetch Nix packages and compile;
subsequent starts reuse Cargo and Go caches. Services rebuild when restarted.
Musiclib's binaries build in its own `devShells.build` environment (its
development shell without the git hook installer), so the stack and direct
`cargo` use in that checkout share one target cache.
Services run copies of their Rust executables saved in `.dev-stack/bin/`. When
`CARGO_SSD_TARGETS` (exported by a direnv hook) names an external drive, each
checkout builds in `$CARGO_SSD_TARGETS<checkout path>`. While that drive, or a
set `CARGO_TARGET_DIR`, is unavailable, services skip Cargo and run their saved
builds instead of rebuilding in `target/` on the main drive.
NRS frontend asset edits only require a browser refresh. Musiclib's player
HTML is read on each request in the default `release-live-web` profile (a
release build otherwise) and in `dev` builds; the `release` profile embeds
it, so run `./dev restart musiclib` and then refresh after editing it there.

Process Compose is pinned to 1.122.0. File watching is available but is not
configured; the current development loop uses explicit service restarts.
See `CLAUDE.md` for the edit/build workflow and how to select the Rust `dev`
profile for faster compilation.

```sh
./dev up -D              # run in the background, including after this shell exits
./dev status             # service status and health
./dev attach             # open the running stack's terminal UI
./dev logs musiclib      # inspect startup, build, and application logs
./dev restart musiclib   # rebuild and restart one service
./dev down               # stop the managed services in reverse dependency order
./dev check              # validate configuration without starting services
./dev cron status        # scheduled jobs: last and next runs
./dev cron run list-sync # run one scheduled job now
./dev deploy-edge        # build and deploy musiclib on the VPS
./dev deploy-frontend    # build and deploy the hosted PWA to Cloudflare
```

The deploy command runs `./deploy-edge` from the musiclib-rs checkout.
See its `docs/plan-edge-server.md` for the private SSH config. Use
`./dev deploy-edge --dry-run` to build locally or `./dev deploy-edge --rollback`
to restore the previous package. `./dev deploy-frontend` builds the player CSS
and `dist/musiclib/`, then runs `cf deploy` on it (`--dry-run` lists the
files). Hourly library sync runs independently.

### Scheduled jobs

The `nrs-cron` service (`scripts/nrs-cron.py`) runs these jobs while the
stack is up. Its schedules are cron expressions in local time:

| Job | Default | Does |
| --- | --- | --- |
| `mb-replication` | `10 * * * *` | `replication.sh` in the MusicBrainz mirror container (`NRS_MB_CONTAINER`, default `musicbrainz-docker-musicbrainz-1`) |
| `impact-periods` | `5 * * * *` | `POST /api/v1/impacts/refresh-periods` on nrs-app: saves meme, waifu, and PADS impacts whose period runs to `today` again once the (UTC) date has moved on |
| `musiclib-update` | `0 6 * * *` | `POST /api/update` on musiclib, waiting for the job: syncs musiclib's URL mirror, then the player's update roots |
| `list-sync` | `30 7 * * *` | `POST /api/v1/lists/sync?wait=true` on nrs-app: full MAL/AniList sync |
| `lastfm-backfill` | `20 * * * *` | `scripts/lastfm-backfill.py`: imports scrobbles from a Last.fm export (`lastfm-backfill/scrobbles.csv` beside musiclib's database) whose tracks are now in the library, into musiclib's play history; skipped without an export |
| `edge-sync` | `40 * * * *` | `musiclib-rs/scripts/edge-sync.py`: applies the edits made on the musiclib edge server (the always-on player on a VPS, musiclib-rs `docs/plan-edge-server.md`), builds a compact player database with `musiclib-rs/scripts/edge-snapshot.sql` and sends its changed pages with `sqlite3_rsync`. Skipped until `NRS_EDGE_URL` and `NRS_EDGE_SSH` are set in the environment or `~/.config/musiclib-rs/edge.env` |

Set `NRS_CRON_<JOB>` when starting the stack to change a schedule, for
example `NRS_CRON_LIST_SYNC="0 */6 * * *"`, or to `off`. A run missed while
the stack was down or the machine slept happens once when the scheduler is
next running; a newly added job waits for its first scheduled time. Job
output goes to `./dev logs nrs-cron`, and run state to `.dev-stack/cron/`.
The MusicBrainz checkout's own `replication-cron` compose file stays disabled,
so replication runs only from here.

The launcher defaults to the existing `nrs-strip.db`, the anime store's
`~/.local/share/nrs-anime-store/anime.db`, and musiclib's normal platform
data/config/cache directories. It
refuses to create a missing NRS database or take over occupied service ports;
stop separately launched servers before the first managed start. Logs, the
supervisor socket, and the Go executable live in the ignored `.dev-stack/`.
Stopping the stack leaves databases and caches in place.

Both stores read their own checkout's `.env`; inherited environment variables
take precedence. The music store's helper URLs and the app's store URLs are
wired to the managed local ports. Python, ytmusicapi, yt-dlp, and build tools
come from Nix, so starting helpers needs no separate Python installation or
`uv` download. Go is pinned separately at the anime store's compatible nixpkgs
revision without changing this project's Rust toolchain.

yt-dlp and ytmusicapi track their upstream branches, because YouTube changes
break them more often than the toolchain pin is updated. `nix/scrapers.nix`
builds them from source inputs on the main nixpkgs pin, so updates download
only their source. The yt-dlp-ejs input must match the exact version that
yt-dlp pins; evaluation fails with a message if they differ. yt-dlp is built
without ffmpeg and other extras, because musiclib's helper only reads metadata.
Update both tools and check them against YouTube:

```sh
scripts/update-scrapers.py
./dev down
nix develop -c ./dev up -D
```

`scripts/update-scrapers.py --no-update` runs only the checks.

Overrides are environment variables. Launcher paths resolve from `nrs-next`;
`ANIME_STORE_DB` follows the anime store's working directory:

| Variable | Default |
| --- | --- |
| `NRS_DB_PATH` | `nrs-strip.db` (must exist) |
| `NRS_ANIME_STORE_DIR` | `../nrs-anime-store-go` |
| `NRS_MUSICLIB_DIR` | `../musiclib-rs` |
| `ANIME_STORE_DB` | Anime store's existing configuration, otherwise `$XDG_DATA_HOME/nrs-anime-store/anime.db` |
| `NRS_MUSIC_STORE_DB` | `musiclib.db` in musiclib's data directory |
| `MUSICLIB_CONFIG_DIR`, `MUSICLIB_CACHE_DIR`, `MUSICLIB_DATA_DIR` | Musiclib's platform directories; passed to musiclib unchanged |
| `NRS_BUILD_PROFILE` | `release-live-web` (optimized builds that read the player HTML from source; `release` embeds it, `dev` compiles faster) |
| `NRS_APP_PORT` | `3737` |
| `NRS_ANIME_STORE_PORT` | `3738` |
| `NRS_MUSIC_STORE_PORT` | `4600` |
| `NRS_YTDLP_PORT` | `3000` |
| `NRS_YTMUSICAPI_PORT` | `9001` |
| `NRS_STACK_STATE_DIR` | `.dev-stack` (use a separate directory for a second stack) |

For example, `NRS_DB_PATH=nrs.db ./dev` selects the other NRS database. Pass the
same state-directory override to subsequent `status`, `attach`, and `down`
commands when running a second stack. Process Compose configuration lives in
`process-compose.yaml`; `./dev` also forwards other Process Compose commands.

To add your own services or override existing ones, put a Process Compose file
at `~/.config/nrs-stack/process-compose.yaml` (or set `NRS_STACK_LOCAL_CONFIG`).
`./dev` merges it over `process-compose.yaml` when it exists. It can use the
variables above and depend on stack services, for example
`depends_on: {musiclib: {condition: process_healthy}}`.

### Store endpoints

The app defaults to `http://127.0.0.1:3738` (anime) and
`http://127.0.0.1:4600` (music); set `NRS_ANIME_STORE_URL` /
`NRS_MUSIC_STORE_URL` to use different Store Protocol endpoints. The entries page accepts provider URLs and
IDs and persists only the opaque store ID returned by the service. Provider
identity, provenance, metadata aggregation, and deduplication remain
in the Go store.

## License

nrs-next is licensed under the [GNU Affero General Public License,
version 3 or later](LICENSE) (`AGPL-3.0-or-later`).

Third-party assets and dependencies retain their own licenses.
