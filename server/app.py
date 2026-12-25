import csv
import hashlib
import json
import logging
import sys
from pathlib import Path
from typing import List, Optional

import aiosqlite
import lightgbm as lgb
import numpy as np
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("continu4")

DB_PATH = "checkpoints.db"
ROOT_DIR = Path(__file__).resolve().parent.parent
RUNS_DIR = ROOT_DIR / "data" / "runs"
SUMMARY_PATH = RUNS_DIR / "summary.csv"
ACTIONS_PATH = RUNS_DIR / "actions.csv"
MODEL_PATH = ROOT_DIR / "model" / "model.txt"
sys.path.insert(0, str(ROOT_DIR / "model"))
from features import HISTORY, latest_features  # noqa: E402  shared with model/train.py
METRIC_COLUMNS = [
    "run", "profile", "policy", "t", "latency_ms", "jitter_ms", "loss_pct", "speed_bps",
    "remaining_bytes", "confirmed_bytes", "deadline_s", "path", "p_miss", "state",
    "priority_remaining_bytes", "model_p_miss", "model_state", "priority_ahead_bytes",
]

SUMMARY_COLUMNS = ["run", "profile", "priority_on_time", "priority_bytes_on_time", "policy",
                   "model_version"]
ACTION_COLUMNS = ["run", "t", "type", "detail"]
# File stems in RUNS_DIR that are not runs, so no run may take these names.
RESERVED_NAMES = {"summary", "actions"}

MODEL = lgb.Booster(model_file=str(MODEL_PATH)) if MODEL_PATH.exists() else None
# First 12 hex characters of model.txt's SHA-256, fixed at server start.
MODEL_VERSION = (hashlib.sha256(MODEL_PATH.read_bytes()).hexdigest()[:12]
                 if MODEL is not None else "")

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173"],
    allow_methods=["*"],
    allow_headers=["*"],
)

CURRENT_RUN = {"name": None, "profile": None, "policy": None}
# Recent samples of the current run: the model's features look back over them.
RUN_HISTORY: List[dict] = []


class Metrics(BaseModel):
    t: int = Field(..., description="ms since epoch")
    latency_ms: float
    jitter_ms: float
    loss_pct: float
    speed_bps: float
    remaining_bytes: float
    confirmed_bytes: float
    deadline_s: float
    path: str
    # Optional, so a page loaded before this field existed still works.
    priority_remaining_bytes: Optional[float] = None
    # Bytes that still go out before the priority part is complete, in the current order.
    priority_ahead_bytes: Optional[float] = None


class Risk(BaseModel):
    p_miss: float
    state: str
    reason: str


class Action(BaseModel):
    type: str
    detail: str
    t: int
    # The run the action belongs to. A queued action can arrive after its run stopped,
    # so the client names the run instead of relying on the current one.
    run: Optional[str] = None


class Checkpoint(BaseModel):
    seq: int
    offset: int
    sha256: str
    prev_hash: str
    hash: str


class CheckpointIn(BaseModel):
    offset: int
    sha256: str


class RunStart(BaseModel):
    name: str
    profile: str
    policy: str = "unknown"


class RunStop(BaseModel):
    priority_on_time: bool
    priority_bytes_on_time: int = 0


def compute_risk(m: Metrics) -> Risk:
    """Baseline formula: time needed to finish, compared with time left."""
    if m.remaining_bytes <= 0:
        return Risk(p_miss=0.0, state="on_track", reason="Upload complete: no bytes remaining")

    if m.speed_bps <= 0:
        finish_s = float("inf")
    else:
        finish_s = m.remaining_bytes / m.speed_bps

    if m.deadline_s <= 0:
        p_miss = 1.0
    else:
        p_miss = min(1.0, finish_s / m.deadline_s)

    if p_miss >= 1.0:
        state = "lost"
    elif p_miss >= 0.5:
        state = "at_risk"
    else:
        state = "on_track"

    finish_text = "infinite" if finish_s == float("inf") else f"{finish_s:.1f}s"
    reason = f"Estimated finish in {finish_text} vs deadline {m.deadline_s:.1f}s"
    return Risk(p_miss=p_miss, state=state, reason=reason)


def compute_hash(seq: int, offset: int, sha256: str, prev_hash: str) -> str:
    """SHA-256 of the canonical JSON of the checkpoint fields."""
    body = {"seq": seq, "offset": offset, "sha256": sha256, "prev_hash": prev_hash}
    canonical = json.dumps(body, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def append_csv(path: Path, columns: List[str], row: dict) -> None:
    """Append one row to a CSV file, writing the header the first time.
    An existing file keeps its own columns, plus any new ones in `columns` added at the
    end (older rows get them empty), so rows are never misaligned."""
    RUNS_DIR.mkdir(parents=True, exist_ok=True)
    is_new = not path.exists()
    if not is_new:
        with path.open(newline="") as f:
            reader = csv.DictReader(f)
            old_columns = reader.fieldnames or []
            missing = [c for c in columns if c not in old_columns]
            old_rows = list(reader) if missing else None
        columns = old_columns + missing
        if missing:
            with path.open("w", newline="") as f:
                writer = csv.DictWriter(f, fieldnames=columns)
                writer.writeheader()
                writer.writerows(old_rows)
    with path.open("a", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=columns, extrasaction="ignore")
        if is_new:
            writer.writeheader()
        writer.writerow(row)


@app.on_event("startup")
async def init_db():
    async with aiosqlite.connect(DB_PATH) as db:
        await db.execute(
            """CREATE TABLE IF NOT EXISTS checkpoint (
                seq INTEGER PRIMARY KEY,
                offset INTEGER NOT NULL,
                sha256 TEXT NOT NULL,
                prev_hash TEXT NOT NULL,
                hash TEXT NOT NULL
            )"""
        )
        await db.commit()


def model_risk(m: Metrics) -> Optional[Risk]:
    """Risk from the trained model: p_miss >= 0.5 is reported as 'lost'. None without a model.
    Features use the run's recent samples, ending with m."""
    if MODEL is None:
        return None
    sample = m.model_dump()
    if RUN_HISTORY and RUN_HISTORY[-1]["t"] == m.t:
        history = RUN_HISTORY
    else:
        history = RUN_HISTORY + [sample]
    row = latest_features(history)
    x = np.array([[float(row[f]) for f in MODEL.feature_name()]], dtype=float)
    p = float(MODEL.predict(x)[0])
    state = "lost" if p >= 0.5 else "on_track"
    return Risk(p_miss=p, state=state, reason=f"model: priority miss probability {p:.2f}")


@app.post("/metrics", response_model=Risk)
async def post_metrics(m: Metrics):
    risk = compute_risk(m)
    if CURRENT_RUN["name"]:
        RUN_HISTORY.append(m.model_dump())
        del RUN_HISTORY[:-HISTORY]
        # Recorded for every policy, so the model can be compared on all runs.
        model = model_risk(m)
        append_csv(
            RUNS_DIR / f"{CURRENT_RUN['name']}.csv",
            METRIC_COLUMNS,
            {
                "run": CURRENT_RUN["name"],
                "profile": CURRENT_RUN["profile"],
                "policy": CURRENT_RUN["policy"],
                "t": m.t,
                "latency_ms": m.latency_ms,
                "jitter_ms": m.jitter_ms,
                "loss_pct": m.loss_pct,
                "speed_bps": m.speed_bps,
                "remaining_bytes": m.remaining_bytes,
                "confirmed_bytes": m.confirmed_bytes,
                "deadline_s": m.deadline_s,
                "path": m.path,
                "p_miss": risk.p_miss,
                "state": risk.state,
                "priority_remaining_bytes": m.priority_remaining_bytes,
                "model_p_miss": model.p_miss if model else None,
                "model_state": model.state if model else None,
                "priority_ahead_bytes": m.priority_ahead_bytes,
            },
        )
    return risk


@app.post("/predict")
async def predict(m: Metrics):
    """Risk from the trained model: p_miss >= 0.5 is reported as 'lost'."""
    risk = model_risk(m)
    if risk is None:
        return {"error": "model not found: run model/train.py first"}
    return risk


def run_name_used(name: str) -> bool:
    """True if a run with this name already has samples or a summary row, or is reserved."""
    if name in RESERVED_NAMES:
        return True
    if (RUNS_DIR / f"{name}.csv").exists():
        return True
    if not SUMMARY_PATH.exists():
        return False
    with SUMMARY_PATH.open(newline="") as f:
        return any(row["run"] == name for row in csv.DictReader(f))


@app.post("/run/start")
async def run_start(r: RunStart):
    if run_name_used(r.name):
        return JSONResponse(
            status_code=409,
            content={"error": f"Run name '{r.name}' is already used. Choose a new name."},
        )
    CURRENT_RUN["name"] = r.name
    CURRENT_RUN["profile"] = r.profile
    CURRENT_RUN["policy"] = r.policy
    RUN_HISTORY.clear()
    return {"ok": True, "file": f"{r.name}.csv"}


@app.post("/run/stop")
async def run_stop(s: RunStop):
    if not CURRENT_RUN["name"]:
        return {"ok": True, "note": "no run active, nothing written"}
    name, profile = CURRENT_RUN["name"], CURRENT_RUN["profile"]
    append_csv(
        SUMMARY_PATH,
        SUMMARY_COLUMNS,
        {
            "run": name,
            "profile": profile,
            "priority_on_time": int(s.priority_on_time),
            "priority_bytes_on_time": s.priority_bytes_on_time,
            "policy": CURRENT_RUN["policy"],
            "model_version": MODEL_VERSION,
        },
    )
    CURRENT_RUN["name"] = None
    CURRENT_RUN["profile"] = None
    CURRENT_RUN["policy"] = None
    RUN_HISTORY.clear()
    return {"ok": True}


@app.post("/actions")
async def log_action(action: Action):
    run = action.run or CURRENT_RUN["name"] or ""
    logger.info("action run=%s type=%s t=%s detail=%s", run, action.type, action.t, action.detail)
    append_csv(
        ACTIONS_PATH,
        ACTION_COLUMNS,
        {"run": run, "t": action.t, "type": action.type, "detail": action.detail},
    )
    return {"ok": True}


@app.get("/checkpoints", response_model=List[Checkpoint])
async def get_checkpoints():
    async with aiosqlite.connect(DB_PATH) as db:
        db.row_factory = aiosqlite.Row
        cur = await db.execute(
            "SELECT seq, offset, sha256, prev_hash, hash FROM checkpoint ORDER BY seq ASC"
        )
        rows = await cur.fetchall()
    return [
        Checkpoint(
            seq=r["seq"], offset=r["offset"], sha256=r["sha256"],
            prev_hash=r["prev_hash"], hash=r["hash"],
        )
        for r in rows
    ]


@app.post("/checkpoints")
async def add_checkpoint(cp: CheckpointIn):
    async with aiosqlite.connect(DB_PATH) as db:
        cur = await db.execute("SELECT MAX(seq) FROM checkpoint")
        row = await cur.fetchone()
        next_seq = (row[0] if row[0] is not None else -1) + 1

        cur = await db.execute("SELECT hash FROM checkpoint ORDER BY seq DESC LIMIT 1")
        last = await cur.fetchone()
        prev_hash = last[0] if last else "0" * 64

        h = compute_hash(next_seq, cp.offset, cp.sha256, prev_hash)

        await db.execute(
            "INSERT INTO checkpoint (seq, offset, sha256, prev_hash, hash) VALUES (?, ?, ?, ?, ?)",
            (next_seq, cp.offset, cp.sha256, prev_hash, h),
        )
        await db.commit()
    return {"seq": next_seq, "hash": h}


@app.get("/health")
async def health():
    return {"status": "ok"}
