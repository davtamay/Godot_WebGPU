"""Verify that the route analysis rejects missing and mislabelled evidence."""

import contextlib
import io
import json
import zipfile

import verify


def check(archive, filename, mutate):
    name = filename + ".json"
    data = json.loads(archive.read(name))
    mutate(data)

    class Modified:
        def namelist(self):
            return archive.namelist()

        def read(self, path):
            if path == name:
                return json.dumps(data).encode()
            return archive.read(path)

    with contextlib.redirect_stdout(io.StringIO()):
        try:
            verify.audit(Modified())
        except AssertionError:
            return
    raise RuntimeError(f"Evidence check accepted modified {filename}")


def lose_hold(entry):
    for row in entry["o"]["pending"]:
        row[2] = 0


def omit_shadow(entry):
    next(row for row in entry["o"]["creations"] if row.get("wait"))["wait"] = 0


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Enable Python assertions")
    tests = [
        ("motion", lambda x: x["passes"].pop()),
        ("phone", lambda x: x["receipts"][1].update(created=71)),
        ("history", lambda x: x.update(interrupted=True)),
        ("live", lambda x: x["o"].update(dim=[1614,538])),
        ("stock", lambda x: x["errors"].append("validation error")),
        ("offa", lose_hold),
        ("offb", lambda x: x["build"].update({"index.pck":"wrong build"})),
        ("twoa", omit_shadow),
        ("twob", lambda x: next(v["x"] for v in x["o"]["events"]
                               if v["x"].get("event")=="mission_complete").update(saved=5)),
    ]
    with zipfile.ZipFile(verify.ROOT / "evidence.zip") as inputs:
        with contextlib.redirect_stdout(io.StringIO()):
            verify.audit(inputs)
        for filename, mutate in tests:
            check(inputs, filename, mutate)
    print(f"PASS. Rejected {len(tests)} altered measurements.")
