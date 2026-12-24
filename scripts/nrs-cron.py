"""Scheduled jobs for the dev stack: the nrs-cron service and ./dev cron.

    nrs-cron.py               run the scheduler (process-compose's nrs-cron)
    nrs-cron.py status        each job's schedule, last run, and next run
    nrs-cron.py run JOB       run one job now, in the foreground

Schedules are cron expressions in local time. A run missed while the machine
slept or the stack was down happens once when the scheduler next sees it due.
Override a schedule with NRS_CRON_<JOB> (e.g. NRS_CRON_LIST_SYNC="0 */6 * * *"),
or set it to "off". A per-job lock keeps the scheduler and `run` from
overlapping; state lives in $NRS_STACK_STATE_DIR/cron/.
"""

from datetime import datetime, timedelta
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request


ROOT = Path(__file__).resolve().parent.parent
MUSICLIB_DIR = Path(os.environ.get("NRS_MUSICLIB_DIR", ROOT / "../musiclib-rs"))
STATE = Path(os.environ.get("NRS_STACK_STATE_DIR", ROOT / ".dev-stack")) / "cron"
APP = f"http://127.0.0.1:{os.environ.get('NRS_APP_PORT', '3737')}"
MUSIC = f"http://127.0.0.1:{os.environ.get('NRS_MUSIC_STORE_PORT', '4600')}"
DISCOGS = f"http://127.0.0.1:{os.environ.get('NRS_DISCOGS_PORT', '5002')}"
MB_CONTAINER = os.environ.get("NRS_MB_CONTAINER", "musicbrainz-docker-musicbrainz-1")
LMB_DIR = Path(os.environ.get("NRS_LMB_DIR", ROOT / "../lightweight-mb"))
LMB_DB = Path(os.environ.get("NRS_LMB_DB", "/mnt/cocker/mirrors/musicbrainz.db"))
LMB_TOKEN_FILE = Path(os.environ.get(
    "NRS_MB_TOKEN_FILE",
    Path.home() / ".config/musiclib-rs/metabrainz_access_token",
))
DISCOGS_DIR = Path(os.environ.get("NRS_DISCOGS_DIR", ROOT / "../lightweight-discogs"))
DISCOGS_DB = Path(os.environ.get(
    "NRS_DISCOGS_DB",
    "/mnt/cocker/mirrors/discogs.db",
))
DISCOGS_TMP_DIR = Path(os.environ.get(
    "NRS_DISCOGS_TMP_DIR",
    "/mnt/cocker/mirrors/tmp",
))


class Skipped(Exception):
    """The job had nothing to do, e.g. the service was already running it."""


def log(job, message):
    print(f"{datetime.now():%Y-%m-%d %H:%M:%S} [{job}] {message}", flush=True)


def http(method, url, body=None, timeout=60):
    """Return (status, decoded JSON body); HTTP errors return too."""
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(url, data=data, method=method,
                                     headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status, raw = response.status, response.read()
    except urllib.error.HTTPError as error:
        status, raw = error.code, error.read()
    try:
        return status, json.loads(raw) if raw else None
    except ValueError:
        return status, raw.decode(errors="replace")


# Jobs. Each logs its progress, raises on failure, and raises Skipped when
# there was nothing to do.

def mb_replication(job):
    # Prefer lightweight-mb plain WAL sync when its database is present;
    # fall back to musicbrainz-docker if NRS_MB_BACKEND=docker or DB absent.
    lmb_bin = LMB_DIR / "bin/lightweight-mb"
    if os.environ.get("NRS_MB_BACKEND") != "docker" and lmb_bin.is_file() and LMB_DB.is_file():
        env = dict(os.environ)
        if not env.get("METABRAINZ_ACCESS_TOKEN"):
            for cand in (LMB_TOKEN_FILE, Path.home() / "dev/musicbrainz-docker/local/secrets/metabrainz_access_token"):
                if cand.is_file():
                    env["METABRAINZ_ACCESS_TOKEN"] = cand.read_text().strip()
                    break
        if not env.get("METABRAINZ_ACCESS_TOKEN"):
            raise RuntimeError("METABRAINZ_ACCESS_TOKEN not set and token file not found")
        tmp_dir = DISCOGS_TMP_DIR
        tmp_dir.mkdir(parents=True, exist_ok=True)
        env["TMPDIR"] = str(tmp_dir)
        env["SQLITE_TMPDIR"] = str(tmp_dir)
        result = subprocess.run([str(lmb_bin), "sync", "--db", str(LMB_DB)],
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env)
        for line in result.stdout.splitlines():
            log(job, line)
        if result.returncode:
            raise RuntimeError(f"lightweight-mb sync exited with {result.returncode}")
        return
    # Legacy musicbrainz-docker replication.sh path.
    script = "replication.sh; rc=$?; tail -n 4 /musicbrainz-server/mirror.log; exit $rc"
    result = subprocess.run(["docker", "exec", MB_CONTAINER, "bash", "-c", script],
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    for line in result.stdout.splitlines():
        log(job, line)
    if result.returncode:
        raise RuntimeError(f"replication.sh exited with {result.returncode}")


def musiclib_update(job):
    # The update first catches musiclib's URL mirror up to the MusicBrainz
    # server (mb_sync_replication), then walks the player's update roots.
    status, body = http("POST", f"{MUSIC}/api/update", {})
    if status == 409:
        raise Skipped("an update is already running in musiclib")
    if status != 202:
        raise RuntimeError(f"POST /api/update: HTTP {status}: {body}")
    job_id = body["job_id"]
    log(job, f"started musiclib job {job_id}")
    stage = None
    unreachable_since = None
    while True:
        time.sleep(15)
        try:
            status, view = http("GET", f"{MUSIC}/api/jobs/{job_id}")
        except OSError as error:
            # Ride out a musiclib restart; the job then ends as interrupted.
            unreachable_since = unreachable_since or time.monotonic()
            if time.monotonic() - unreachable_since > 900:
                raise RuntimeError(f"musiclib unreachable for 15 minutes: {error}")
            continue
        unreachable_since = None
        if status != 200:
            raise RuntimeError(f"GET /api/jobs/{job_id}: HTTP {status}: {view}")
        progress = view.get("progress") or {}
        if progress.get("stage") != stage:
            stage = progress.get("stage")
            log(job, f"{stage}: {progress.get('message') or ''}".rstrip(": "))
        if view["status"] not in ("pending", "running", "canceling"):
            break
    report = view.get("result") or {}
    roots = report.get("roots") or []
    failed = [root for root in roots if root.get("error")]
    mirror = report.get("mirror") or {}
    log(job, f"{view['status']}: {len(roots) - len(failed)}/{len(roots)} roots, "
             f"mirror {mirror.get('from')} -> {mirror.get('to')}, "
             f"{report.get('youtube_units', 0)} YouTube units "
             f"({report.get('youtube_units_today', 0)} today)")
    for root in failed:
        log(job, f"root {root['id']} {root['url']}: {root['error']}")
    if view["status"] != "succeeded" or failed:
        raise RuntimeError(view.get("error") or f"{len(failed)} root(s) failed")


def list_sync(job):
    status, body = http("POST", f"{APP}/api/v1/lists/sync?wait=true", timeout=6 * 3600)
    if status == 409:
        raise Skipped("a list sync is already running in nrs-app")
    if status != 200:
        raise RuntimeError(f"POST /api/v1/lists/sync: HTTP {status}: {body}")
    failed = False
    for site in body["sites"]:
        log(job, f"{site['site']}: {site['stage']}, {site['saved']}/{site['changes']} saved, "
                 f"{site['failed']} failed, {site['in_sync']} in sync, "
                 f"{site['unknown']} unknown{', ' + site['note'] if site.get('note') else ''}")
        for error in site["errors"]:
            log(job, f"{site['site']}: {error}")
        failed |= site["stage"] == "failed" or site["failed"] > 0
    if failed:
        raise RuntimeError("list sync reported failures")


def impact_periods(job):
    # A meme, waifu, or PADS period that runs to `today` is resolved when the
    # impact is saved; nrs-app saves the stale ones again. Its `today` is the
    # UTC date, so this runs hourly and does nothing until the date changes.
    status, body = http("POST", f"{APP}/api/v1/impacts/refresh-periods", timeout=600)
    if status != 200:
        raise RuntimeError(f"POST /api/v1/impacts/refresh-periods: HTTP {status}: {body}")
    if not body["refreshed"] and not body["failed"]:
        raise Skipped(f"{body['current']} today-relative impact(s) already current")
    log(job, f"refreshed {len(body['refreshed'])}: {', '.join(body['refreshed'])}")
    for failure in body["failed"]:
        log(job, failure)
    if body["failed"]:
        raise RuntimeError(f"{len(body['failed'])} impact(s) failed")


def lastfm_backfill(job):
    # Imports Last.fm export scrobbles whose tracks are now in musiclib's
    # library; see scripts/lastfm-backfill.py for its files and rules.
    result = subprocess.run([sys.executable, str(ROOT / "scripts/lastfm-backfill.py")],
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    lines = result.stdout.splitlines()
    if result.returncode == 3:
        raise Skipped(lines[-1] if lines else "nothing new")
    for line in lines:
        log(job, line)
    if result.returncode:
        raise RuntimeError(f"lastfm-backfill.py exited with {result.returncode}")


def edge_sync(job):
    # Applies the edits made on the musiclib edge server (the always-on
    # player on the VPS) and sends it a fresh copy of the library; see
    # musiclib-rs/scripts/edge-sync.py for its configuration.
    result = subprocess.run([sys.executable, str(MUSICLIB_DIR / "scripts/edge-sync.py")],
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    lines = result.stdout.splitlines()
    if result.returncode == 3:
        raise Skipped(lines[-1] if lines else "no edge configured")
    for line in lines:
        log(job, line)
    if result.returncode:
        raise RuntimeError(f"edge-sync.py exited with {result.returncode}")


def discogs_sync(job):
    # Streams the latest monthly Discogs CC0 XML dump straight into a
    # zstd-compressed SQLite mirror and notifies the local server to reload.
    binary = DISCOGS_DIR / "bin/lightweight-discogs"
    if not binary.is_file():
        raise Skipped(f"lightweight-discogs binary not found: {binary}")
    # Ensure target directories live on mounted partitions (never create mount
    # dirs on a nearly-full root filesystem when an external drive is absent).
    for label, target in [("db", DISCOGS_DB.parent), ("tmp", DISCOGS_TMP_DIR)]:
        anchor = target
        while not anchor.exists() and anchor != anchor.parent:
            anchor = anchor.parent
        if anchor == Path("/") or anchor == Path("/run/media") or anchor == Path("/run/media/ayaneso"):
            raise Skipped(f"discogs {label} partition not mounted for {target}")
    env = dict(os.environ)
    env.setdefault("LD_ZSTD_LEVEL", "9")
    cmd = [
        str(binary), "sync",
        "--storage", "zstd",
        "--db", str(DISCOGS_DB),
        "--tmp-dir", str(DISCOGS_TMP_DIR),
        "--reload-url", f"{DISCOGS}/_reload",
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
    stderr_lines = []

    def pump_stderr():
        for line in proc.stderr:
            line = line.rstrip()
            stderr_lines.append(line)
            log(job, line)

    t = threading.Thread(target=pump_stderr, daemon=True)
    t.start()
    stdout = proc.stdout.read()
    t.join()
    rc = proc.wait()
    if rc != 0:
        raise RuntimeError(f"lightweight-discogs sync exited with {rc}")
    try:
        report = json.loads(stdout)
    except ValueError:
        report = {}
    state = report.get("state") or {}
    if report.get("updated") is False:
        raise Skipped(f"already on dump {state.get('dump_date', '?')}")
    log(job, f"synced dump {state.get('dump_date', '?')}: "
             f"{state.get('artists', 0)} artists, {state.get('masters', 0)} masters, "
             f"{state.get('releases', 0)} releases "
             f"({state.get('database_bytes', 0) / (1024 ** 3):.2f} GiB)")


JOBS = {
    "mb-replication": ("10 * * * *", mb_replication),
    "impact-periods": ("5 * * * *", impact_periods),
    "musiclib-update": ("0 6 * * *", musiclib_update),
    "list-sync": ("30 7 * * *", list_sync),
    "lastfm-backfill": ("20 * * * *", lastfm_backfill),
    "discogs-sync": ("0 4 3 * *", discogs_sync),
    "edge-sync": ("40 * * * *", edge_sync),
}


def schedule(name):
    """The job's cron expression, or None when it is off."""
    value = os.environ.get("NRS_CRON_" + name.upper().replace("-", "_"), JOBS[name][0])
    return None if value.strip().lower() == "off" else value


# Cron expressions: minute hour day-of-month month day-of-week, each a list of
# *, N, A-B, optionally /STEP. Sunday is 0 or 7.

FIELDS = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 7)]


def parse_cron(expression):
    parts = expression.split()
    if len(parts) != 5:
        raise ValueError(f"expected 5 fields: {expression!r}")
    fields = []
    for part, (low, high) in zip(parts, FIELDS):
        values = set()
        for item in part.split(","):
            span, _, step = item.partition("/")
            if span == "*":
                start, end = low, high
            elif "-" in span:
                start, end = map(int, span.split("-"))
            else:
                start = end = int(span)
                if step:
                    end = high
            if not low <= start <= end <= high:
                raise ValueError(f"{item!r} out of range in {expression!r}")
            values.update(range(start, end + 1, int(step) if step else 1))
        fields.append(values)
    if 7 in fields[4]:
        fields[4].add(0)
    # As in cron, a restricted day-of-month and day-of-week match either.
    any_day = (parts[2] == "*", parts[4] == "*")
    return fields, any_day


def next_run(expression, after):
    """The first matching minute strictly after `after`."""
    (minutes, hours, days, months, weekdays), (any_dom, any_dow) = parse_cron(expression)
    t = after.replace(second=0, microsecond=0) + timedelta(minutes=1)
    limit = t + timedelta(days=366 * 5)
    while t < limit:
        dom, dow = t.day in days, t.isoweekday() % 7 in weekdays
        day_ok = (dom and dow) if any_dom or any_dow else (dom or dow)
        if t.month not in months or not day_ok:
            t = (t + timedelta(days=1)).replace(hour=0, minute=0)
        elif t.hour not in hours:
            t = (t + timedelta(hours=1)).replace(minute=0)
        elif t.minute not in minutes:
            t += timedelta(minutes=1)
        else:
            return t
    raise ValueError(f"{expression!r} never matches")


# State: per job, when it was first scheduled, and its last run's start, end,
# and outcome. Times are local ISO timestamps.

state_lock = threading.Lock()


def update_state(name, **fields):
    STATE.mkdir(parents=True, exist_ok=True)
    path = STATE / "state.json"
    with state_lock, open(STATE / "state.lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            state = json.loads(path.read_text())
        except FileNotFoundError:
            state = {}
        state.setdefault(name, {}).update(fields)
        partial = path.with_name("state.json.partial")
        partial.write_text(json.dumps(state, indent=2) + "\n")
        os.replace(partial, path)
        return state[name]


def read_state():
    try:
        return json.loads((STATE / "state.json").read_text())
    except FileNotFoundError:
        return {}


def due_at(name, job_state):
    """When the job is next due: after its last start or end, whichever is
    later, or after the scheduler first saw it, so a job is not run immediately
    when it is added. Counting from the end moves the due time past slots that
    came up while a long run was still going, which start no run."""
    expression = schedule(name)
    base = (max(job_state.get("last_start") or "", job_state.get("last_end") or "")
            or job_state.get("since"))
    if expression is None or base is None:
        return None
    return next_run(expression, datetime.fromisoformat(base))


def run_job(name):
    """Run the job unless it is running elsewhere; return its outcome."""
    STATE.mkdir(parents=True, exist_ok=True)
    with open(STATE / f"{name}.lock", "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            log(name, "already running; not starting another run")
            return "running"
        start = datetime.now()
        update_state(name, last_start=start.isoformat(timespec="seconds"))
        log(name, "starting")
        try:
            JOBS[name][1](name)
            outcome, message = "succeeded", None
        except Skipped as reason:
            outcome, message = "skipped", str(reason)
        except Exception as error:  # report every failure, keep scheduling
            outcome, message = "failed", f"{type(error).__name__}: {error}"
        end = datetime.now()
        update_state(name, last_end=end.isoformat(timespec="seconds"),
                     last_outcome=outcome, last_message=message)
        log(name, f"{outcome} after {end - start}".split(".")[0]
                  + (f": {message}" if message else ""))
        return outcome


def daemon():
    for name in JOBS:
        expression = schedule(name)
        if expression is not None:
            parse_cron(expression)
        state = read_state().get(name, {})
        if "since" not in state:
            state = update_state(name, since=datetime.now().isoformat(timespec="seconds"))
        due = due_at(name, state)
        log(name, f"schedule {expression or 'off'}"
                  + (f", next run {due:%Y-%m-%d %H:%M}" if due else ""))
    # The due time each job was last started for: a run records its start, which
    # moves the due time on, so each due time starts at most one run.
    started = {}
    while True:
        now = datetime.now()
        state = read_state()
        for name in JOBS:
            due = due_at(name, state.get(name, {}))
            if due is not None and due <= now and started.get(name) != due:
                started[name] = due
                threading.Thread(target=run_job, args=(name,), daemon=True).start()
        # Wall-clock polling, so a suspend shows up as missed runs on resume.
        time.sleep(20)


def status():
    state = read_state()
    for name in JOBS:
        job_state = state.get(name, {})
        due = due_at(name, job_state)
        print(f"{name}: {schedule(name) or 'off'}")
        if job_state.get("last_start"):
            print(f"  last run   {job_state['last_start']} -> "
                  f"{job_state.get('last_end') or 'running?'} "
                  f"{job_state.get('last_outcome') or ''}"
                  + (f": {job_state['last_message']}" if job_state.get("last_message") else ""))
        print(f"  next run   {due:%Y-%m-%d %H:%M}" if due else
              "  next run   - (the scheduler has not seen this job yet)")


if __name__ == "__main__":
    command = sys.argv[1:] or ["daemon"]
    if command == ["daemon"]:
        daemon()
    elif command == ["status"]:
        status()
    elif len(command) == 2 and command[0] == "run" and command[1] in JOBS:
        sys.exit(0 if run_job(command[1]) in ("succeeded", "skipped") else 1)
    else:
        sys.exit(f"Usage: {sys.argv[0]} [daemon | status | run {{{','.join(JOBS)}}}]")
