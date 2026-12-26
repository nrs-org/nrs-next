"""Service commands for ./dev. Process Compose owns their process groups."""

import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys

from dotenv import load_dotenv


ROOT = Path(__file__).resolve().parent.parent


def path_setting(name, default):
    path = Path(os.environ.get(name, default)).expanduser()
    return path if path.is_absolute() else ROOT / path


ANIME = path_setting("NRS_ANIME_STORE_DIR", ROOT / "../nrs-anime-store-go")
MUSIC = path_setting("NRS_MUSICLIB_DIR", ROOT / "../musiclib-rs")
STATE = path_setting("NRS_STACK_STATE_DIR", ROOT / ".dev-stack")
DB = path_setting("NRS_DB_PATH", ROOT / "nrs-strip.db")
# Copies of the last Rust builds, on the main drive with the other state.
BIN = STATE / "bin"
PORTS = {
    "nrs-app": os.environ.get("NRS_APP_PORT", "3737"),
    "anime-store": os.environ.get("NRS_ANIME_STORE_PORT", "3738"),
    "musiclib": os.environ.get("NRS_MUSIC_STORE_PORT", "4600"),
    "ytdlp": os.environ.get("NRS_YTDLP_PORT", "3000"),
    "ytmusicapi": os.environ.get("NRS_YTMUSICAPI_PORT", "9001"),
}


def preflight():
    for repo, manifest in [(ANIME, "go.mod"), (MUSIC, "Cargo.toml")]:
        if not (repo / manifest).is_file():
            sys.exit(f"Missing checkout: {repo} ({manifest}). See README.md.")
    if not DB.is_file():
        sys.exit(f"NRS database not found: {DB}. Set NRS_DB_PATH to an existing database.")
    occupied = []
    seen = set()
    for service, value in PORTS.items():
        try:
            port = int(value)
            if not 1 <= port <= 65535 or port in seen:
                raise ValueError
        except ValueError:
            sys.exit(f"Invalid or duplicate port for {service}: {value}")
        seen.add(port)
        with socket.socket() as listener:
            # Match the servers' reuse behavior so TIME_WAIT after ./dev down
            # does not look like a still-running listener on the next startup.
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                listener.bind(("127.0.0.1", port))
            except OSError as exc:
                occupied.append(f"  {service}: 127.0.0.1:{port}: {exc.strerror}")
    if occupied:
        sys.exit("Cannot start the stack:\n" + "\n".join(occupied)
                 + "\nStop existing services first, or select different ports (README.md)."
                 + "\nUse ./dev status or ./dev attach if this stack is already running.")
    print(f"Starting NRS at http://127.0.0.1:{PORTS['nrs-app']} (database: {DB})", flush=True)


def cargo_env(repo):
    """Return the environment for Cargo builds in repo, or None to skip them.

    ~/.config/direnv/lib/cargo-target-ssd.sh keeps Cargo output on an external
    SSD under $CARGO_SSD_TARGETS, mirroring each checkout's path. Resolve that
    directory here for each checkout and launch: direct cargo use in a checkout
    and the stack then share one cache, and a restart builds again after the
    drive returns. While the target directory is unavailable, services run
    their saved builds instead of rebuilding in the checkout's target/.
    """
    env = dict(os.environ)
    ssd = env.get("CARGO_SSD_TARGETS")
    if ssd:
        env["CARGO_TARGET_DIR"] = ssd + str(repo.resolve())
    if target := env.get("CARGO_TARGET_DIR"):
        try:
            Path(target).mkdir(parents=True, exist_ok=True)
        except OSError:
            return None
    return env


def cargo_binary(repo, profile, binary, build):
    """Build binary with the build command and return the path of its saved copy.

    Services run the copy, so a running stack does not keep the external drive
    busy, and later starts can reuse it while the drive is missing.
    """
    saved = BIN / profile / binary
    env = cargo_env(repo)
    if env is None:
        if not saved.is_file():
            sys.exit(f"Cargo target directory unavailable (external drive missing?) "
                     f"and no saved {profile} build of {binary} in {saved.parent}.")
        print(f"Cargo target directory unavailable (external drive missing?); running the "
              f"saved {profile} build of {binary}. Source changes since that build are "
              f"not included.", file=sys.stderr, flush=True)
        return str(saved)
    result = subprocess.run(build + ["--message-format=json-render-diagnostics"],
                            env=env, stdout=subprocess.PIPE, text=True, check=True)
    # Skip anything other than Cargo's JSON messages on stdout.
    for line in result.stdout.splitlines():
        if line.startswith("{"):
            message = json.loads(line)
            if (message.get("reason") == "compiler-artifact"
                    and message["target"]["name"] == binary
                    and message.get("executable")):
                built = os.stat(message["executable"])
                try:
                    old = saved.stat()
                    unchanged = (old.st_size, old.st_mtime_ns) == (built.st_size, built.st_mtime_ns)
                except FileNotFoundError:
                    unchanged = False
                if not unchanged:
                    saved.parent.mkdir(parents=True, exist_ok=True)
                    partial = saved.with_name(saved.name + ".partial")
                    shutil.copy2(message["executable"], partial)
                    os.replace(partial, saved)
                return str(saved)
    sys.exit(f"Cargo did not report an executable for {binary}")


def music_binary(profile, binary):
    """Build a musiclib binary in musiclib's dev environment; return its path.

    Building musiclib from a single shell keeps the toolchain and the
    environment that build scripts track identical between the stack and
    direct work in that checkout, so both reuse one target/ cache. Both
    binaries use the same features so they share one library build.
    """
    return cargo_binary(MUSIC, profile, binary, [
        "nix", "develop", f"{MUSIC}#build", "-c", "cargo", "build", "--locked",
        "--profile", profile, "--features", "store_protocol,nrs,ffi-system", "--bin", binary])


def run(service):
    repo = ANIME if service == "anime-store" else ROOT if service == "nrs-app" else MUSIC
    os.chdir(repo)
    # Go does not load .env itself. Use the same parsing and inherited-env
    # precedence for every service, without evaluating credentials as shell code.
    load_dotenv(repo / ".env", override=False)
    profile = os.environ.get("NRS_BUILD_PROFILE", "release-live-web")
    # release-live-web is the release build, with the musiclib player HTML read
    # from the source tree as in dev builds (nrs-app always serves its assets
    # from the checkout).
    if profile == "release-live-web":
        profile = "release"
        os.environ["MUSICLIB_LIVE_FRONTEND"] = "1"

    if service == "anime-store":
        os.environ["ANIME_STORE_BIND"] = f"127.0.0.1:{PORTS[service]}"
        STATE.mkdir(parents=True, exist_ok=True)
        binary = str(STATE / "anime-store")
        subprocess.run(["go", "build", "-o", binary, "."], check=True)
        command = [binary]
    elif service == "ytmusicapi":
        os.environ["HOST"] = "127.0.0.1"
        os.environ["PORT"] = PORTS[service]
        command = ["python3", "-u", "src/bin/ytmusicapi_server.py"]
    elif service == "ytdlp":
        os.environ["PROVIDER_SERVER_ADDR"] = f"127.0.0.1:{PORTS[service]}"
        os.environ.setdefault("RUST_LOG", "info")
        command = [music_binary(profile, "ytdlp_server")]
    elif service == "musiclib":
        # YTDLP_SERVER_URL and YTMUSICAPI_SERVER_URL are injected by
        # musiclib-rs/compose/{ytdlp,ytmusicapi}.yaml when those overlays are active.
        # The player's shuffle mix reads NRS scores on demand.
        os.environ["NRS_APP_URL"] = f"http://127.0.0.1:{PORTS['nrs-app']}"
        # Frozen score-anchor ladder for the quick-rate panel (read-only).
        os.environ.setdefault(
            "NRS_ANCHORS_DB",
            str(path_setting("NRS_ANCHORS_DB", ROOT / "scratch/rebalance-2026/state.sqlite")),
        )
        # match.rhai loads the learned matcher through the ffi module; without
        # it soft-dedup still runs but scores every pair DISTINCT.
        command = [music_binary(profile, "server"),
                   "--listen", f"127.0.0.1:{PORTS[service]}"]
        if "NRS_MUSIC_STORE_DB" in os.environ:
            command += ["--db", str(path_setting("NRS_MUSIC_STORE_DB", ""))]
    elif service == "nrs-app":
        os.environ["NRS_ANIME_STORE_URL"] = f"http://127.0.0.1:{PORTS['anime-store']}"
        os.environ["NRS_MUSIC_STORE_URL"] = f"http://127.0.0.1:{PORTS['musiclib']}"
        binary = cargo_binary(ROOT, profile, "nrs-app", [
            "cargo", "build", "--locked", "--profile", profile, "-p", "nrs-app",
            "--bin", "nrs-app"])
        command = [binary, str(DB), PORTS[service]]
    else:
        sys.exit(f"Unknown service: {service}")
    os.execvp(command[0], command)


if __name__ == "__main__":
    if sys.argv[1] == "preflight":
        preflight()
    else:
        run(sys.argv[1])
