import json
import hashlib
import time
from typing import List

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
import aiosqlite

app = FastAPI()

# --- Data models (mirroring CONTRACT) ---
class Metrics(BaseModel):
    t: int = Field(..., description="ms since epoch")
    latency_ms: float
    jitter_ms: float
    loss_pct: float
    speed_bps: float
    remaining_bytes: int
    confirmed_bytes: int
    deadline_s: float
    path: str  # "A" or "B"

class Risk(BaseModel):
    p_miss: float
    state: str
    reason: str

# Simple risk formula (baseline)
def compute_risk(m: Metrics) -> Risk:
    # Very naive: if remaining bytes / speed insufficient to finish before deadline
    est_time_s = max(m.remaining_bytes / max(m.speed_bps, 1), 0)
    risk = min(est_time_s / max(m.deadline_s, 1), 1.0)
    state = "on_track"
    if risk > 0.6:
        state = "at_risk"
    if risk > 0.9:
        state = "lost"
    reason = f"Estimated finish in {est_time_s:.1f}s vs deadline {m.deadline_s:.1f}s"
    return Risk(p_miss=risk, state=state, reason=reason)

# --- SQLite checkpoint helper (hash‑chained) ---
DB_PATH = "checkpoints.db"

async def init_db():
    async with aiosqlite.connect(DB_PATH) as db:
        await db.execute(
            """
            CREATE TABLE IF NOT EXISTS checkpoint (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                offset INTEGER NOT NULL,
                sha256 TEXT NOT NULL,
                prev_hash TEXT NOT NULL,
                hash TEXT NOT NULL
            )
            """
        )
        await db.commit()

@app.on_event("startup")
async def startup():
    await init_db()

def canonical_json(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"))

def compute_hash(seq: int, offset: int, sha256: str, prev_hash: str) -> str:
    payload = {"seq": seq, "offset": offset, "sha256": sha256, "prev_hash": prev_hash}
    return hashlib.sha256(canonical_json(payload).encode()).hexdigest()

@app.post("/metrics", response_model=Risk)
async def receive_metrics(metrics: Metrics):
    # Compute risk and return it
    risk = compute_risk(metrics)
    return risk

# Endpoint to add a checkpoint (called by client after successful upload)
class CheckpointIn(BaseModel):
    offset: int
    sha256: str
    prev_hash: str

@app.post("/checkpoints")
async def add_checkpoint(cp: CheckpointIn):
    async with aiosqlite.connect(DB_PATH) as db:
        # Get next seq
        cur = await db.execute("SELECT MAX(seq) FROM checkpoint")
        row = await cur.fetchone()
        next_seq = (row[0] if row[0] is not None else -1) + 1
        # Compute hash
        h = compute_hash(next_seq, cp.offset, cp.sha256, cp.prev_hash)
        await db.execute(
            "INSERT INTO checkpoint (seq, offset, sha256, prev_hash, hash) VALUES (?,?,?,?,?)",
            (next_seq, cp.offset, cp.sha256, cp.prev_hash, h),
        )
        await db.commit()
    return {"seq": next_seq, "hash": h}

# Simple health endpoint
@app.get("/health")
async def health():
    return {"status": "ok", "timestamp": int(time.time() * 1000)}
