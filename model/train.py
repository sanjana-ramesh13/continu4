"""Train a LightGBM model to predict near-term priority risk.

Label per second: 1 if the PRIORITY part will miss its deadline. The priority part is the
middle of the file (PRIORITY_START to PRIORITY_END, as percentages of its size). At each
second, the label compares the priority speed needed to finish before the deadline with the
priority speed achieved over the next WINDOW_S seconds. The first WARMUP_S seconds of each
run are excluded, because the speed estimate is not yet settled. Features use only the
current second. Leave-one-profile-out evaluation.
"""
from pathlib import Path
import numpy as np
import pandas as pd
import lightgbm as lgb
from sklearn.metrics import accuracy_score, log_loss

ROOT = Path(__file__).resolve().parent.parent / "data" / "runs"
PROFILES = ["steady", "degrading", "sudden_drop", "noisy"]
EXCLUDE = {"test_steady_1", "run_1", "steady_1", "steady_3", "steady_4", "steady_5", "steady_6"}
FEATURES = ["latency_ms", "jitter_ms", "loss_pct", "speed_bps",
            "remaining_bytes", "confirmed_bytes", "deadline_s"]
PRIORITY_START = 0.40
PRIORITY_END = 0.60
WINDOW_S = 10.0
WARMUP_S = 30.0


def load_runs():
    summary = pd.read_csv(ROOT / "summary.csv")
    names = [r for r in summary["run"] if r not in EXCLUDE]
    frames = []
    for name in names:
        f = ROOT / f"{name}.csv"
        if f.exists():
            frames.append(pd.read_csv(f))
    return pd.concat(frames, ignore_index=True)


def label_run(df):
    """Label each second by whether the priority part will miss its deadline.
    Rows in the first WARMUP_S seconds are dropped."""
    df = df.sort_values("t").reset_index(drop=True)
    t = df["t"].values.astype(float)
    conf = df["confirmed_bytes"].values.astype(float)
    rem = df["remaining_bytes"].values.astype(float)
    deadline_abs = t + df["deadline_s"].values.astype(float) * 1000.0

    total = rem + conf
    p_start = PRIORITY_START * total
    p_len = (PRIORITY_END - PRIORITY_START) * total
    prog = np.clip(conf - p_start, 0, p_len)
    prio_rem = p_len - prog

    label = np.full(len(df), -1, dtype=int)  # -1 = not labelled
    run_start = t[0]
    for i in range(len(df)):
        if (t[i] - run_start) / 1000.0 < WARMUP_S:
            continue
        if prio_rem[i] <= 0:
            label[i] = 0
            continue
        time_left = (deadline_abs[i] - t[i]) / 1000.0
        if time_left <= 0:
            label[i] = 1
            continue
        j = np.searchsorted(t, t[i] + WINDOW_S * 1000.0, side="right") - 1
        span = (t[j] - t[i]) / 1000.0
        if span < 1.0 or j == i:
            continue
        achieved = (prog[j] - prog[i]) / span
        needed = prio_rem[i] / time_left
        label[i] = int(achieved < needed)

    df["miss"] = label
    return df[df["miss"] >= 0].reset_index(drop=True)


def build_dataset():
    runs = load_runs()
    labelled = [label_run(g) for _, g in runs.groupby("run")]
    return pd.concat(labelled, ignore_index=True)


def make_model():
    return lgb.LGBMClassifier(n_estimators=200, learning_rate=0.05, num_leaves=15,
                              min_child_samples=20, verbose=-1)


def main():
    data = build_dataset()
    print(f"Rows: {len(data)}, runs: {data['run'].nunique()}")
    print(f"Label balance (1 = priority will miss): {data['miss'].value_counts().to_dict()}")
    for profile in PROFILES:
        sub = data[data["profile"] == profile]
        print(f"  {profile:12s} rows={len(sub):5d} positives={int(sub['miss'].sum()):5d}")

    for held_out in PROFILES:
        test = data[data["profile"] == held_out]
        train = data[data["profile"] != held_out]
        if test.empty or train.empty:
            print(f"Skipping {held_out}: no data")
            continue
        model = make_model()
        model.fit(train[FEATURES], train["miss"])
        prob = model.predict_proba(test[FEATURES])[:, 1]
        pred = (prob >= 0.5).astype(int)
        base = (test["state"] == "lost").astype(int).values

        print(f"\nHeld out: {held_out}  (test rows {len(test)}, positives {int(test['miss'].sum())})")
        print(f"  model accuracy:    {accuracy_score(test['miss'], pred):.3f}")
        print(f"  baseline accuracy: {accuracy_score(test['miss'], base):.3f}")
        if test["miss"].nunique() > 1:
            print(f"  model log loss:    {log_loss(test['miss'], prob, labels=[0, 1]):.3f}")
        else:
            print("  model log loss:    n/a (test profile has only one class)")

    final = make_model()
    final.fit(data[FEATURES], data["miss"])
    out = Path(__file__).resolve().parent / "model.txt"
    final.booster_.save_model(str(out))
    print(f"\nFinal model saved to {out}")


if __name__ == "__main__":
    main()
