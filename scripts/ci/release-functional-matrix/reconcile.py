"""Independently account for each mutation, request and durable replica effect."""
from collections import Counter
from datetime import datetime
import json
from math import ceil, isclose, isfinite
from pathlib import Path
import sys
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parent


def require(expression, reason):
    if not expression:
        raise ValueError(reason)


def unique(rows, key):
    result = {}
    for row in rows:
        identity = key(row)
        require(identity not in result, f"duplicate evidence key {identity}")
        result[identity] = row
    return result


def percentiles(samples):
    values = sorted(samples)
    require(values and all(isfinite(value) and value >= 0 for value in values), "invalid or empty samples")
    return {"samples": len(values), "p50": values[ceil(len(values) * 0.50) - 1],
            "p95": values[ceil(len(values) * 0.95) - 1], "max": values[-1]}


def verify(profile, expected_counts, rows, limits):
    require(rows["summary"]["scope"] == "github-hosted-functional", "wrong hosted scope")
    count = expected_counts["originals"]
    steady = expected_counts["steadyOriginals"]
    expected = {f"baseline-{number:04}": number for number in range(1, count + 1)}
    stored = unique(rows["storedMutations"], lambda row: row["id"])
    require({key: json.loads(item["payload"]) for key, item in stored.items()}
            == {key: {"credit": credit} for key, credit in expected.items()},
            "missing, extra or changed mutation payload")
    original = {key: value["receipt"] for key, value in stored.items()}
    requests = unique(rows["requestSamples"], lambda row: row["id"])
    push = {key: item for key, item in requests.items() if item["operation"] == "push"}
    pull = [item for item in requests.values() if item["operation"] == "pull"]
    require(len(push) + len(pull) == len(requests) and len(push) == expected_counts["pushes"], "wrong request denominator")
    require(len(pull) >= expected_counts["replicaEffects"] + 1, "missing paged pull")
    if expected_counts["pulls"] is not None:
        require(len(pull) == expected_counts["pulls"], "wrong bounded pull denominator")
    for request in requests.values():
        offered, sent, body_read = (request[key] for key in ("offeredNs", "sentNs", "bodyReadNs"))
        require(request["status"] == 200 and 0 <= offered <= sent <= body_read and isclose(
            request["millis"], (body_read - sent) / 1_000_000, abs_tol=1e-9), "bad request timing/status")
    acknowledgements = rows["acknowledgements"]
    primary = unique([item for item in acknowledgements if item["kind"] == "primary"], lambda item: item["id"])
    repeats = unique([item for item in acknowledgements if item["kind"] == "duplicate"], lambda item: item["id"])
    retry_ids = {key for key, number in expected.items()
                 if number > steady or ((number - 1) // 2 + 1) % 4 == 0}
    require(set(primary) == set(original) and set(repeats) == retry_ids, "acknowledged ID set changed")
    require(len(acknowledgements) == count + expected_counts["duplicateAcks"], "wrong acknowledgement count")
    by_request = Counter()
    for ack in acknowledgements:
        key, kind, request = (ack[name] for name in ("id", "kind", "requestId"))
        phase = "steady" if expected[key] <= steady else "reconnect"
        phase += "-retry" if kind == "duplicate" else ""
        require(ack["receipt"] == original[key] and ack["phase"] == phase
                and push[request]["phase"] == phase, "ack receipt/phase mismatch")
        by_request[request] += 1
    require(set(by_request) == set(push), "push missing acknowledgement")
    require(all(n == (6 if push[key]["phase"].startswith("reconnect") else 1) for key, n in by_request.items()),
            "unexpected batch shape")

    pair = lambda item: (item["replica"], item["id"])
    replays = unique(rows["replayedReceipts"], pair)
    effects = unique(rows["durableEffects"], pair)
    expected_pairs = {(name, key) for name in ("resumed", "fresh") for key in expected}
    require(set(replays) == set(effects) == expected_pairs, "missing or duplicate replay/effect")
    require(len(effects) == expected_counts["replicaEffects"], "wrong effect count")
    for name, key in expected_pairs:
        require(replays[name, key]["receipt"] == effects[name, key]["receipt"] == original[key],
                "replay and effect receipts differ from original")
        require(json.loads(replays[name, key]["payload"]) == {"credit": expected[key]}, "replayed payload differs")
        require(effects[name, key]["credit"] == expected[key], "durable effect differs")
    order = sorted(original, key=lambda key: (datetime.fromisoformat(original[key]), key))
    for replica in ("resumed", "fresh"):
        observed = [item["id"] for item in rows["replayedReceipts"] if item["replica"] == replica]
        require(observed == order, f"{replica} replay does not match ordered durable state")
        require(rows["snapshots"][replica] == expected, f"{replica} final snapshot differs")
    steady_phases = {"steady-catch-up", "steady-online"} if profile == "sustained" else {"steady-catch-up"}
    for (replica, key), sample in replays.items():
        valid = {"fresh-replay"} if replica == "fresh" else (
            steady_phases if expected[key] <= steady else {"resumed-catch-up"})
        require(sample["phase"] in valid, "wrong replay phase")
    if profile == "sustained":
        require(any(item["phase"] == "steady-online" for item in replays.values()), "no observed online sync lag")

    report = {"profile": profile, "originals": count, "duplicateAcks": len(repeats), "replays": len(replays),
              "effects": len(effects), "finalCreditPerReplica": sum(expected.values())}
    for operation, selection in (("push", push.values()), ("pull", pull)):
        timing = percentiles(item["millis"] for item in selection)
        require(rows["summary"][operation + "Millis"] == timing, "raw percentile summary mismatch")
        report[operation + "RawMillis"] = timing
    report["offerToBodyReadMillis"] = {phase: percentiles(
        (request["bodyReadNs"] - request["offeredNs"]) / 1_000_000
        for request in push.values() if request["phase"] == phase)
        for phase in sorted({item["phase"] for item in push.values()})}
    lag = {phase: percentiles(item["millis"] for item in replays.values() if item["phase"] == phase)
           for phase in sorted({item["phase"] for item in replays.values()})}
    require(rows["summary"]["replayAgeMillisByPhase"] == lag, "replay lag summary mismatch")
    report["replayAgeMillisByPhase"] = lag
    delays = rows["scheduleDelayMillis"]
    require(len(delays) == steady and rows["summary"]["startDelayMillis"] == percentiles(delays),
            "unaccounted scheduled write")
    report["steadyStartDelayMillis"] = percentiles(delays)
    drained = [item["bodyReadNs"] for item in push.values() if item["phase"] == "reconnect"]
    drain = (max(drained) - rows["summary"]["reconnectReleasedAtNs"]) / 1_000_000
    require(len(drained) == 2 and drain >= 0 and rows["summary"]["reconnectDrainMillis"] >= drain,
            "unaccounted modeled reconnect drain")
    report["reconnectLastBodyReadMillis"] = drain
    report["reconnectAllValidatedAcksMillis"] = rows["summary"]["reconnectDrainMillis"]
    resources = rows["summary"]["resources"]
    require(resources and all(row["diskFreeBytes"] >= limits["minFreeBytesDuringRun"]
                              and row["memoryAvailableKiB"] * 1024 >= limits["minAvailableMemoryBytes"]
                              and row["databaseBytes"] <= limits["databaseBytes"] for row in resources),
            "fixture resource evidence violates limits")
    report["resourceSamples"] = resources
    report["noGo"] = [label for label, triggered in (
        ("push p95", report["pushRawMillis"]["p95"] > limits["rawFullBodyPushP95Millis"]),
        ("pull p95", report["pullRawMillis"]["p95"] > limits["rawFullBodyPullP95Millis"]),
        ("max request", max(report["pushRawMillis"]["max"], report["pullRawMillis"]["max"]) > limits["maxRequestMillis"]),
        ("steady delay", max(delays) > limits["maxSteadyStartDelayMillis"]),
        ("reconnect drain", report["reconnectAllValidatedAcksMillis"] > limits["maxReconnectDrainMillis"]),
    ) if triggered]
    return report


def main():
    receipt = Path(sys.argv[1])
    matrix = json.loads((ROOT / "matrix.json").read_text())
    profiles = matrix["syntheticProfile"]["profiles"]
    require(matrix["inheritedLimits"]["minFreeBytesDuringRun"] == 60 * 1024 ** 3, "controlled gate changed")
    ci_limits = {**matrix["inheritedLimits"], "minFreeBytesDuringRun": 4 * 1024 ** 3}
    result = [verify(name, proposed, json.loads((receipt / f"{name}.json").read_text()), ci_limits)
              for name, proposed in profiles.items()]
    suite = ET.parse(receipt / "workload.junit.xml").getroot()
    junit = tuple(suite.get(key) for key in ("tests", "failures", "errors", "skipped"))
    wanted_failure = int(any(report["noGo"] for report in result))
    require(suite.get("name") == "readiness.BoundedWorkloadTest"
            and junit == ("1", str(wanted_failure), "0", "0"), "JUnit and independent verdict disagree")
    print(json.dumps({"scope": "github-hosted-functional", "profiles": result, "junitCounts": junit,
                      "controlledHostFreeBytesRequired": matrix["inheritedLimits"]["minFreeBytesDuringRun"],
                      "representativeOperatingEnvelopeQualified": False, "productionCapacity": "not established"}, indent=2))
    return wanted_failure


if __name__ == "__main__":
    raise SystemExit(main())
