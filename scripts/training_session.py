"""Guided recording of the training runs for the risk model.

Usage:
    python scripts/training_session.py            run the next runs of the plan
    python scripts/training_session.py --list     show the plan and what is recorded
    python scripts/training_session.py --only <run name>    record only that run

For each run it sets the network, tells you the run name and deadline to type on the
page, changes the network during the run (drops and ramps), and restores full speed
at the deadline. After the deadline no samples are recorded, so the rest of the upload
only needs to finish; restoring the speed saves several minutes per run.

The page settings are the same for every run: file ~/bigfile.bin, priority range
40-60, policy no_action. Only the run name, the profile label and the deadline change.

The plan can be stopped with Ctrl+C at any time and continued later: runs already in
summary.csv are skipped. Each profile starts with a calibration run with a generous
deadline; the later deadlines are set just below and above the time the priority part
needed in that run, so the same network gives both outcomes.

All network behaviour is emulated with Toxiproxy.
"""
import csv
import sys
import time
from pathlib import Path

import requests

import seed_toxiproxy as seed

ROOT = Path(__file__).resolve().parent.parent
RUNS_DIR = ROOT / "data" / "runs"
SUMMARY = RUNS_DIR / "summary.csv"
NOT_RUNS = {"summary.csv", "actions.csv"}
POLL_S = 0.5
FAST = {"latency": 20, "jitter": 5, "rate": 625, "loss_pct": 0}


def const(latency, jitter, rate, loss_pct):
    settings = {"latency": latency, "jitter": jitter, "rate": rate, "loss_pct": loss_pct}
    return lambda elapsed: settings


def ramp(start, end, over_s, step_s=5):
    """Move linearly from start to end settings over over_s seconds, in steps."""
    def at(elapsed):
        f = min(1.0, (elapsed // step_s) * step_s / over_s)
        return {k: round(start[k] + f * (end[k] - start[k])) for k in start}
    return at


def drop_after(drop_s, rate):
    def at(elapsed):
        return FAST if elapsed < drop_s else {**FAST, "rate": rate}
    return at


NETWORKS = {
    "steady": const(20, 5, 625, 0),
    "noisy": const(50, 120, 300, 2),
    "degrading": ramp({"latency": 20, "jitter": 5, "rate": 625, "loss_pct": 0},
                      {"latency": 150, "jitter": 40, "rate": 100, "loss_pct": 2}, over_s=60),
    "drop45": drop_after(45, 40),
    "drop30": drop_after(30, 40),
    # Never used for anything but this profile: the test for a new network.
    "lossy": const(70, 15, 400, 4),
}

# (run name, profile label on the page, network, deadline)
# deadline: a number of seconds, ("calibrate", guess_s), or ("x", factor, calibration run)
PLAN = []
for profile, guess in [("steady", 51), ("noisy", 150), ("degrading", 120), ("lossy", 150)]:
    calib = f"train_{profile}_1"
    PLAN += [
        (calib, profile, profile, ("calibrate", guess)),
        (f"train_{profile}_2", profile, profile, ("x", 0.70, calib)),
        (f"train_{profile}_3", profile, profile, ("x", 1.25, calib)),
        (f"train_{profile}_4", profile, profile, ("x", 0.88, calib)),
    ]
# train_noisy_2 and _3 were recorded with deadlines 263 and 469 instead of 76 and 135.
# Both arrived on time and stay in as on-time examples; these two runs replace them.
_i = [p[0] for p in PLAN].index("train_noisy_4") + 1
PLAN[_i:_i] = [
    ("train_noisy_5", "noisy", "noisy", ("x", 0.70, "train_noisy_1")),
    ("train_noisy_6", "noisy", "noisy", ("x", 1.25, "train_noisy_1")),
]
PLAN += [
    ("train_drop45_1", "sudden_drop", "drop45", 150),
    ("train_drop45_2", "sudden_drop", "drop45", 85),
    ("train_drop30_1", "sudden_drop", "drop30", 260),
    ("train_drop30_2", "sudden_drop", "drop30", 190),
]
# lossy goes last, so the other profiles are recorded even if the session is cut short.
PLAN.sort(key=lambda p: p[1] == "lossy")


def summary_rows():
    if not SUMMARY.exists():
        return {}
    with SUMMARY.open(newline="") as f:
        return {r["run"]: r for r in csv.DictReader(f)}


def priority_time(run):
    """Seconds from the first sample until the priority part was complete, or None."""
    path = RUNS_DIR / f"{run}.csv"
    if not path.exists():
        return None
    with path.open(newline="") as f:
        rows = list(csv.DictReader(f))
    t0 = int(rows[0]["t"])
    for r in rows:
        if r.get("priority_remaining_bytes") and float(r["priority_remaining_bytes"]) <= 0:
            return (int(r["t"]) - t0) / 1000
    return None


def deadline_for(spec, done):
    """Deadline in seconds, or None if it depends on a calibration run not recorded yet."""
    if isinstance(spec, (int, float)):
        return int(spec)
    if spec[0] == "calibrate":
        return int(spec[1] * 2.5)
    _, factor, calib = spec
    if calib not in done:
        return None
    needed = priority_time(calib)
    if needed is None:
        with (RUNS_DIR / f"{calib}.csv").open(newline="") as f:
            needed = 1.5 * float(next(csv.DictReader(f))["deadline_s"])
        print(f"WARNING: the priority part of {calib} was late, so its time is unknown. "
              f"Using 1.5 x its deadline: {needed:.0f}s.")
    return max(25, int(round(factor * needed)))


def set_network(s):
    for path in seed.PATHS:
        name = path["name"]
        requests.post(f"{seed.API}/proxies/{name}/toxics/{name}_latency",
                      json={"attributes": {"latency": s["latency"], "jitter": s["jitter"]}}).raise_for_status()
        requests.post(f"{seed.API}/proxies/{name}/toxics/{name}_bandwidth",
                      json={"attributes": {"rate": s["rate"]}}).raise_for_status()
        loss_url = f"{seed.API}/proxies/{name}/toxics/{name}_loss"
        if s["loss_pct"] > 0:
            r = requests.post(loss_url, json={"toxicity": s["loss_pct"] / 100})
            if r.status_code == 404:
                requests.post(f"{seed.API}/proxies/{name}/toxics", json={
                    "name": f"{name}_loss", "type": "timeout", "stream": "upstream",
                    "toxicity": s["loss_pct"] / 100, "attributes": {"timeout": 0},
                }).raise_for_status()
            else:
                r.raise_for_status()
        else:
            requests.delete(loss_url)


def fresh_network(s):
    seed.clear_proxies()
    for path in seed.PATHS:
        seed.create_proxy(path["name"], path["listen"])
        seed.apply_profile(path["name"], FAST)
    set_network(s)


def run_files():
    return {p: p.stat().st_size for p in RUNS_DIR.glob("*.csv") if p.name not in NOT_RUNS}


def wait_for_run(before):
    """First complete row of the run that starts next."""
    while True:
        for path in run_files():
            if path not in before:
                with path.open(newline="") as f:
                    row = next(csv.DictReader(f), None)
                if row and row.get("state"):
                    return row
        time.sleep(POLL_S)


def record(name, profile, network, deadline):
    schedule = NETWORKS[network]
    fresh_network(schedule(0))
    print("\n" + "=" * 64)
    print(f"  Run name:  {name}")
    print(f"  Profile:   {profile}")
    print(f"  Deadline:  {deadline}")
    print("  Policy:    no_action    File: ~/bigfile.bin    Priority: 40 - 60")
    print("=" * 64)
    print("READY: type these on the page and click Start.", flush=True)

    row = wait_for_run(run_files())
    run, t0 = row["run"], int(row["t"]) / 1000
    deadline_at = t0 + float(row["deadline_s"])
    if run != name:
        print(f"WARNING: the page started '{run}', not '{name}'. Recording it anyway.")
    if row.get("policy") != "no_action":
        print(f"WARNING: policy is {row.get('policy')}, not no_action: this run cannot be used for training.")
    if row["profile"] != profile:
        print(f"WARNING: profile label is {row['profile']}, not {profile}.")
    if abs(float(row["deadline_s"]) - deadline) > 5:
        print(f"WARNING: deadline is {float(row['deadline_s']):.0f}s, not {deadline}s.")
    print(f"Run started: {run}. Network changes run automatically; please wait.", flush=True)

    current, restored = None, False
    while run not in summary_rows():
        now = time.time()
        if not restored and now >= deadline_at:
            set_network(FAST)
            restored = True
            print(f"Deadline reached at {now - t0:.0f}s: full speed restored so the upload can finish.",
                  flush=True)
        elif not restored:
            s = schedule(now - t0)
            if s != current:
                set_network(s)
                if current is not None:
                    print(f"  {now - t0:5.0f}s  network: {s}", flush=True)
                current = s
        time.sleep(POLL_S)
    outcome = summary_rows()[run]["priority_on_time"]
    needed = priority_time(run)
    needed_text = f"{needed:.0f}s" if needed is not None else "after the deadline"
    print(f"Recorded {run}: priority on time = {outcome} (priority part done {needed_text}).", flush=True)
    return run


def main():
    done = summary_rows()
    if "--list" in sys.argv:
        for name, profile, network, spec in PLAN:
            mark = "done" if name in done else "todo"
            print(f"  [{mark}] {name:20s} {profile:12s} deadline {deadline_for(spec, done) or '(after calibration)'}")
        return
    todo = [p for p in PLAN if p[0] not in done]
    if "--only" in sys.argv:
        i = sys.argv.index("--only")
        wanted = sys.argv[i + 1] if i + 1 < len(sys.argv) else ""
        if wanted not in {p[0] for p in PLAN}:
            sys.exit(f"'{wanted}' is not in the plan. See --list.")
        if wanted in done:
            sys.exit(f"{wanted} is already recorded.")
        todo = [p for p in todo if p[0] == wanted]
    print(f"{len(PLAN) - len(todo)} of {len(PLAN)} runs recorded. {len(todo)} to go. Ctrl+C stops; run again to continue.")
    for name, profile, network, spec in todo:
        done = summary_rows()
        if (RUNS_DIR / f"{name}.csv").exists():
            print(f"\n{name} has samples but no summary row (aborted). Delete data/runs/{name}.csv "
                  f"to record it again, then restart this script.")
            return
        deadline = deadline_for(spec, done)
        if deadline is None:
            print(f"\nSkipping {name}: its calibration run is not recorded yet.")
            continue
        record(name, profile, network, deadline)
    fresh_network(FAST)
    left = [p[0] for p in PLAN if p[0] not in summary_rows()]
    if left:
        print(f"\nDone for now. Next in the plan: {left[0]}  ({len(left)} left)")
    else:
        print("\nAll planned runs are recorded. Next: python model/train.py")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nStopped. Run the script again to continue with the next run.")
