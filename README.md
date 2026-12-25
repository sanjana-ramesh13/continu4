# CONTINU4

Deadline-aware cloud upload system. Monitors network conditions in real time,
predicts whether priority data will miss its deadline, and takes protective
action (sending the priority part first and switching network paths) before
failure happens. Progress is resumable via the tus protocol, and every
checkpoint is recorded in a hash-chained log.

> All network behaviour is **emulated** with Toxiproxy. Results must be
> labelled as emulated in every output or report.

## Architecture

```
┌────────────────────────────────────────────────────────────┐
│  Browser client  (plain JS, tus-js-client, Vite)           │
│  File picker · head/priority/tail parts · live risk display │
└────────┬──────────────────────────────┬────────────────────┘
         │  tus upload (PATCH/HEAD)     │  metrics / actions / runs
         │  path A :1081, path B :1082  │  (JSON over HTTP)
         │  never directly to :1080     │
         ▼                              ▼
┌──────────────────┐          ┌───────────────────────┐
│  Toxiproxy        │          │  FastAPI (uvicorn)    │
│  path_a :1081     │          │  /metrics → Risk      │
│  path_b :1082     │          │  /predict (model)     │
│  (fault inject)   │          │  /actions             │
└────────┬─────────┘          │  /run/start, /run/stop│
         │                     │  /checkpoints (SQLite)│
         ▼                     │  /health              │
┌─────────────────┐           └──────────┬────────────┘
│  tusd :1080      │                      │
│  (tus server)    │                      ▼
│  uploads/ store  │           data/runs/  (CSV records)
└─────────────────┘
```

## Directory layout

```
continu4/
├── CONTRACT.md            # Data format contract (single source of truth)
├── PROGRESS.md            # Phase log, test results and the policy comparison
├── README.md              # This file
├── client/                # Browser client (HTML/JS/CSS, Vite)
│   └── src/               # uploader.js, risk.js, metrics.js, utils.js
├── server/                # FastAPI app: risk, model, run records, checkpoints
├── scripts/
│   ├── seed_toxiproxy.py  # Create path A and path B and apply a network profile
│   ├── sudden_drop.py     # Drop the bandwidth after a fixed number of seconds
│   ├── drop_on_start.py   # Drop the bandwidth N seconds after a run starts
│   ├── training_session.py # Guided recording of the model's training runs
│   └── e2e_check.py       # Check one finished run end to end
├── model/                 # Risk model (LightGBM): features.py, train.py, model.txt
├── uploads/               # tusd storage (created at runtime)
└── data/runs/             # One CSV per run, summary.csv and actions.csv
```

## Running locally (Fedora)

### 1. Start tusd and Toxiproxy
See the Phase 0 setup in PROGRESS.md. Both containers run with host networking:
- tusd: http://localhost:1080/files/
- Toxiproxy API: http://localhost:8474

### 2. Create the network paths and profiles
The script creates two proxies to tusd, path A (http://localhost:1081) and
path B (http://localhost:1082), and applies one network profile to both:
steady (the default), degrading, sudden_drop or noisy. tusd and Toxiproxy must
already be running.
```bash
python scripts/seed_toxiproxy.py            # steady
python scripts/seed_toxiproxy.py noisy      # or another profile
```
Toxiproxy keeps proxies in memory. If you restart the Toxiproxy container, run the script again.

### 3. FastAPI server
Start it from the `server` folder, because `checkpoints.db` is created in the current folder.
```bash
cd server
pip install -r requirements.txt
uvicorn app:app --reload --port 8000
```
Check: `curl http://localhost:8000/health` returns `{"status":"ok"}`.

The server reads `model/model.txt` only at start. After retraining the model, restart it.

### 4. Browser client
```bash
cd client
npm install
npm run dev
```
Open http://localhost:5173. The server only accepts requests from this address.

The page has two modes:
- **User mode** (http://localhost:5173): file, deadline and Start only. The policy is
  `rules`, and each run is saved as `user_<date>_<time>` with profile `user`.
- **Lab mode** (http://localhost:5173/?lab): also policy, run name and network profile,
  for recording experiments. Use lab mode for every run in steps 5 and 6.

### 5. Record a run
1. In a second terminal, prepare the network. For the policy comparison
   (bandwidth drops 20 seconds after the first sample):
   ```bash
   cd scripts
   python drop_on_start.py        # optional: seconds before the drop, default 20
   ```
2. On the page in lab mode (`/?lab`), choose the file, deadline, priority range, policy, a new run
   name and the profile label, then click Start when the script prints `READY`.
3. When the run stops, the server has written:
   - `data/runs/<run>.csv`: one row per second (metrics, formula risk, model risk)
   - a row in `data/runs/summary.csv`: whether the priority part arrived on time
   - rows in `data/runs/actions.csv`: every reorder or switch the policy made

Run names must be new. The server refuses a name that is already used.
Check the summary line above the Start button: it shows exactly the run name, profile,
policy and deadline that will be recorded. The page remembers the last setup, and after
a recorded run it counts the run name up (`steady_3` becomes `steady_4`).

While a run is going, the page shows the risk state and p_miss, a deadline countdown,
the progress of each part (head, priority, tail, and whether a part is paused), the
network (speed, latency, jitter, loss, path A or B) and every action the policy takes.
At the end it shows whether the priority part arrived on time.

Policies:
- `no_action`: file order, path A only, no intervention (the baseline)
- `rules`: acts on the formula's risk state
- `rules_model`: acts on the trained model's risk state

### 6. Train the model
Record the training runs first. The script sets the network for each run, tells you the
run name and deadline to type, and restores full speed at the deadline:
```bash
cd scripts
python training_session.py --list   # the plan and what is recorded
python training_session.py          # record the next runs; Ctrl+C stops, run again to continue
```
Then evaluate and save:
```bash
pip install -r model/requirements.txt
python model/train.py            # evaluate only; model.txt is not changed
python model/train.py --save     # train on all usable runs and replace model.txt
```
Runs named `drop20_*` and `lossy_*` are kept for the policy comparison and never used
for training (`train_lossy_*` is training data). After `--save`, restart the server:
it reads `model.txt` only at start, and `--reload` does not watch it.
The features (model/features.py) are shared with the server. "Leave one profile out" in the
output is the test for a network the model was not trained on; the `lossy` profile is
recorded only for that test.

### 7. Check a run end to end
After a run has finished (the page says it is recorded):
```bash
python scripts/e2e_check.py <run_name> <file_you_uploaded>    # e.g. ~/bigfile.bin
```
It checks the services, the run records, that the stored file's SHA-256 matches the
original, and that the checkpoint chain is intact and covers every byte. Each line says
PASS or FAIL; the exit code is 1 if anything failed.

The run CSV stops at the deadline, but the upload goes on until all parts are joined.
Wait until the page says the run is recorded before checking.

## Results

The policy comparison (20-second sudden drop, emulated network) is in
[PROGRESS.md](PROGRESS.md), section "Phase 4: Policy comparison". In short:
without a policy the priority part missed its deadline in 4 of 4 runs; with
`rules` or `rules_model` it arrived on time in 4 of 4 runs each.

The risk model on a new network (the `lossy` profile, left out of training) is in
section "Phase 5". With the current model (`7447c0acfd7f`), `rules_model` brought the
priority part in on time in 2 of 2 lossy runs, where `no_action` missed in 3 of 3. The
formula (`rules`) did the same (2 of 2), so the model works on the new network but is not
better than the formula there. Limits: it raises more false alarms than the formula on
network types it has not seen, and once paused too early on a fast link with a long
deadline (a repeat test on steady with a 380 s deadline gave no alarm).

## Data formats

All data shapes and run records are defined in [CONTRACT.md](CONTRACT.md).
Do not change any format without approval.
