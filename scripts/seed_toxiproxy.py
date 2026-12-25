"""Seed Toxiproxy with the two paths and apply one network profile to both.

Usage:
    python scripts/seed_toxiproxy.py [steady|degrading|sudden_drop|noisy|lossy]

Defaults to steady. Existing proxies are deleted first, so each run starts clean.
All network behaviour is emulated with Toxiproxy (version 2.1.4).

Loss is approximated with the timeout toxic: a share of connections is stopped and
closed after a short delay. This is an approximation, not real packet loss.
"""
import sys
import requests

API = "http://localhost:8474"
UPSTREAM = "localhost:1080"  # tusd, through host networking

PATHS = [
    {"name": "path_a", "listen": "0.0.0.0:1081"},
    {"name": "path_b", "listen": "0.0.0.0:1082"},
]

# Fixed, repeatable settings for each profile.
# latency/jitter in ms, rate in KB/s, loss_pct = share of connections timed out.
PROFILES = {
    "steady":      {"latency": 20,  "jitter": 5,   "rate": 625, "loss_pct": 0},
    "degrading":   {"latency": 100, "jitter": 40,  "rate": 58, "loss_pct": 2},
    "sudden_drop": {"latency": 20,  "jitter": 5,   "rate": 625, "loss_pct": 0},
    "noisy":       {"latency": 50,  "jitter": 120, "rate": 80, "loss_pct": 5},
    # Same as the lossy network in training_session.py.
    "lossy":       {"latency": 70,  "jitter": 15,  "rate": 400, "loss_pct": 4},
}


def clear_proxies():
    """Delete any existing proxy with our path names, so creation cannot conflict."""
    for path in PATHS:
        requests.delete(f"{API}/proxies/{path['name']}")


def create_proxy(name, listen):
    r = requests.post(f"{API}/proxies", json={
        "name": name, "listen": listen, "upstream": UPSTREAM, "enabled": True,
    })
    r.raise_for_status()


def apply_profile(name, p):
    requests.post(f"{API}/proxies/{name}/toxics", json={
        "name": f"{name}_latency", "type": "latency", "stream": "upstream",
        "attributes": {"latency": p["latency"], "jitter": p["jitter"]},
    }).raise_for_status()
    requests.post(f"{API}/proxies/{name}/toxics", json={
        "name": f"{name}_bandwidth", "type": "bandwidth", "stream": "upstream",
        "attributes": {"rate": p["rate"]},
    }).raise_for_status()
    if p["loss_pct"] > 0:
        requests.post(f"{API}/proxies/{name}/toxics", json={
            "name": f"{name}_loss", "type": "timeout", "stream": "upstream",
            "toxicity": p["loss_pct"] / 100,
            "attributes": {"timeout": 0},
        }).raise_for_status()


def main():
    profile = sys.argv[1] if len(sys.argv) > 1 else "steady"
    if profile not in PROFILES:
        print(f"Unknown profile '{profile}'. Use one of: {', '.join(PROFILES)}")
        sys.exit(1)

    print(f"Seeding Toxiproxy with profile '{profile}' ...")
    clear_proxies()
    for path in PATHS:
        create_proxy(path["name"], path["listen"])
        apply_profile(path["name"], PROFILES[profile])
        print(f"  {path['name']}  {path['listen']} -> {UPSTREAM}")
    p = PROFILES[profile]
    print(f"  latency={p['latency']}ms jitter={p['jitter']}ms rate={p['rate']}KB/s loss={p['loss_pct']}%")
    print("Done.")


if __name__ == "__main__":
    main()
