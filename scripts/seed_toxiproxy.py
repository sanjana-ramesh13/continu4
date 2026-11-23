"""
Seed Toxiproxy with two proxies (path A and path B) pointing at tusd,
then apply toxics for one of the four network profiles defined in CONTRACT.md.

Usage:
    python seed_toxiproxy.py [profile]

    profile: steady | degrading | sudden_drop | noisy  (default: steady)
"""

import argparse
import json
import sys
import urllib.request

TOXIPROXY_API = "http://localhost:8474"
TUSD_UPSTREAM = "localhost:1080"  # Docker service name visible to Toxiproxy

PROFILES = {
    "steady": {
        "latency_ms": 20,
        "jitter_ms": 5,
        "loss_pct": 0,
        "bandwidth_kbps": 5000,
        "duration_s": 120,
    },
    "degrading": {
        "latency_ms": 50,
        "jitter_ms": 30,
        "loss_pct": 5,
        "bandwidth_kbps": 800,
        "duration_s": 120,
    },
    "sudden_drop": {
        "latency_ms": 30,
        "jitter_ms": 10,
        "loss_pct": 2,
        "bandwidth_kbps": 300,
        "duration_s": 120,
    },
    "noisy": {
        "latency_ms": 60,
        "jitter_ms": 80,
        "loss_pct": 8,
        "bandwidth_kbps": 1500,
        "duration_s": 120,
    },
}

PROXIES = [
    {"name": "path_a", "listen": "0.0.0.0:1081", "upstream": TUSD_UPSTREAM},
    {"name": "path_b", "listen": "0.0.0.0:1082", "upstream": TUSD_UPSTREAM},
]


def _request(method: str, path: str, body: dict | None = None) -> dict | None:
    """Send a JSON request to the Toxiproxy API."""
    url = f"{TOXIPROXY_API}{path}"
    data = json.dumps(body).encode() if body else None
    req = urllib.request.Request(
        url, data=data, method=method,
        headers={"Content-Type": "application/json"} if data else {},
    )
    try:
        with urllib.request.urlopen(req) as resp:
            return json.loads(resp.read()) if resp.status == 200 else None
    except urllib.error.HTTPError as exc:
        if exc.code == 409:  # proxy already exists
            return None
        raise


def reset_proxies() -> None:
    """Delete all existing proxies so we start clean."""
    proxies = _request("GET", "/proxies") or {}
    for name in proxies:
        _request("DELETE", f"/proxies/{name}")
    print("Cleared existing proxies.")


def create_proxies() -> None:
    """Create path_a and path_b proxies pointing at tusd."""
    for proxy in PROXIES:
        _request("POST", "/proxies", proxy)
        print(f"  Created proxy {proxy['name']}  {proxy['listen']} → {proxy['upstream']}")


def apply_profile(profile_name: str) -> None:
    """Apply toxics matching the named profile to both proxies."""
    cfg = PROFILES[profile_name]
    for proxy in PROXIES:
        name = proxy["name"]

        # Latency + jitter
        _request("POST", f"/proxies/{name}/toxics", {
            "name": f"{name}_latency",
            "type": "latency",
            "stream": "upstream",
            "attributes": {
                "latency": cfg["latency_ms"],
                "jitter": cfg["jitter_ms"],
            },
        })

        # Bandwidth limit (Toxiproxy expects bytes/s; profile is kbps)
        rate_bytes = int(cfg["bandwidth_kbps"] * 1000 / 8)
        _request("POST", f"/proxies/{name}/toxics", {
            "name": f"{name}_bandwidth",
            "type": "bandwidth",
            "stream": "upstream",
            "attributes": {"rate": rate_bytes},
        })

        # Simulated packet loss via connection resets
        # Toxiproxy reset_peer toxicity is 0-100 (percent)
        if cfg["loss_pct"] > 0:
            _request("POST", f"/proxies/{name}/toxics", {
                "name": f"{name}_loss",
                "type": "reset_peer",
                "stream": "upstream",
                "toxicity": cfg["loss_pct"] / 100,  # Toxiproxy toxicity is 0-1
                "attributes": {"timeout": 0},
            })

    print(f"  Applied profile '{profile_name}' to both proxies.")
    print(f"    latency={cfg['latency_ms']}ms  jitter={cfg['jitter_ms']}ms  "
          f"loss={cfg['loss_pct']}%  bw={cfg['bandwidth_kbps']}kbps")


def main() -> None:
    parser = argparse.ArgumentParser(description="Seed Toxiproxy for CONTINU4.")
    parser.add_argument(
        "profile",
        nargs="?",
        default="steady",
        choices=PROFILES.keys(),
        help="Network profile to apply (default: steady).",
    )
    args = parser.parse_args()

    print("Seeding Toxiproxy …")
    reset_proxies()
    create_proxies()
    apply_profile(args.profile)
    print("Done.")


if __name__ == "__main__":
    main()
