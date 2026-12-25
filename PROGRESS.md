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
- Speed units: closed. speed_bps is bytes per second: at a Toxiproxy rate of 625 KB/s the page reports about 585,000. Documented in CONTRACT.md.
- Test values: closed. Later checkpoints use real chunk hashes, and scripts/e2e_check.py matches them against the file.

## Phase 1 – Browser uploader (passed)

**Working:**
- Browser upload to http://localhost:1081/files/ through Toxiproxy reaches 100%, and tusd stores the file.
- Integrity: a 5,000,000-byte upload's stored SHA-256 matches the original file.
- Checkpoints: each chunk posts offset and sha256 to /checkpoints, and the chain links correctly (prev_hash matches the previous hash).

**Open items:**
- Checkpoint lag: closed, not a bug. A checkpoint's offset is where its chunk starts, so the last one is one chunk (19,264 bytes here) before the file size. Documented in CONTRACT.md.
- Resume test: closed, passed (see below).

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

Later runs on 25 Dec agree: `drop20_no_action_5`, `_6` missed (6.29 MB and 6.55 MB on time), and
`drop20_rules_model_11`, `_12` (model `ee5ea48aaa48`) were on time, paused 2.1 s and 0.4 s after
the drop, with the priority part done at 277 s and 275 s.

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

Risk model used in these runs (`model.txt`, version `ee5ea48aaa48`):
- Saved on 20 Dec by the earlier `train.py` (commit 3fabc83), before the current `train.py`
  existed. The current `train.py` has not been run with `--save`, so `model.txt` is unchanged.
- LightGBM, 200 trees, on 7 features: latency_ms, jitter_ms, loss_pct, speed_bps,
  remaining_bytes, confirmed_bytes, deadline_s.
- Label per second, not the run's real outcome: 1 if the priority part's speed over the next
  10 s was below the speed needed to finish before the deadline. The first 30 s of each run
  were not labelled.
- Data: every run in summary.csv at that time except a few short test runs, all profiles and
  policies. This included the earlier `drop20_` runs (`drop20_rules_1`–`6`,
  `drop20_no_action_1`–`3`), so the model had already seen the 20 s drop scenario.
  `train_1`–`7` were recorded later and were not used.

The current `train.py` labels each sample with the run's real outcome, uses only passive runs,
and holds back all `drop20_` runs. Evaluated on 29 usable runs (`python model/train.py`, model
not saved):

| Test                  | Model | Formula |
|-----------------------|-------|---------|
| Leave one run out     | 98.3% | 96.4%   |
| Leave one profile out | 54.8% | 96.4%   |

The model does well on network profiles it has seen but poorly on a new one (0% on steady when
steady is left out): it learns to recognise the profile rather than the risk. So it was not
saved, and the comparison above uses the earlier model. A new model was trained later, see Phase 5.

Limits and future work:
- One scenario only (20 s drop). Other drop times and profiles are not compared.
- The model in use had seen the 20 s drop scenario in training, so the comparison does not
  show how it handles a new kind of network.
- The current training data has no on-time sudden-drop runs: `train_1`–`7` all missed the
  deadline. Runs with varied deadlines and drop times are needed before a new model is saved.
  (Done in Phase 5.)
- Both paths share the same emulated profile, so a switch cannot gain speed here.

## Phase 5: Risk model for a new network (passed on lossy, as good as the formula)

All network behaviour is emulated with Toxiproxy. "New network" means a profile the model has
not seen in training.

### Features
`model/features.py` is shared by `train.py` and the server, so live and training features are
the same (a replay of `train_3` gives a difference of 0.0). The features no longer depend on
the profile's absolute speed: `need_ratio` (time needed for the priority data ahead / time
left, log), the same over a 10 s mean speed, speed trend, latency trend, relative jitter, and
loss. `priority_ahead_bytes` (bytes still to send before the priority part is done) is sent by
the client.

### Training data
22 guided `no_action` runs from `scripts/training_session.py`, with deadlines set from a
calibration run of each profile so that some runs finish and some miss:
steady 4, noisy 6, degrading 4, drop45 2, drop30 2, lossy 4. `train_noisy_2` and `_3` were
recorded with longer deadlines than planned (262 s and 468 s); both finished and are kept.
With the earlier runs: 51 usable runs, 23 missed, 8,979 samples.

### Evaluation (`python model/train.py`)

| Test                          | Model  | Formula |
|-------------------------------|--------|---------|
| Leave one run out, accuracy   | 93.7%  | 87.0%   |
| Leave one run out, false alarms (28 on-time runs) | 6 | 7 |
| Leave one profile out, accuracy | 82.7% | 87.0%  |
| Leave one profile out, false alarms | 15 | 7 |
| Lossy left out, accuracy      | 92.3%  | 75.0%   |
| Lossy left out, missed runs detected | 2 / 2 | 2 / 2 |
| Lossy left out, false alarms  | 1 / 2  | 1 / 2   |

Both catch all 23 missed runs in every test. When `degrading` is left out the model raises a
false alarm on all 7 on-time degrading runs (formula: 2), and on 5 of 9 noisy runs (formula: 2).
The model passed the lossy test and was saved as `7447c0acfd7f` (trained on all 51 runs).

### Runs with the new model (policy `rules_model`)

| Run                     | Network     | Deadline | Head paused at | Priority done at | Result |
|-------------------------|-------------|----------|----------------|------------------|--------|
| `lossy_no_action_1`, `_2`, `train_lossy_2` | lossy | 58–59 s | never | after the deadline | missed (1 MB of 10 MB) |
| `lossy_rules_model_3`   | lossy       | 58 s     | 7.4 s          | 35.7 s           | on time |
| `lossy_rules_model_4`   | lossy       | 58 s     | 7.6 s          | 35.9 s           | on time |
| `drop20_rules_model_14` | 20 s drop   | 379 s    | 13.6 s (before the drop at 22.8 s) | 178.7 s | on time |
| `drop20_rules_model_15` | 20 s drop   | 379 s    | 26.7 s (drop at 23.6 s) | 278.7 s | on time |
| `steady_long_rules_model_2` | steady  | 380 s    | never          | in file order    | on time, no alarm |

Same lossy runs with the formula (policy `rules`, model `7447c0acfd7f` only logged):

| Run               | Network | Deadline | Head paused at | Priority done at | Result  |
|-------------------|---------|----------|----------------|------------------|---------|
| `lossy_rules_2`   | lossy   | 59 s     | 7.2 s          | 35.5 s           | on time |
| `lossy_rules_3`   | lossy   | 58 s     | 7.5 s          | 35.6 s           | on time |

On lossy the model sees the risk as early as warmup and confirmation allow (5 + 3 samples),
and the priority part arrives 22 s before the deadline instead of missing it. The formula does
the same on lossy (paused 0.2 s earlier on average), so on this network the model works but is
not better than the formula.

### Limits
- On lossy, model and formula give the same result (2 of 2 on time each, about 36 s).
- False alarm with long deadlines: in `drop20_rules_model_14` the model said `lost` from 10.6 s on a
  steady 580 kB/s link with a 379 s deadline, before the drop. In the training data almost every
  run with a long deadline on a fast link is a sudden-drop run that missed, and the steady runs
  have only short deadlines (36–127 s). A direct test, `steady_long_rules_model_2` (steady,
  deadline 380), gave no alarm: the model's risk stayed at or below 0.46 after warmup. So the
  alarm in `_14` happened once and was not repeated; more steady and noisy `no_action` runs with
  long deadlines would still make the model safer.
- A new kind of slow change (degrading left out) gives many false alarms. The formula is safer
  there.
- Runs `lossy_*` and `drop20_*` are held back from training; `train_lossy_*` is training data.

### Run records tidied (25 Dec)
- `drop20_rules_model_8`, `_9`, `lossy_rules_model_1`, `_2` were recorded with `no_action` by
  mistake and renamed to `drop20_no_action_5`, `_6`, `lossy_no_action_1`, `_2`.
- `drop20_rules_model_10` (wrong policy, stopped) and `_13` (stopped at 172 s) moved to
  `data/runs/discarded/`. Later also `lossy_rules_1` (wrong profile) and
  `steady_long_rules_model_1` (wrong policy), both stopped within 12 s.
- The server must be restarted after `train.py --save`; `--reload` does not watch `model.txt`.

## End-to-end check (passed)

`scripts/e2e_check.py <run> <file>` checks one finished run through the whole system:
1. Services: FastAPI, Toxiproxy path_a and path_b, tusd through both paths.
2. Run records: the run CSV with model columns, one summary row with a model version, the run's actions.
3. Stored file: the joined upload made after the run started has the same SHA-256 as the original.
4. Checkpoints: the hash chain is intact, and the newest checkpoints match the file's chunks and cover every byte.

Result on `drop20_rules_model_7` with bigfile.bin: 17 of 17 checks passed. The joined file's
SHA-256 matches, and 339 checkpoints cover all 50,000,000 bytes.
Negative checks: the wrong file and an unknown run name both fail, as they should.

Note: the run CSV stops at the deadline, but the upload goes on at the dropped speed.
In the 20 s drop scenario the joined file is ready about 16 minutes after the start.
