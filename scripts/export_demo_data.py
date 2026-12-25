"""Export recorded runs for the GitHub Pages demo (client/public/demo-runs.json).

Usage:
    python scripts/export_demo_data.py

The demo replays these runs second by second. Nothing is simulated: every value comes
from data/runs/<run>.csv, summary.csv and actions.csv. All runs were recorded on an
emulated network (Toxiproxy).
"""
import json
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
RUNS = ROOT / "data" / "runs"
OUT = ROOT / "client" / "public" / "demo-runs.json"

# (run, title shown in the demo, one-line description)
SCENARIOS = [
    ("lossy_no_action_1", "Lossy network · no policy",
     "Uploads in file order and never steps in."),
    ("lossy_rules_2", "Lossy network · formula",
     "A formula watches the network and sends the important part first when the deadline is in danger."),
    ("lossy_rules_model_3", "Lossy network · ML model",
     "The ML model, which never saw this network in training, decides instead of the formula."),
    ("drop20_no_action_5", "Sudden drop · no policy",
     "The speed drops about 20 s after the start. File order, no help."),
    ("drop20_rules_model_15", "Sudden drop · ML model",
     "The same drop, with the ML model deciding."),
]

COLUMNS = ["t", "latency_ms", "jitter_ms", "loss_pct", "speed_bps", "remaining_bytes",
           "confirmed_bytes", "priority_remaining_bytes", "p_miss", "state",
           "model_p_miss", "model_state", "path"]


def export(run, title, description, summary, actions):
    df = pd.read_csv(RUNS / f"{run}.csv")
    first = df.iloc[0]
    total = int(first.remaining_bytes + first.confirmed_bytes)
    priority = int(df.priority_remaining_bytes.max())
    # Bytes ahead of the priority part at the first sample = priority + head still to send.
    head = int(first.priority_ahead_bytes - first.priority_remaining_bytes + first.confirmed_bytes)
    tail = total - head - priority
    assert head > 0 and tail > 0, (run, head, priority, tail)

    row = summary[summary.run == run]
    assert len(row) == 1, f"{run}: expected one summary row"
    row = row.iloc[0]

    t0 = int(first.t)
    acts = actions[actions.run == run]
    return {
        "run": run,
        "title": title,
        "description": description,
        "profile": str(df.profile.iloc[0]),
        "policy": str(df.policy.iloc[0]),
        "deadline_s": round(float(first.deadline_s), 1),
        "sizes": {"head": head, "priority": priority, "tail": tail},
        "result": {
            "priority_on_time": bool(row.priority_on_time),
            "priority_bytes_on_time": int(row.priority_bytes_on_time),
            "model_version": str(row.model_version),
        },
        "samples": [
            {**{c: (r[c] if c in ("state", "model_state", "path") else round(float(r[c]), 3))
                for c in COLUMNS}, "t": int(r["t"]) - t0}
            for _, r in df.iterrows()
        ],
        "actions": [
            {"t": int(a.t) - t0, "type": str(a.type), "detail": str(a.detail)}
            for _, a in acts.iterrows()
        ],
    }


def main():
    summary = pd.read_csv(RUNS / "summary.csv")
    actions = pd.read_csv(RUNS / "actions.csv")
    runs = [export(r, title, desc, summary, actions) for r, title, desc in SCENARIOS]
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({"note": "Recorded runs, emulated network (Toxiproxy).", "runs": runs},
                              separators=(",", ":")))
    for r in runs:
        print(f"{r['run']:24} {len(r['samples']):4} samples  {len(r['actions'])} actions  "
              f"on time: {r['result']['priority_on_time']}")
    print(f"Wrote {OUT} ({OUT.stat().st_size // 1024} KiB)")


if __name__ == "__main__":
    main()
