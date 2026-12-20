import csv
import hashlib
import json
import logging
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
MODEL_PATH = ROOT_DIR / "model" / "model.txt"
MODEL_FEATURES = ["latency_ms", "jitter_ms", "loss_pct", "speed_bps",
                  "remaining_bytes", "confirmed_bytes", "deadline_s"]
METRIC_COLUMNS = [
    "run", "profile", "policy", "t", "latency_ms", "jitter_ms", "loss_pct", "speed_bps",
    "remaining_bytes", "confirmed_bytes", "deadline_s", "path", "p_miss", "state",
    "priority_remaining_bytes",
]

SUMMARY_COLUMNS = ["run", "profile", "priority_on_time", "priority_bytes_on_time", "policy"]

MODEL = lgb.Booster(model_file=str(MODEL_PATH)) if MODEL_PATH.exists() else None

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173"],
    allow_methods=["*"],
    allow_headers=["*"],
)

CURRENT_RUN = {"name": None, "profile": None, "policy": None}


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


class Risk(BaseModel):
    p_miss: float
    state: str
    reason: str


class Action(BaseModel):
    type: str
    detail: str
    t: int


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
    An existing file keeps its own columns, so older files are never misaligned."""
    RUNS_DIR.mkdir(parents=True, exist_ok=True)
    is_new = not path.exists()
    if not is_new:
        with path.open(newline="") as f:
            columns = next(csv.reader(f), columns)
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


@app.post("/metrics", response_model=Risk)
async def post_metrics(m: Metrics):
    risk = compute_risk(m)
    if CURRENT_RUN["name"]:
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
            },
        )
    return risk


@app.post("/predict")
async def predict(m: Metrics):
    """Risk from the trained model: p_miss >= 0.5 is reported as 'lost'."""
    if MODEL is None:
        return {"error": "model not found: run model/train.py first"}
    x = np.array([[getattr(m, f) for f in MODEL_FEATURES]], dtype=float)
    p = float(MODEL.predict(x)[0])
    state = "lost" if p >= 0.5 else "on_track"
    return {"p_miss": p, "state": state, "reason": f"model: priority miss probability {p:.2f}"}


def run_name_used(name: str) -> bool:
    """True if a run with this name already has samples or a summary row."""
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
        },
    )
    CURRENT_RUN["name"] = None
    CURRENT_RUN["profile"] = None
    CURRENT_RUN["policy"] = None
    return {"ok": True}


@app.post("/actions")
async def log_action(action: Action):
    logger.info("action type=%s t=%s detail=%s", action.type, action.t, action.detail)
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
