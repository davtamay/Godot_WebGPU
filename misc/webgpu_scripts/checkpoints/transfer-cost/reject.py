"""Negative tests for the offline evidence checks. The archive is never changed."""

import json
import sys

sys.dont_write_bytecode = True
import verify  # noqa: E402


def main():
    files = verify.evidence()
    verify.analyze(files)

    def reject(file, mutate, reason):
        data = verify.read(files, file)
        mutate(data)
        try:
            verify.analyze({**files, file + ".json": json.dumps(data).encode()})
        except ValueError as e:
            if reason in str(e):
                return
            raise
        raise AssertionError("Accepted invalid evidence in " + file)

    def first(x):
        return x["o"]["replay"]["checks"][0]

    reject("inventory", lambda x: x["common"].popitem(), "asset digest")
    reject("tone/game-build", lambda x: x["candidate"].update({"index.wasm": "mismatch"}), "index.wasm")
    reject("toneB", lambda x: x["o"]["events"][0]["x"]["fidelity"]["state"].update(msaa=1), "fidelity")
    reject("stock1", lambda x: first(x).update(joined=True), "layout")
    reject("joined1", lambda x: first(x).update(invalid=1), "HDR readback")
    reject("toneB", lambda x: first(x).update(load="load"), "layout")
    reject("toneA", lambda x: first(x)["diff"].__setitem__(0, 1), "tone map image")
    reject("ringA", lambda x: first(x).update(ring=1), "layout")
    reject("ringB", lambda x: first(x)["digests"].__setitem__(0, "0" * 64), "tone map image")
    reject("ringAA", lambda x: x["cfg"].update(control=False), "design")
    reject("toneAA", lambda x: x["o"]["replay"]["timed"][0]["times"].pop(), "timestamp pairs")
    reject("stall", lambda x: x["o"]["canary"]["empty"].append({}), "empty LDR pass")
    reject("normalC", lambda x: x["o"]["gpuErrors"].append("validation error"), "errors")
    reject("normalS", lambda x: x["o"]["events"][-1]["x"]["outcome"].update(saved=5), "unfinished")
    reject("emptyC", lambda x: x["o"]["guard"]["cases"][1][2].__setitem__(0, 0), "empty pass")
    print("Rejected all 15 invalid evidence cases.")


if __name__ == "__main__":
    main()
