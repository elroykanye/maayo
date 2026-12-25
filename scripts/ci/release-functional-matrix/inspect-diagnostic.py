"""Check completed diagnostic spans before reporting possible attribution."""
from collections import defaultdict
import json
from math import isclose
from pathlib import Path
import sys


TARGETS = ("push-01", "push-02")
TERMINAL = {"end", "commit_end", "rollback_end"}


def check(receipt, profile):
    original = json.loads((receipt / f"{profile}.json").read_text())
    reported = json.loads((receipt / f"{profile}-timing.json").read_text())
    stages = json.loads((receipt / f"{profile}-cold-stage-probe.json").read_text())
    assert reported["clock"] == stages["clock"] == "jvm-monotonic-ns"
    assert reported["profile"] == stages["profile"] == profile and stages["schema"] == 1
    pushes = [row for row in original["requestSamples"] if row["operation"] == "push"]
    assert len(pushes) == len({row["id"] for row in pushes}) == 34
    results = {}
    for request in TARGETS:
        marks = [event for event in reported["events"] if event["request_id"] == request]
        trace = {event["mark"]: event["ns"] for event in marks}
        assert len(trace) == len(marks), "duplicate original HTTP trace boundary"
        body_read, = [event for event in marks if event["mark"] == "client_body_read"]
        observed, = [row for row in pushes if row["id"] == request]
        raw = (trace["client_body_read"] - trace["client_send"]) / 1e6
        assert body_read["http_status"] == observed["status"] == 200
        assert isclose(raw, observed["millis"], abs_tol=1e-9), "raw body timing did not join by request ID"
        rows = [event for event in stages["events"] if event["request_id"] == request]
        engine, = [event["ns"] for event in rows if event["mark"] == "tomcat_engine_enter"]
        assert trace["client_send"] <= engine <= trace["server_enter"] <= trace["request_bound"]
        assert trace["request_bound"] <= trace["response_ready"] <= trace["client_body_read"]
        spans = defaultdict(list)
        for row in rows:
            if row["mark"] == "tomcat_engine_enter":
                continue
            spans[row["span"]].append(row)
        categories = defaultdict(list)
        for events in spans.values():
            events.sort(key=lambda event: event["ns"])
            start, finish = events[0], events[-1]
            category = start["category"]
            assert start["mark"] == "start" and trace["request_bound"] <= start["ns"] < finish["ns"] <= trace["response_ready"]
            assert all(event["category"] == category for event in events)
            if category.startswith("tx_"):
                mark_list = [event["mark"] for event in events]
                valid = (["start", "begin_end", "commit_start", "commit_end"],
                         ["start", "begin_end", "rollback_start", "rollback_end"],
                         ["start", "begin_end"])
                assert mark_list in valid
                assert finish["mark"] in TERMINAL or (mark_list == valid[2] and finish["failed"])
            else:
                assert len(events) == 2 and finish["mark"] == "end"
            categories[category].append({
                "startNs": start["ns"], "endNs": finish["ns"],
                "milliseconds": (finish["ns"] - start["ns"]) / 1e6,
                "events": [{"edge": event["mark"], "ns": event["ns"], "failed": event["failed"]} for event in events],
            })
        required = {"tx_ordered_append", "tx_receipt_lookup", "jdbc_connection_acquisition",
                    "jdbc_execute_mutation_insert", "jdbc_execute_mutation_receipt_read", "jdbc_commit"}
        assert required <= set(categories), f"{profile}/{request}: missing {required - set(categories)}"
        assert any(edge in categories for edge in ("jdbc_execute_clock_lookup", "jdbc_execute_clock_lock",
                                                  "jdbc_execute_clock_seed_max", "jdbc_execute_clock_create"))
        transactions = sorted((span["startNs"], span["endNs"])
                              for category, spans in categories.items() if category.startswith("tx_")
                              for span in spans)
        tx_union = 0
        last = trace["request_bound"]
        for start, end in transactions:
            tx_union += max(0, end - max(last, start))
            last = max(last, end)
        bound = trace["response_ready"] - trace["request_bound"]
        results[request] = {
            "measuredTransactionUnionMillis": tx_union / 1e6,
            "boundOutsideMeasuredTransactionsMillis": (bound - tx_union) / 1e6,
            "sendToEngineMillis": (engine - trace["client_send"]) / 1e6,
            "engineToFilterMillis": (trace["server_enter"] - engine) / 1e6,
            "boundToResponseReadyMillis": (trace["response_ready"] - trace["request_bound"]) / 1e6,
            "bodyReadMillis": (trace["client_body_read"] - trace["client_send"]) / 1e6,
            "spansMayNest": categories,
        }
    assert len(stages["events"]) == sum(event["request_id"] in TARGETS for event in stages["events"])
    raw = sorted(row["millis"] for row in pushes)
    return {"rank": 33, "rawP95Millis": raw[32], "rawGateMillis": 500, "gatePassed": raw[32] <= 500,
            "firstPair": results}


def main():
    receipt = Path(sys.argv[1])
    sustained = json.loads((receipt / "sustained-cold-stage-probe.json").read_text())
    assert sustained["events"] == [], "diagnostic hooks should not emit sustained events"
    overhead = json.loads((receipt / "diagnostic-overhead.json").read_text())
    assert overhead["samples"] == 1024
    result = {profile: check(receipt, profile) for profile in ("cold", "warm")}
    print(json.dumps({"profiles": result, "overheadMicrocheck": overhead}, indent=2))


if __name__ == "__main__":
    main()
