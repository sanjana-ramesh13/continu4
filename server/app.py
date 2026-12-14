import hashlib
import json
import logging
from typing import List

import aiosqlite
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("continu4")

DB_PATH = "checkpoints.db"

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173"],
    allow_methods=["*"],
    allow_headers=["*"],
)


# --- Data models (mirror CONTRACT.md) ---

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


# --- Helpers ---

def compute_risk(m: Metrics) -> Risk:
    """Baseline formula: time needed to finish, compared with time left."""
    # Nothing left to send: the task is complete, not at risk.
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


# --- Startup: create the checkpoint table if it doesn't exist ---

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


# --- Endpoints ---

@app.post("/metrics", response_model=Risk)
async def post_metrics(m: Metrics):
    return compute_risk(m)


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
        # Next sequence number
        cur = await db.execute("SELECT MAX(seq) FROM checkpoint")
        row = await cur.fetchone()
        next_seq = (row[0] if row[0] is not None else -1) + 1

        # Hash of the previous checkpoint (64 zeros for the first one)
        cur = await db.execute("SELECT hash FROM checkpoint ORDER BY seq DESC LIMIT 1")
        last = await cur.fetchone()
        prev_hash = last[0] if last else "0" * 64

        # This checkpoint's hash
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
