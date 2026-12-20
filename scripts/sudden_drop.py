"""Apply the sudden_drop network: steady for about 60% of a run, then bandwidth drops.

Usage:
    python scripts/sudden_drop.py <seconds_before_drop>

Run it in its own terminal, in the background, just before starting the upload.
The drop happens after the given number of seconds. All behaviour is emulated.
"""
import sys
import time
import requests

API = "http://localhost:8474"
UPSTREAM = "localhost:1080"
STEADY_RATE_KB = 625
DROP_RATE_KB = 40        # sharp drop: the link is far slower after the drop
PATHS = ["path_a", "path_b"]


def set_bandwidth(rate_kb):
    for name in PATHS:
        requests.post(f"{API}/proxies/{name}/toxics/{name}_bandwidth", json={
            "attributes": {"rate": rate_kb},
        }).raise_for_status()


def main():
    wait_s = float(sys.argv[1]) if len(sys.argv) > 1 else 60
    print(f"Steady for {wait_s:.0f}s, then drop to {DROP_RATE_KB} KB/s")
    time.sleep(wait_s)
    set_bandwidth(DROP_RATE_KB)
    print("Bandwidth dropped")


if __name__ == "__main__":
    main()
