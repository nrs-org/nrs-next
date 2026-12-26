# nrs-next development

NRS is a Rust workspace with a local browser UI. Use the Nix and
process-compose launcher in this repository to manage its services.

## Running the stack

Check `./dev status` first and reuse the running stack. Use these commands
instead of starting separate unmanaged copies of the servers:

```sh
./dev up -D               # start all services in the background
./dev status              # current processes and readiness
./dev attach              # process-compose terminal dashboard
./dev logs nrs-app        # build and application output for one service
./dev restart nrs-app     # rebuild and restart the changed service
./dev down                # stop the managed stack
./dev check               # validate configuration without starting services
./dev cron status         # scheduled jobs (nrs-cron): last and next runs
./dev cron run JOB        # run one job (see `./dev cron status`) now
./dev version             # process-compose version
./dev deploy-edge         # deploy the musiclib edge player to the VPS (--dry-run, --rollback)
./dev deploy-frontend     # build and deploy the hosted PWA to Cloudflare (--dry-run)
```

`./dev` without arguments starts the stack with its terminal dashboard.
It enters the pinned Nix shell automatically. `process-compose.yaml` defines
the processes, readiness checks, dependencies, and restart policies;
`scripts/dev-stack.py` contains their build and launch commands. This setup
runs native processes and uses existing databases and build caches.

| Service | Source checkout | Default port |
| --- | --- | --- |
| `nrs-app` | This repository | 3737 |
| `anime-store` | `../nrs-anime-store-go` | 3738 |
| `musiclib` | `../musiclib-rs` | 4600 |
| `ytdlp` | `../musiclib-rs` | 3000 |
| `ytmusicapi` | `../musiclib-rs` | 9001 |

The app waits for both stores to become healthy; musiclib waits for both
helpers. Open `http://127.0.0.1:3737/` for the UI. Logs and the supervisor's
Unix socket live in the ignored `.dev-stack/` directory.

`nrs-cron` starts after the app and runs the jobs in the `JOBS` table of
`scripts/nrs-cron.py`, such as MusicBrainz replication, the musiclib update,
the list sync and the edge sync (README.md covers schedules and overrides).
It is the only scheduler for them; do not add OS cron entries or systemd
timers.

## Edit, build, and refresh

Keep the stack running and restart only the affected service after backend
changes. Cargo and Go reuse their build caches; a restart checks for changes
and builds before launching the new executable.

| Changed code | Action |
| --- | --- |
| `crates/nrs-app/assets/` HTML or JavaScript modules | Refresh the browser; no build or server restart |
| `crates/nrs-app/web/src/*.css`, or Tailwind/daisyUI class names in `assets/` | `npm --prefix crates/nrs-app/web run build` (or `run watch`), then refresh. Commit the generated `assets/css/ui.css`: the edge and Nix builds ship it without Node |
| NRS Rust crates, including scoring and persistence | `./dev restart nrs-app` |
| Musiclib player HTML/JS (`../musiclib-rs/src/bin/server/frontend/`: `index.html`, `js/` modules) | Refresh the browser in the `dev` and `release-live-web` profiles; `./dev restart musiclib` first in `release` |
| Musiclib player CSS (`../musiclib-rs/web/src/*.css`, or Tailwind/daisyUI class names in the frontend) | `npm --prefix ../musiclib-rs/web run build` (or `run watch`), then refresh. The generated `frontend/css/ui.css` is gitignored: the Nix builds (`nix/ui-css.nix`) and `deploy-frontend` build it, but a fresh checkout needs this command before `cargo run` |
| Musiclib server or library Rust code | `./dev restart musiclib` |
| Anime store Go code | `./dev restart anime-store` |
| yt-dlp wrapper Rust code | `./dev restart ytdlp` |
| ytmusicapi Python script | `./dev restart ytmusicapi` |

Musiclib embeds its player files (the whole `frontend/` directory) in release binaries. Its `dev` builds read the
HTML from the source tree on each request, so player asset edits in that
profile only need a browser refresh. Verify the served `/player` page after
restarting a release build; an unbuilt source fix is not yet live.

The default profile is `release-live-web`: optimized release builds, with
`MUSICLIB_LIVE_FRONTEND` set so the player HTML is read from the source tree,
as in `dev`. Unoptimized builds made musiclib's soft-dedup after each import
two to three times slower. `release` runs the same builds (sharing their
cache and saved executables) with the player files embedded. For faster
compilation, start the supervisor with the `dev` profile:

```sh
./dev down
NRS_BUILD_PROFILE=dev ./dev up -D
```

nrs-app serves `crates/nrs-app/assets/` from the checkout in every profile.

The supervisor retains its startup environment. Set the profile when starting
the stack; setting it only on a later `./dev restart` client invocation does
not change the running supervisor's environment. Switching profiles may need
an initial build into the separate Cargo profile cache.

Cargo output lives on an external SSD (`$CARGO_SSD_TARGETS`, exported by
`~/.config/direnv/lib/cargo-target-ssd.sh`). Services run copies of their
Rust executables from `.dev-stack/bin/<profile>/`. While the drive is
unmounted, starts and restarts skip Cargo and run those saved builds, so
source changes are not live until the drive is back and the service restarts.
Do not unset `CARGO_TARGET_DIR` to build in `target/` on the main drive.

Process-compose is pinned to 1.122.0 and supports file watching. Automatic
rebuilds on save are not configured in `process-compose.yaml`; use the manual
restart workflow above. Changes to Nix dependencies or the launch environment
require stopping and starting the stack to use the new environment.

yt-dlp and ytmusicapi are built from upstream source in `nix/scrapers.nix`.
Update them with `scripts/update-scrapers.py`, not by updating the main
`nixpkgs` pin; the script also keeps the yt-dlp-ejs input at yt-dlp's pin.

## Data and configuration

- The selected NRS database is `nrs-strip.db`. Set `NRS_DB_PATH` to select
  another existing database; the launcher refuses to create a missing one.
- Anime metadata defaults to `~/.local/share/nrs-anime-store/anime.db`
  (`$XDG_DATA_HOME/nrs-anime-store/`). Musiclib uses
  its normal platform data directory (`~/.local/share/musiclib-rs/` on Linux).
- Each store loads its own checkout's `.env`; inherited environment variables
  take precedence. Musiclib also reads its normal platform configuration.
- The launcher wires service URLs to the managed local ports. See `README.md`
  for port, checkout, data path, and state-directory overrides.
- Occupied ports are reported instead of taking over existing services. Use
  the supervisor commands to inspect and stop its own services.
- Keep databases, backups, credentials, logs, and build output out of commits.
  For integration checks that write data, use database snapshots and separate
  ports/state directories.

Use the Git-backed `nix develop` or `nix develop .` when running tools directly.
`nix develop path:.` includes ignored local data in source snapshots and can
copy large database backups into the Nix store.

## Workspace and verification

- `nrs-core`: scoring engine, without I/O or store dependencies.
- `nrs-store`: NRS persistence and event log; entry references are opaque IDs.
- `nrs-entry-store`: HTTP client for the NRS Store Protocol.
- `nrs-import`: legacy imports and synchronization tools.
- `nrs-app`: local Axum API and browser client: native ES modules in `assets/js/` (no bundler), styled by Tailwind 4 + daisyUI 5 compiled from `web/` into the committed `assets/css/ui.css`. Run `npm --prefix crates/nrs-app/web install` once (Node is in the dev shell). Themes: `nrs-night` (dark) and `nrs-sleeve` (light).

Run commands inside `nix develop` or prefix them with `nix develop -c`:

```sh
cargo check -p nrs-app
cargo test -p nrs-app         # API/backend changes
cargo test -p nrs-core        # scoring changes
git diff --check
```

Choose checks appropriate to the changed code. For frontend asset changes,
refresh the running UI and verify the affected interaction. For launcher
changes, run `./dev check` and verify the affected lifecycle behavior.
