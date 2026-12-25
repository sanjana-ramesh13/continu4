"""End-to-end check of one finished run: services, run records, stored file, checkpoints.

Usage:
    python scripts/e2e_check.py <run_name> <local_file> [priority_start_pct priority_end_pct]

Do one upload on the page first (any profile and policy), then run this with the run
name and the file you uploaded. The priority range defaults to 40 60, as on the page.

Checks:
1. Services: FastAPI, Toxiproxy (path_a and path_b), tusd through both paths.
2. Run records: the run's CSV, exactly one summary row, and its actions.
3. Stored file: the joined upload made during the run has the same SHA-256 as the local file.
4. Checkpoints: the hash chain is intact, and the newest checkpoints match the local
   file's chunks and together cover every byte of it.

All network behaviour is emulated with Toxiproxy.
"""
import csv
import hashlib
import json
import sqlite3
import sys
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parent.parent
RUNS_DIR = ROOT / "data" / "runs"
UPLOADS_DIR = ROOT / "uploads"
DB_PATH = ROOT / "server" / "checkpoints.db"
API = "http://localhost:8000"
TOXIPROXY = "http://localhost:8474"
PATHS = {"path_a": 1081, "path_b": 1082}
CHUNK_SIZE = 256 * 1024  # same as CHUNK_SIZE in client/src/utils.js
CLOCK_SLACK_S = 5        # file times and sample times come from different clocks
ZERO_HASH = "0" * 64

results = []


def check(name, ok, detail=""):
    results.append(ok)
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f": {detail}" if detail else ""), flush=True)
    return ok


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def check_services():
    try:
        ok = requests.get(f"{API}/health", timeout=3).json() == {"status": "ok"}
    except requests.RequestException as e:
        ok = False
    check("FastAPI /health", ok, "" if ok else "start it: cd server && uvicorn app:app --port 8000")

    try:
        proxies = requests.get(f"{TOXIPROXY}/proxies", timeout=3).json()
    except requests.RequestException:
        proxies = {}
    for name, port in PATHS.items():
        check(f"Toxiproxy {name} exists", name in proxies,
              "" if name in proxies else "run: python scripts/seed_toxiproxy.py")
        try:
            r = requests.options(f"http://localhost:{port}/files/",
                                 headers={"Tus-Resumable": "1.0.0"}, timeout=5)
            ok = r.status_code in (200, 204) and "Tus-Resumable" in r.headers
        except requests.RequestException:
            ok = False
        check(f"tusd reachable through {name} (:{port})", ok)


def check_records(run):
    path = RUNS_DIR / f"{run}.csv"
    if not check("run CSV exists", path.exists(), str(path.relative_to(ROOT))):
        return None
    with path.open(newline="") as f:
        rows = list(csv.DictReader(f))
    check("run CSV has samples", len(rows) > 0, f"{len(rows)} rows")
    if not rows:
        return None
    has_model = "model_state" in rows[0]
    check("run CSV has model columns", has_model)

    with (RUNS_DIR / "summary.csv").open(newline="") as f:
        summary = [r for r in csv.DictReader(f) if r["run"] == run]
    check("exactly one summary row", len(summary) == 1, f"{len(summary)} found")
    if summary:
        s = summary[0]
        check("summary has a model_version", bool(s.get("model_version")), s.get("model_version", ""))
        print(f"       policy={s['policy']}  priority_on_time={s['priority_on_time']}  "
              f"priority_bytes_on_time={s['priority_bytes_on_time']}")

    actions_path = RUNS_DIR / "actions.csv"
    actions = []
    if actions_path.exists():
        with actions_path.open(newline="") as f:
            actions = [r for r in csv.DictReader(f) if r["run"] == run]
    policy = rows[0].get("policy", "")
    if policy == "no_action":
        check("no_action run logged no actions", len(actions) == 0, f"{len(actions)} found")
    else:
        check("actions recorded for this run", len(actions) > 0, f"{len(actions)} found")
    for a in actions:
        print(f"       action {a['type']}: {a['detail']}")
    return int(rows[0]["t"]) / 1000


def find_joined_upload(t_first, size):
    """The first joined (final) upload of this size made after the run started, whose
    parts were all created after the start too. The upload goes on after the deadline,
    when samples stop, so the join can come long after the last sample."""
    start = t_first - CLOCK_SLACK_S
    finals = []
    for info_path in UPLOADS_DIR.glob("*.info"):
        mtime = info_path.stat().st_mtime
        if mtime < start:
            continue
        info = json.loads(info_path.read_text())
        if info.get("IsFinal") and info.get("Size") == size:
            finals.append((mtime, info_path, info))
    for _, info_path, info in sorted(finals, key=lambda x: x[0]):
        parts = [UPLOADS_DIR / f"{pid}.info" for pid in info.get("PartialUploads", [])]
        if parts and all(p.exists() and p.stat().st_mtime >= start for p in parts):
            return info_path.with_suffix("")
    return None


def check_stored_file(local_file, t_first):
    size = local_file.stat().st_size
    stored = find_joined_upload(t_first, size)
    if not check("joined upload found in uploads/", stored is not None,
                 stored.name if stored else "no joined upload of this size after the run started"):
        return
    check("stored size matches", stored.stat().st_size == size, f"{stored.stat().st_size} bytes")
    local_hash, stored_hash = sha256_file(local_file), sha256_file(stored)
    check("stored SHA-256 matches the local file", local_hash == stored_hash, local_hash[:16] + "...")


def chunk_length(offset, size, boundaries):
    """Bytes in the chunk that starts at offset: a chunk never crosses a part boundary."""
    end = min([b for b in boundaries if b > offset] + [size])
    return min(CHUNK_SIZE, end - offset)


def check_checkpoints(local_file, pr_start, pr_end):
    if not check("checkpoint database exists", DB_PATH.exists(), str(DB_PATH.relative_to(ROOT))):
        return
    con = sqlite3.connect(DB_PATH)
    chain = con.execute("SELECT seq, offset, sha256, prev_hash, hash FROM checkpoint ORDER BY seq").fetchall()
    con.close()

    broken = None
    prev = ZERO_HASH
    for i, (seq, offset, sha, prev_hash, h) in enumerate(chain):
        body = json.dumps({"seq": seq, "offset": offset, "sha256": sha, "prev_hash": prev_hash},
                          sort_keys=True, separators=(",", ":"))
        if seq != i or prev_hash != prev or hashlib.sha256(body.encode()).hexdigest() != h:
            broken = seq
            break
        prev = h
    check("checkpoint hash chain intact", broken is None and len(chain) > 0,
          f"{len(chain)} entries" if broken is None else f"breaks at seq {broken}")

    # Walk back from the newest checkpoint while entries match this file.
    size = local_file.stat().st_size
    a, b = sorted((round(pr_start / 100 * size), round(pr_end / 100 * size)))
    boundaries = [x for x in (a, b) if 0 < x < size]
    # Stops as soon as every byte is covered, so older runs of the same file are not counted.
    ends = {}  # chunk start -> chunk end
    used, reach = 0, 0
    with local_file.open("rb") as f:
        for seq, offset, sha, _, _ in reversed(chain):
            if not 0 <= offset < size:
                break
            n = chunk_length(offset, size, boundaries)
            f.seek(offset)
            if hashlib.sha256(f.read(n)).hexdigest() != sha:
                break
            used += 1
            ends[offset] = max(ends.get(offset, 0), offset + n)
            reach = 0
            for start in sorted(ends):
                if start > reach:
                    break
                reach = max(reach, ends[start])
            if reach >= size:
                break
    check("newest checkpoints match the file and cover every byte", reach >= size,
          f"{used} checkpoints cover {reach} of {size} bytes")


def main():
    if len(sys.argv) not in (3, 5):
        sys.exit(__doc__)
    run, local_file = sys.argv[1], Path(sys.argv[2]).expanduser()
    pr_start, pr_end = (float(sys.argv[3]), float(sys.argv[4])) if len(sys.argv) == 5 else (40, 60)
    if not local_file.exists():
        sys.exit(f"Local file not found: {local_file}")

    print("== 1. Services")
    check_services()
    print(f"== 2. Run records ({run})")
    t_first = check_records(run)
    print("== 3. Stored file")
    if t_first:
        check_stored_file(local_file, t_first)
    else:
        check("stored file", False, "skipped: no run samples to date the upload")
    print("== 4. Checkpoints")
    check_checkpoints(local_file, pr_start, pr_end)

    failed = results.count(False)
    print(f"\n{len(results) - failed} passed, {failed} failed. Emulated network (Toxiproxy).")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
