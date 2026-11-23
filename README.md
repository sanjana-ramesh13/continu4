# CONTINU4

Deadline-aware cloud upload system. Monitors network conditions in real time,
predicts whether priority data will miss its deadline, and takes protective
action — reordering, chunking, compressing, and switching network paths —
before failure happens. Progress is resumable via the tus protocol, and every
state change is recorded in a hash-chained checkpoint log.

> All network behaviour is **emulated** with Toxiproxy. Results must be
> labelled as emulated in every output or report.

## Architecture

```
┌────────────────────────────────────────────────────────────┐
│  Browser client  (plain JS, Chart.js, tus-js-client)       │
│  File picker · chunked upload · live metrics dashboard      │
└────────┬──────────────────────────────┬────────────────────┘
         │  tus upload (PATCH/HEAD)     │  metrics / actions
         │  via :1081 (Toxiproxy)       │  (JSON over HTTP)
         │  never directly to :1080     │
         ▼                              ▼
┌─────────────────┐           ┌──────────────────────┐
│  Toxiproxy :1081 │           │  FastAPI (uvicorn)    │
│  (fault inject)  │           │  /metrics → Risk      │
│                  │           │  /actions             │
└────────┬─────────┘           │  /checkpoints (SQLite)│
         │                     │  /health              │
         ▼                     └──────────────────────┘
┌─────────────────┐
│  tusd :1080      │
│  (tus server)    │
│  uploads/ store  │
└─────────────────┘
```

## Directory layout

```
continu4/
├── CONTRACT.md           # Data format contract (single source of truth)
├── README.md             # This file
├── client/               # Browser client (HTML/JS/CSS)
│   └── package.json
├── server/               # FastAPI app + checkpoint store
│   └── requirements.txt
├── scripts/              # Setup and utility scripts
│   └── seed_toxiproxy.py # Create proxies and network profiles
├── model/                # Risk prediction (LightGBM + scikit-learn)
│   └── requirements.txt
├── uploads/              # tusd storage (created at runtime)
├── data/                 # Training data from emulator runs
└── eval/                 # Evaluation scripts and results
```

## Running locally (Fedora)

### 1. Start tusd and Toxiproxy
See the Phase 0 setup. Both containers run with host networking:
- tusd: http://localhost:1080/files/
- Toxiproxy API: http://localhost:8474
- Toxiproxy proxy "tusd" (the path the browser uses): http://localhost:1081

### 2. Create the network profiles
The script creates the Toxiproxy proxy and applies the four named profiles (steady, degrading, sudden_drop, noisy). tusd and Toxiproxy must already be running.
```bash
python scripts/seed_toxiproxy.py
```
Toxiproxy keeps proxies in memory. If you restart the Toxiproxy container, run the script again.

### 3. FastAPI server
```bash
cd server
pip install -r requirements.txt
uvicorn app:app --reload --port 8000
```

### 4. Browser client
Not built yet. This section is filled in during Phase 1.

## Data formats

All data shapes are defined in [CONTRACT.md](CONTRACT.md). Do not change any
format without approval.
