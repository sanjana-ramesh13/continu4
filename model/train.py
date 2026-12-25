"""Train a LightGBM model to predict whether a run will miss its priority deadline.

Features come from model/features.py (shared with the server): they describe the risk
(time needed for the bytes ahead vs time left, speed and latency trends, loss), not the
kind of network, so the model can be used on a network it was not trained on.

Usage:
    python model/train.py            evaluate only; model.txt is not changed
    python model/train.py --save     evaluate, then train on all usable runs and save

Label: the real outcome of the run. Every sample taken before the priority part is
complete gets 1 if that part missed its deadline and 0 if it arrived on time.

Which runs are used:
- Only passive runs (file order, no intervention). The model must learn what happens if
  nothing is done; in a 'rules' run the outcome already includes the rescue.
- Runs named drop20_* and lossy_* are the policy comparison. They are never used for
  training (train_lossy_* is training data).
- Broken recordings are skipped by the checks in problem_with(), and the reason is printed.

Evaluation never tests on a run the model was trained on. "Leave one profile out" tests
each network profile with a model trained on the others only: that is the test for a new
network. All runs use an emulated network.
"""
import argparse
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd

from features import FEATURES, PRIORITY_END, PRIORITY_START, add_features

ROOT = Path(__file__).resolve().parent.parent / "data" / "runs"
MODEL_PATH = Path(__file__).resolve().parent / "model.txt"
HELD_BACK_PREFIXES = ("drop20_", "lossy_")
WARMUP_ROWS = 5            # same as WARMUP_TICKS in client/src/risk.js
LOST_CONFIRM = 3           # same as LOST_CONFIRM in client/src/risk.js
MIN_ACTIVE_ROWS = 20       # shorter recordings are aborted or local test uploads
MAX_GAP_S = 10.0           # a longer pause means recording stopped for a while
MAX_STEP_BACK = 1_000_000  # a larger fall in confirmed bytes means a second upload


def priority_remaining(df):
    """Priority bytes still to send: recorded if available, else worked out from file order."""
    total = df["remaining_bytes"] + df["confirmed_bytes"]
    length = (PRIORITY_END - PRIORITY_START) * total
    sent = (df["confirmed_bytes"] - PRIORITY_START * total).clip(lower=0)
    from_file_order = (length - sent).clip(lower=0)
    if "priority_remaining_bytes" in df:
        return df["priority_remaining_bytes"].fillna(from_file_order)
    return from_file_order


def active_rows(df):
    """Samples taken during the upload and before the deadline, as in risk.js."""
    keep = (df["deadline_s"] > 0) & (df["remaining_bytes"] > 0) & (df["confirmed_bytes"] > 0)
    return df[keep]


def problem_with(df, outcomes):
    """Return why a run cannot be used for training, or None if it is usable.
    outcomes: the priority_on_time values recorded for this run name."""
    if len(outcomes) != 1:
        return f"{len(outcomes)} summary rows, expected 1"
    if "policy" in df and set(df["policy"].dropna()) - {"no_action", "unknown"}:
        return "policy may have intervened"
    active = active_rows(df)
    if len(active) < MIN_ACTIVE_ROWS:
        return f"only {len(active)} active samples"
    if active["confirmed_bytes"].diff().min() < -MAX_STEP_BACK:
        return "more than one upload in the file"
    gap = active["t"].diff().max() / 1000
    if gap > MAX_GAP_S:
        return f"recording stopped for {gap:.0f}s"
    arrived = (priority_remaining(df[df["deadline_s"] > 0]) <= 0).any()
    if arrived and outcomes[0] == 0:
        return "summary says missed, but the samples show it arrived"
    return None


def label_run(df, on_time):
    """Samples that count for one run, each labelled with the run's outcome."""
    rows = active_rows(add_features(df)).iloc[WARMUP_ROWS:]
    rows = rows[priority_remaining(rows) > 0].copy()
    rows["miss"] = 0 if on_time else 1
    # Each run counts equally in training, however long it lasted.
    rows["weight"] = 1.0 / max(1, len(rows))
    return rows


def build_dataset(root=ROOT):
    """Return (labelled samples, {skipped run: reason})."""
    summary = pd.read_csv(root / "summary.csv")
    names = sorted({f.stem for f in root.glob("*.csv")} - {"summary", "actions"} | set(summary["run"]))
    frames, skipped = [], {}
    for name in names:
        if name.startswith(HELD_BACK_PREFIXES):
            skipped[name] = "held back for the policy comparison"
            continue
        path = root / f"{name}.csv"
        if not path.exists():
            skipped[name] = "no samples file"
            continue
        df = pd.read_csv(path)
        outcomes = summary.loc[summary["run"] == name, "priority_on_time"].tolist()
        reason = problem_with(df, outcomes)
        if reason:
            skipped[name] = reason
            continue
        rows = label_run(df, on_time=outcomes[0] == 1)
        if rows.empty:
            skipped[name] = "no samples before the priority part finished"
            continue
        frames.append(rows)
    if not frames:
        raise SystemExit("No usable runs found.")
    return pd.concat(frames, ignore_index=True), skipped


def fit(train):
    model = lgb.LGBMClassifier(n_estimators=200, learning_rate=0.05, num_leaves=15,
                               min_child_samples=20, random_state=0, verbose=-1)
    weight = train["weight"] / train["weight"].mean()
    return model.fit(train[FEATURES], train["miss"], sample_weight=weight)


def held_out_predictions(data, column):
    """Miss probability for each sample, from a model that never saw its group.
    NaN where the remaining runs all have the same outcome, so nothing can be learned."""
    prob = pd.Series(np.nan, index=data.index)
    for value in data[column].unique():
        test = data[column] == value
        train = data[~test]
        if train["miss"].nunique() < 2:
            continue
        prob[test] = fit(train).predict_proba(data.loc[test, FEATURES])[:, 1]
    return prob


def first_alarm(lost, deadline_s):
    """Seconds before the deadline when 'lost' is first confirmed (LOST_CONFIRM samples in
    a row, as on the page), or None if it never is."""
    streak = 0
    for is_lost, left in zip(lost, deadline_s):
        streak = streak + 1 if is_lost else 0
        if streak >= LOST_CONFIRM:
            return left
    return None


def run_level(data, prob):
    """Per run: does the model / the formula confirm 'lost', and how long before the deadline."""
    rows = []
    for run, g in data.groupby("run", sort=False):
        p = prob[g.index]
        if p.isna().any():
            continue
        rows.append({
            "run": run, "profile": g["profile"].iloc[0], "miss": g["miss"].iloc[0],
            "model": first_alarm(p >= 0.5, g["deadline_s"]),
            "formula": first_alarm(g["state"] == "lost", g["deadline_s"]),
        })
    return pd.DataFrame(rows)


def print_run_level(runs, title):
    """Detection of missed runs and false alarms on on-time runs, per profile."""
    print(f"\n{title} (per run: missed runs detected, on-time runs with a false alarm)")
    print(f"  {'profile':12s} {'missed':>6s} {'detected model/formula':>23s} "
          f"{'lead s model/formula':>21s} {'on time':>7s} {'false alarm model/formula':>26s}")
    for profile, g in list(runs.groupby("profile")) + [("all", runs)]:
        missed, ok = g[g["miss"] == 1], g[g["miss"] == 0]
        det = [missed[c].notna().sum() for c in ("model", "formula")]
        lead = [missed[c].mean() for c in ("model", "formula")]
        fa = [ok[c].notna().sum() for c in ("model", "formula")]
        lead_text = "/".join("-" if np.isnan(x) else f"{x:.0f}" for x in lead)
        print(f"  {profile:12s} {len(missed):6d} {f'{det[0]}/{det[1]}':>23s} {lead_text:>21s} "
              f"{len(ok):7d} {f'{fa[0]}/{fa[1]}':>26s}")


def report(data, column):
    """Print sample accuracy per profile, counting every run equally."""
    prob = held_out_predictions(data, column)
    print(f"\nLeave one {column} out (accuracy, every run counts equally)")
    print(f"  {'profile':12s} {'runs':>4s} {'missed':>6s} {'model':>7s} {'formula':>8s} {'majority':>9s}")
    correct = pd.DataFrame({
        "profile": data["profile"], "run": data["run"], "miss": data["miss"],
        "model": ((prob >= 0.5) == (data["miss"] == 1)).where(prob.notna()).astype(float),
        "formula": ((data["state"] == "lost") == (data["miss"] == 1)).astype(float),
    })
    runs = correct.groupby(["profile", "run"])[["miss", "model", "formula"]].mean().reset_index()
    for profile, g in list(runs.groupby("profile")) + [("all", runs)]:
        majority = max(g["miss"].mean(), 1 - g["miss"].mean())
        score = "n/a" if g["model"].isna().any() else f"{g['model'].mean():.3f}"
        print(f"  {profile:12s} {len(g):4d} {int(g['miss'].sum()):6d} {score:>7s} "
              f"{g['formula'].mean():8.3f} {majority:9.3f}")
    print_run_level(run_level(data, prob), f"Leave one {column} out")


def main():
    parser = argparse.ArgumentParser(description="Evaluate, and optionally save, the risk model.")
    parser.add_argument("--save", action="store_true", help="train on all usable runs and replace model.txt")
    args = parser.parse_args()

    data, skipped = build_dataset()
    print("Skipped runs:")
    for name, reason in skipped.items():
        print(f"  {name:22s} {reason}")
    runs = data.groupby("run").agg(profile=("profile", "first"), miss=("miss", "first"))
    print(f"\nUsable runs: {len(runs)} ({int(runs['miss'].sum())} missed), samples: {len(data)}")

    report(data, "run")
    report(data, "profile")

    one_sided = [p for p, g in runs.groupby("profile") if g["miss"].nunique() < 2]
    if one_sided:
        print(f"\nWARNING: every run has the same outcome in: {', '.join(one_sided)}.")
        print("The model can recognise the profile instead of the risk. Record runs with varied")
        print("deadlines and drop times before trusting these scores.")

    if args.save:
        if runs["miss"].nunique() < 2:
            raise SystemExit("Not saved: all usable runs have the same outcome.")
        fit(data).booster_.save_model(str(MODEL_PATH))
        print(f"\nModel saved to {MODEL_PATH}. Restart the server to load it.")
    else:
        print("\nEvaluation only: model.txt was not changed. Use --save to replace it.")


if __name__ == "__main__":
    main()
