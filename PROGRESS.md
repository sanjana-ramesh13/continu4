# PROGRESS

## Phase 0 – Setup

**Status:** passed

**Goal:** Working local environment: project folders and git repo, CONTRACT.md and README.md, tusd and Toxiproxy running in Docker with host networking, the uploads/ folder in use, and the tusd proxy seeded in Toxiproxy.

**Concepts learned:**
- Docker: a container runs a service in isolation, started with `docker run` and inspected with `docker ps`. Host networking lets the container use the host's ports directly.
- Toxiproxy: a proxy sits between client and server, so network faults can be injected. Its API creates proxies and returns JSON, which can be inspected with `curl`.

**How to verify:**
- `sudo docker ps` shows the tusd and toxiproxy containers running.
- `curl -s http://localhost:8474/proxies` lists path_a (1081) and path_b (1082).
- `curl -i -X OPTIONS http://localhost:1081/files/ -H "Tus-Resumable: 1.0.0"` returns 200 with a Tus-Resumable header.

**Problems hit and fixes:**
1. Docker permission denied: ran commands with sudo, added the user to the docker group. Still needs a logout and login.
2. Port flags ignored with host networking: none needed, since host networking uses the host's ports.
3. Uvicorn could not import app: app.py did not exist yet. Created it.
4. Checkpoint returned 422: the body used the wrong key name. Changed it to sha256.
5. tusd exited on start: permission denied on the storage folder. Fixed by recreating the container with the :Z volume flag (SELinux).
6. Connection reset through port 1081: tusd was down. Fixed tusd, then restarted and reseeded Toxiproxy.

**Open items:**
- Docker group: needs a logout and login.
- Speed units: confirm whether speed_bps means bits or bytes.
- Test values: the checkpoint test used the SHA-256 of an empty string, not a real chunk.

## Phase 1 – Browser uploader (in progress)

**Working:**
- Browser upload to http://localhost:1081/files/ through Toxiproxy reaches 100%, and tusd stores the file.
- Integrity: a 5,000,000-byte upload's stored SHA-256 matches the original file.
- Checkpoints: each chunk posts offset and sha256 to /checkpoints, and the chain links correctly (prev_hash matches the previous hash).

**Open items:**
- Checkpoint lag: the last checkpoint records offset 4980736 instead of 5000000. The file's SHA-256 matches, so no data is lost. Cause to confirm: the checkpoint is posted before the final chunk is counted. Fix after the resume test.
- Resume test: not yet run.

## Phase 1: Resume test (passed)

- Outage: network set to Offline for about 10 seconds during a 50,000,000-byte upload.
- Result: progress stopped, the browser retried, and the upload completed after the network returned. Progress continued from the server's confirmed offset, not from 0.
- Integrity: the stored file's SHA-256 matches the original.
- Note: the retries showed CORS errors while offline. This is expected, since the browser can't read a response when there's no connection.
- Environment: results are from an emulated network (Toxiproxy).

Status: Phase 1 passed. Remaining item: checkpoint lag (the last checkpoint offset sits one chunk behind the final size), to fix in a later pass.

## Phase 2: How the network is measured

The browser cannot read real network statistics such as packet loss. Every measurement is estimated from the browser's own requests, and all results come from an emulated network (Toxiproxy).

- **Latency (latency_ms):** the time taken by one small OPTIONS request to the upload proxy (port 1081), in milliseconds. Sent once per second.
- **Jitter (jitter_ms):** the standard deviation of the last 10 latency samples.
- **Loss (loss_pct):** the percentage of the last 10 probes that failed. This is an estimate from request outcomes, not a count of lost packets.
- **Speed (speed_bps):** confirmed bytes divided by elapsed time over the last 5 seconds, using upload progress.
- **Remaining bytes and deadline:** calculated from the file size and the deadline entered by the user. They are not measured from the network.

Limits:
- A failed probe can also mean the proxy is busy, so loss is an approximation.
- Speed reflects the upload's progress, which can lag behind the real link.
- The risk shown is only as accurate as these estimates.

## Phase 2: Outage test with single restart (passed)

- Outage: network set to Offline for about 10 seconds during a 500,000,000-byte upload.
- Stall detection: one `Restarting upload` line per stall, no stacked retries.
- Result: progress resumed from where it stopped and reached 500,000,000 bytes.
- Integrity: the stored file's SHA-256 matches the original.
- Note: a single chunk can be reported twice in the progress log after a restart. The final total is still exact.
- Environment: emulated network (Toxiproxy).

## Phase 3: Switch (passed)

- Trigger: a part stalled for 8 seconds while the confirmed risk state was lost. The upload moved from path A (1081) to path B (1082), keeping the same upload ID.
- Resume: the part continued from the server's confirmed offset, with no reset to zero.
- Server record: every switch is queued and retried until the server records it. The switch record arrived after the outage, as type=switch.
- Integrity: the joined file's SHA-256 matches bigfile.bin.
- Limit: both paths use the same emulated profile, so the switch demonstrates routing and recovery, not a speed gain.

## Phase 4: Policy comparison (passed)

Scenario: `sudden_drop`, bandwidth on both paths drops from about 585 kB/s to about 64 kB/s
20 seconds after the first sample (`scripts/drop_on_start.py`). 50,000,000-byte file,
priority range 40–60% (10,000,000 bytes), deadline 380 s. All results come from an
emulated network (Toxiproxy).

| Policy      | Runs | Priority on time | Priority bytes on time (avg) | Head paused at (avg) | Priority done at (avg) |
|-------------|------|------------------|------------------------------|----------------------|------------------------|
| no_action   | 4    | 0 / 4            | 6.36 MB of 10 MB (64%)       | never                | after the deadline     |
| rules       | 4    | 4 / 4            | 10 MB (100%)                 | 23.6 s (1 run logged) | 275.6 s               |
| rules_model | 4    | 4 / 4            | 10 MB (100%)                 | 23.9 s               | 275.3 s                |

Runs: `drop20_no_action_1`–`4`, `drop20_rules_4`–`7`, `drop20_rules_model_4`–`7`.
`rules_model` runs all used model version `ee5ea48aaa48`.

Findings:
- Without a policy the priority part never arrives in time: the upload keeps file order,
  so the priority range is still waiting when the link slows down.
- Both policies pause the head part 3–5 s after the drop and send the priority part first,
  which then arrives about 100 s before the deadline.
- `rules` and `rules_model` behave almost the same in this scenario. The model reacts as fast
  as the formula, but is not better. No run needed a path switch.

Left out of the comparison (different network, so not comparable):
- `drop20_rules_model_2`, `_3`: the drop came at about 60 s, not 20 s.
- `drop20_rules_1`: no drop and a 578 s deadline.
- `drop20_rules_3`, `drop20_rules_model_1`: aborted, no complete summary row.

Recording: from `drop20_rules_model_4` on, every action is stored in `data/runs/actions.csv`,
and each sample also stores the model's risk (`model_p_miss`, `model_state`). Earlier `rules`
runs have no action log, so only `drop20_rules_7` gives a pause time for `rules`.

Limits and future work:
- One scenario only (20 s drop). Other drop times and profiles are not compared.
- The model was trained on `no_action` sudden-drop runs that all missed the deadline, so it
  has seen no on-time sudden-drop examples.
- Both paths share the same emulated profile, so a switch cannot gain speed here.
