# Demo data for the live presentation of 27 Dec 2026 (same Riverside plant, new order book).
#
# * "Weeks 51-52" (14-27 Dec): generated, committed and closed.
# * "Weeks 53-01" (28 Dec - 10 Jan): inputs ready and options already solved, NOT committed, so the
#   decision can be made on stage without waiting for the slow free-plan server.
# * What-if variant "Rush export order": the same period with one more order, also solved.
# * Order book until 30 Jan 2027; factory version 2 (third CNC lathe) effective 11 Jan.
#
# Usage: start_demo.ps1 -Work <dir> -Reset, then
#   python research/demo_video/seed_demo_2026_12.py --out <dir> [--budget 180]
from __future__ import annotations

import argparse
import json
import random
from datetime import date
from pathlib import Path

from seed_demo import (
    FACTORY_NAME, SEED_DOC, Api, build_config, build_orders, commit_best, queue, round4,
    wait_runs, with_third_cnc,
)

RUSH = {
    "code": "RUSH-EX-0107", "product": "R_BLACK", "quantity": 40, "due": "2027-01-07T12:00",
    "priority": 3, "pickup": "at_due", "customer": "PT Nusantara Moto (export)",
    "note": "Extra container slot, customer asks for early January", "source": "manual",
}


def import_csv(orders: list[dict]) -> str:
    """Two new orders, one update, one row with a wrong product code (shown as an error)."""
    old = next(o for o in orders if o["code"].startswith("SO-270112") and o["product"] == "F_SILVER")
    d = old["due"]
    return "\n".join([
        "Order no,Customer,Product,Qty,Delivery date,Time,Priority,Note",
        "SO-270114-901,Saigon Motor Assembly,F_SILVER,48,14/01/2027,16:00,High,New scooter model launch",
        "SO-270114-902,Saigon Motor Assembly,R_SILVER,40,14/01/2027,16:00,Normal,New scooter model launch",
        f"{old['code']},{old['customer']},{old['product']},{old['quantity'] + 8},"
        f"{d[8:10]}/{d[5:7]}/{d[0:4]},{d[11:16]},High,Customer raised the call-off",
        "SO-270116-903,Danang Spare Parts,R_BLUE,24,16/01/2027,16:00,Low,Wrong product code",
    ]) + "\n"


def solve(api: Api, period: dict, jobs: list[tuple[str, float, int]]) -> list[dict]:
    runs = wait_runs(api, [queue(api, period["dataset_id"], *job) for job in jobs], timeout=1500)
    for r in runs:
        m = r["metrics"] or {}
        print("  ", r["algorithm"], r["status"], {k: m.get(k) for k in (
            "late_orders", "total_tardiness_minutes", "safety_shortfall", "activated_shifts",
            "objective_tier1", "objective_tier2")}, flush=True)
    return runs


def errors(period: dict) -> list[str]:
    return [i["en"] for i in period["issues"] if i["severity"] == "error"]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", default="http://127.0.0.1:8100/api/v1")
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--budget", type=float, default=180)
    args = ap.parse_args()
    api = Api(args.api)
    args.out.mkdir(parents=True, exist_ok=True)
    if api.get("/factories")["total"]:
        raise SystemExit("the demo database already has a factory; start from an empty one")

    cfg = build_config()
    fid = api.post("/factories", {"name": FACTORY_NAME, "config": cfg})["id"]
    orders = build_orders(date(2026, 12, 14), date(2027, 1, 30), random.Random(20261227))
    # New Year weeks: no rush order on the second day and about 2% less demand. Chosen by trial so
    # that the options really trade off: at 85% one option wins on every axis and there is nothing
    # to decide; with the rush order kept, even the solver leaves 9 orders late (1 Jan is a holiday).
    orders = [o for o in orders if o["code"] != "RUSH-261229"]
    for o in orders:
        if "2026-12-28" <= o["due"] < "2027-01-11":
            o["quantity"] = round4(round4(o["quantity"] * 0.85) * 1.15)
    for o in orders:
        api.post(f"/factories/{fid}/orders", {k: v for k, v in o.items() if v is not None})
    print("orders", len(orders), flush=True)

    doc = json.loads(SEED_DOC.read_text(encoding="utf-8"))
    p1 = api.post("/periods", {"factory_id": fid, "start_date": "2026-12-14", "name": "Weeks 51-52",
                               "opening": "zero", "pull_orders": True})
    inputs = p1["inputs"]
    inputs["opening"]["finished"] = {k: v["initial_stock"] for k, v in doc["products"].items()}
    inputs["opening"]["btp"] = {k: v["initial_stock"] for k, v in doc["btp"].items()}
    inputs["opening"]["molds"] = {k: v["initial_cycles"] for k, v in doc["molds"].items()}
    inputs["exceptions"] = [{"id": "EX1", "machine": "HT_2", "start": "2026-12-22T08:00",
                             "end": "2026-12-22T16:00", "kind": "maintenance",
                             "note": "Thermocouple replacement on furnace 2"}]
    inputs["policy"] = "on_time"
    p1 = api.put(f"/periods/{p1['id']}/inputs", {"expected_revision": p1["revision"], "inputs": inputs})
    print("period 1", p1["status"], errors(p1), flush=True)
    runs = solve(api, p1, [("edd", 10, 11), ("hybrid", args.budget, 11)])
    commit_best(api, p1, runs, "Lowest total lateness of all options. "
                               "Approved in the Friday planning meeting.")
    p1 = api.post(f"/periods/{p1['id']}/close")

    p2 = api.post(f"/periods/{p1['id']}/rollover", {"name": "Weeks 53-01"})
    print("period 2", p2["status"], p2["counts"], errors(p2), flush=True)
    solve(api, p2, [("fifo", 10, 11), ("edd", 10, 11), ("spt", 10, 11),
                    *[("hybrid", 60, seed) for seed in (11, 29, 47, 3, 7, 19, 23)], ("hybrid", 120, 5)])

    var = api.post(f"/periods/{p2['id']}/variants", {"label": "Rush export order"})
    vin = var["inputs"]
    vin["orders"].append(RUSH)
    var = api.put(f"/periods/{var['id']}/inputs", {"expected_revision": var["revision"], "inputs": vin})
    print("variant", var["status"], errors(var), flush=True)
    solve(api, var, [("edd", 10, 11), ("hybrid", 60, 11), ("hybrid", 60, 47)])

    api.put(f"/factories/{fid}/config", {
        "expected_version": 1, "config": with_third_cnc(cfg), "effective_from": "2027-01-11",
        "note": "CNC lathe 3 commissioned (purchase order PO-2026-118)"})
    (args.out / "demo_orders_import.csv").write_text(import_csv(orders), encoding="utf-8")
    (args.out / "seed_result.json").write_text(json.dumps(
        {"factory_id": fid, "period1": p1["id"], "period2": p2["id"], "variant": var["id"]}, indent=2))
    print("done")


if __name__ == "__main__":
    main()
