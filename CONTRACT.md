# CONTRACT

Single source of truth for every data shape and endpoint in CONTINU4.
Changing any format requires approval first.
All results are produced under emulated network conditions (Toxiproxy)
and must be labelled that way in any output or report.

## Conventions
- Timestamps are milliseconds since Unix epoch, unless the field name ends in `_s` (seconds).
- All JSON is UTF-8, no BOM.
- Hashes are lowercase hex, 64 characters (SHA-256).
- Canonical JSON for hashing: keys sorted alphabetically, no whitespace.
  Python: `json.dumps(obj, sort_keys=True, separators=(',', ':'))`.
- `loss_pct` is always a percentage from 0 to 100.

## Metrics (sent once per second to POST /metrics)
{ "t": number,
  "latency_ms": number,
  "jitter_ms": number,
  "loss_pct": number,
  "speed_bps": number,
  "remaining_bytes": number,
  "confirmed_bytes": number,
  "priority_remaining_bytes": number,
  "priority_ahead_bytes": number (optional),
  "deadline_s": number,
  "path": "A" | "B" }

`loss_pct` is estimated from failed or retried requests, not measured.
`speed_bps` is in **bytes** per second (not bits), from confirmed upload progress.
`priority_remaining_bytes` is the part of `remaining_bytes` that belongs to the priority range.
It is recorded for training labels; the risk formula does not use it.
`priority_ahead_bytes` is the number of bytes that still go out before the priority part is
complete, in the order the uploader is using now: the rest of the head part plus the rest of
the priority part in file order, or only the rest of the priority part once it was moved first.
The model's features use it. Recordings without it assume file order and a 40-60% range.

Example:
{"t":1732178400000,"latency_ms":87,"jitter_ms":12,"loss_pct":3,"speed_bps":1540000,
 "remaining_bytes":4820000,"confirmed_bytes":1180000,"priority_remaining_bytes":964000,"deadline_s":142.5,"path":"A"}

## Risk (returned by POST /metrics)
{ "p_miss": number (0 to 1),
  "state": "on_track" | "at_risk" | "lost",
  "reason": string }

Example:
{"p_miss":0.72,"state":"at_risk","reason":"Loss rose to 3%; remaining data needs 1.2x time left."}

## Action (sent to POST /actions)
{ "type": "reorder" | "checkpoint" | "split" | "preview" | "switch",
  "detail": string,
  "t": number,
  "run": string (optional) }

`run` names the run the action belongs to. A queued action can reach the server after
its run has stopped, so the client sends the name. Without it the server uses the run
that is active, or an empty string.

Example:
{"type":"switch","detail":"Moved to path B after loss exceeded 5%.","t":1732178402000}

## Checkpoint (stored by the server)
{ "seq": integer,
  "offset": number,
  "sha256": string,
  "prev_hash": string,
  "hash": string }

`hash` = SHA-256 of the canonical JSON of `{seq, offset, sha256, prev_hash}`.

`offset` is the file position where the chunk **starts**, and `sha256` is the hash of that chunk
(256 KiB, or less at the end of a part). So the last checkpoint of a file has an offset one
chunk before the file size. The chain is shared by all runs; it is never reset.

Example:
{"seq":0,"offset":1180000,"sha256":"<64 hex chars>","prev_hash":"0000000000000000000000000000000000000000000000000000000000000000","hash":"<64 hex chars>"}

## Upload metadata (sent with the tus creation request)
{ "filename": string,
  "filetype": string,
  "priority": "priority" | "normal",
  "deadline_epoch_ms": number }

## Network profile (Toxiproxy scenario)
{ "name": "steady" | "degrading" | "sudden_drop" | "noisy" | "lossy",
  "latency_ms": number (>= 0),
  "jitter_ms": number (>= 0),
  "loss_pct": number (0 to 100, approximated via Toxiproxy resets),
  "bandwidth_kbps": number (> 0),
  "duration_s": number (> 0) }

| Name        | Behaviour |
|-------------|-----------|
| steady      | Low, constant latency; no loss; generous bandwidth. |
| degrading   | Latency and loss climb linearly over duration_s. |
| sudden_drop | Stable for about 60% of duration_s, then bandwidth drops sharply. |
| noisy       | High jitter and intermittent loss spikes throughout. |
| lossy       | Moderate latency and bandwidth with frequent stalled connections. Used only to test the model on a network it was not trained on. |

## Endpoints (FastAPI)
tusd handles all upload traffic on its own port. FastAPI never proxies uploads.

| Method | Path         | Request body         | Response body    | Description |
|--------|--------------|----------------------|------------------|-------------|
| POST   | /metrics     | Metrics              | Risk             | Accept a metric sample and return risk. |
| POST   | /actions     | Action               | {"ok": true}     | Log a client-side intervention. |
| GET    | /checkpoints | none                 | Checkpoint[]     | Return the full checkpoint chain. |
| POST   | /checkpoints | {"offset", "sha256"} | Checkpoint       | Append a checkpoint; server sets seq, prev_hash, hash. |
| GET    | /health      | none                 | {"status": "ok"} | Liveness check. |

## Run records (data/runs/)
Written by the server while a run is active (between POST /run/start and POST /run/stop).
The names `summary` and `actions` are reserved and cannot be used as run names.

`<run>.csv`, one row per metrics sample:
run, profile, policy, t, latency_ms, jitter_ms, loss_pct, speed_bps, remaining_bytes,
confirmed_bytes, deadline_s, path, p_miss, state, priority_remaining_bytes,
model_p_miss, model_state, priority_ahead_bytes

- `p_miss` and `state` come from the formula, under every policy.
- `model_p_miss` and `model_state` come from the trained model, under every policy
  (empty if no model is loaded). Under `rules_model` these are the values the client acts on.
  The model's features (model/features.py) use the run's last 30 samples, kept by the server.

`summary.csv`, one row per finished run:
run, profile, priority_on_time, priority_bytes_on_time, policy, model_version

- `model_version` is the first 12 hex characters of the SHA-256 of model/model.txt,
  read at server start (empty if no model is loaded).

`actions.csv`, one row per action received on POST /actions:
run, t, type, detail

Older files keep the columns they were written with. When a column is added,
summary.csv gains it at the end and older rows leave it empty.

## Server rules
- POST /checkpoints: the server sets `seq` (previous seq + 1, starting at 0),
  `prev_hash` (hash of the last entry, or 64 zeros for the first entry), and `hash`.
  The client never sets these fields.
- POST /metrics and POST /actions do not change the checkpoint chain.
- Errors return HTTP 4xx or 5xx with the body {"error": string}.
