"""Run the sudden_drop network for one upload, timed from the upload itself.

Usage:
    python scripts/drop_on_start.py [seconds_before_drop]      (default 20)

1. Resets Toxiproxy to the steady profile. Do not run this during another upload.
2. Waits for a new run file in data/runs/. The server creates it with the first
   metrics sample, about one second after Start is clicked.
3. Drops the bandwidth on both paths that many seconds after the first sample,
   then reads the setting back to confirm it.

All network behaviour is emulated with Toxiproxy.
"""
import csv
import sys
import time
from pathlib import Path

import requests

import seed_toxiproxy as seed
from sudden_drop import DROP_RATE_KB, set_bandwidth

RUNS_DIR = Path(__file__).resolve().parent.parent / "data" / "runs"
POLL_S = 0.2
# Files the server keeps for all runs together; they grow during every run.
NOT_RUNS = {"summary.csv", "actions.csv"}


def run_files():
    """Size of each run file, so new files and reused names can be told apart."""
    return {p: p.stat().st_size for p in RUNS_DIR.glob("*.csv") if p.name not in NOT_RUNS}


def check_rate(expected_kb):
    """Stop with an error unless both paths report the expected bandwidth."""
    for path in seed.PATHS:
        name = path["name"]
        r = requests.get(f"{seed.API}/proxies/{name}/toxics/{name}_bandwidth", timeout=5)
        r.raise_for_status()
        rate = r.json()["attributes"]["rate"]
        if rate != expected_kb:
            sys.exit(f"ERROR: {name} is at {rate} KB/s, expected {expected_kb}. This run is not valid.")
    print(f"Confirmed: both paths are at {expected_kb} KB/s", flush=True)


def wait_for_run(before):
    """Return the first recorded row of the run that starts next."""
    while True:
        for path, size in run_files().items():
            if path not in before:
                with path.open(newline="") as f:
                    row = next(csv.DictReader(f), None)
                if row and row.get("state"):  # last column: the row is complete
                    return row
            elif size > before[path]:
                sys.exit(f"ERROR: {path.name} already existed. Stop the upload and use a new run name.")
        time.sleep(POLL_S)


def main():
    delay_s = float(sys.argv[1]) if len(sys.argv) > 1 else 20

    seed.clear_proxies()
    for path in seed.PATHS:
        seed.create_proxy(path["name"], path["listen"])
        seed.apply_profile(path["name"], seed.PROFILES["steady"])
    check_rate(seed.PROFILES["steady"]["rate"])

    before = run_files()
    print("READY: click Start on the page now.", flush=True)
    row = wait_for_run(before)
    print(f"Run started: {row['run']}  policy={row.get('policy')}  profile={row['profile']}  "
          f"deadline in {float(row['deadline_s']):.0f}s", flush=True)
    if row["profile"] != "sudden_drop":
        print("WARNING: the profile label on the page is not sudden_drop.", flush=True)

    drop_at = int(row["t"]) / 1000 + delay_s
    time.sleep(max(0, drop_at - time.time()))
    set_bandwidth(DROP_RATE_KB)
    print(f"Bandwidth dropped {time.time() - int(row['t']) / 1000:.1f}s after the first sample", flush=True)
    check_rate(DROP_RATE_KB)


if __name__ == "__main__":
    main()
