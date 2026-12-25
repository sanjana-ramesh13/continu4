"""Model features, shared by model/train.py and server/app.py so both compute the same values.

The features describe the risk itself, not the kind of network: how long the bytes still
ahead of the priority part need at the current speed compared with the time left, whether
the speed is falling, and how unreliable the link is. Raw values such as latency in ms or
bytes are left out, because they identify the network profile rather than the risk.

Each feature at a sample uses only that sample and the samples before it in the same run.
"""
import numpy as np
import pandas as pd

FEATURES = ["need_ratio", "need_ratio_10s", "speed_trend", "latency_trend", "jitter_rel", "loss_pct"]
HISTORY = 30   # samples (seconds) of history the features look back over
CLIP = 5.0     # log ratios are clipped to +-CLIP, so a stalled link gives a large finite value

# Used only for recordings without priority_ahead_bytes. Those were all passive runs
# (file order) with the priority range at 40-60% of the file.
PRIORITY_START = 0.40
PRIORITY_END = 0.60


def priority_ahead(df):
    """Bytes that still go out before the priority part is complete."""
    total = df["remaining_bytes"] + df["confirmed_bytes"]
    from_file_order = (PRIORITY_END * total - df["confirmed_bytes"]).clip(lower=0)
    if "priority_ahead_bytes" in df:
        return pd.to_numeric(df["priority_ahead_bytes"], errors="coerce").fillna(from_file_order)
    return from_file_order


def _log_ratio(a, b):
    return np.clip(np.log(np.maximum(a, 1e-9) / np.maximum(b, 1e-9)), -CLIP, CLIP)


def add_features(df):
    """Return a copy of one run's samples, sorted by time, with the FEATURES columns added."""
    df = df.sort_values("t").copy()
    speed = df["speed_bps"].clip(lower=0).astype(float)
    latency = df["latency_ms"].clip(lower=1).astype(float)
    time_left = df["deadline_s"].clip(lower=1).astype(float)
    ahead = priority_ahead(df).astype(float)

    speed_10s = speed.rolling(10, min_periods=1).mean()
    speed_hist = speed.rolling(HISTORY, min_periods=1).mean()
    latency_hist = latency.rolling(HISTORY, min_periods=1).median()

    # Time needed for the bytes ahead, divided by the time left. Above 0 (log) means late.
    df["need_ratio"] = _log_ratio(ahead / np.maximum(speed, 1.0), time_left)
    df["need_ratio_10s"] = _log_ratio(ahead / np.maximum(speed_10s, 1.0), time_left)
    df["speed_trend"] = _log_ratio(speed + 1.0, speed_hist + 1.0)
    df["latency_trend"] = _log_ratio(latency, latency_hist)
    df["jitter_rel"] = (df["jitter_ms"].clip(lower=0) / latency).clip(upper=10.0)
    df["loss_pct"] = df["loss_pct"].clip(0, 100).astype(float)
    return df


def latest_features(history):
    """Feature row for the newest sample, from a list of sample dicts of one run."""
    df = pd.DataFrame(history[-HISTORY:])
    return add_features(df).iloc[-1]
