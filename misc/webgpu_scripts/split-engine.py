#!/usr/bin/env python3
"""Split a finished web engine by what a recorded run of a game used.

The first part starts the game; the second holds everything else and joins while the game
starts. Nothing is compiled and nothing is left out, unlike a build profile
(build-web-profiled.sh), and the two add up: strip first, then split.

    split-engine.py instrument godot.wasm recorder.wasm
    split-engine.py split godot.wasm first.wasm rest.wasm RECORDING [RECORDING ...]

Run the recorder in place of godot.wasm through everything the game does early, on the
renderer players will get, then call its export `__write_profile(address, capacity)` and
save the bytes: that is a recording. See docs/webgpu-metahuman-benchmark.md for the page's
side, including what to do when a player needs a function that has not arrived.

Uses wasm-split and wasm-dis from Binaryen, which Emscripten ships in upstream/bin. Set
BINARYEN_ROOT to the folder with its bin/, or EMSDK.
"""

import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile

HEADER = 8


def tool(name):
    roots = [os.environ.get("BINARYEN_ROOT"), os.path.join(os.environ.get("EMSDK", ""), "upstream")]
    for root in roots:
        for suffix in ("", ".exe"):
            path = os.path.join(root or "", "bin", name + suffix)
            if root and os.path.isfile(path):
                return path
    found = shutil.which(name)
    if not found:
        sys.exit("%s not found: set BINARYEN_ROOT or EMSDK" % name)
    return found


def read_recordings(paths):
    """The functions any of the recordings used, as a set of indices."""
    header, count, used = None, 0, set()
    for path in paths:
        with open(path, "rb") as f:
            data = f.read()
        if header is not None and (data[:HEADER], (len(data) - HEADER) // 4) != (header, count):
            sys.exit("%s was recorded with another engine" % path)
        header, count = data[:HEADER], (len(data) - HEADER) // 4
        used.update(i for i, at in enumerate(struct.unpack_from("<%dI" % count, data, HEADER)) if at)
    return header, count, used


def called_functions(wasm, count):
    """For each function the ones it names in a call."""
    calls = [set() for _ in range(count)]
    current = None
    call = re.compile(r"\((?:return_)?call \$(\d+)\b")
    begin = re.compile(r" \(func \$(\d+)\b")
    with tempfile.TemporaryDirectory() as folder:
        text = os.path.join(folder, "engine.wat")
        subprocess.run([tool("wasm-dis"), wasm, "-all", "-o", text], check=True)
        with open(text, encoding="utf-8", errors="replace") as f:
            for line in f:
                match = begin.match(line)
                if match:
                    current = int(match.group(1))
                if current is not None:
                    calls[current].update(int(i) for i in call.findall(line))
    return calls


def split(wasm, first, rest, recordings):
    header, count, used = read_recordings(recordings)
    recorded = len(used)
    # Another device takes other branches. Everything the recorded functions can call
    # directly comes along; a call through a table (a virtual method, a signal) still can
    # miss, which is what the page has to be ready for.
    calls = called_functions(wasm, count)
    waiting = list(used)
    while waiting:
        for function in calls[waiting.pop()]:
            if function not in used:
                used.add(function)
                waiting.append(function)
    with tempfile.TemporaryDirectory() as folder:
        profile = os.path.join(folder, "used.prof")
        with open(profile, "wb") as f:
            f.write(header + struct.pack("<%dI" % count, *(int(i in used) for i in range(count))))
        # Without placeholders a missing function is an empty table slot: the call traps.
        # With them the first part would import one JavaScript function for each.
        subprocess.run(
            [tool("wasm-split"), wasm, "--profile=" + profile, "-o1", first, "-o2", rest]
            + ["--export-prefix=%", "--import-namespace=primary", "--no-placeholders", "-all"],
            check=True,
        )
    print("%d functions: %d recorded, %d with what they call" % (count, recorded, len(used)))
    print("%s %d bytes, %s %d bytes" % (first, os.path.getsize(first), rest, os.path.getsize(rest)))


def main():
    arguments = sys.argv[1:]
    if len(arguments) == 3 and arguments[0] == "instrument":
        subprocess.run(
            [tool("wasm-split"), "--instrument", arguments[1], "-o", arguments[2]]
            + ["--profile-export=__write_profile", "-all"],
            check=True,
        )
    elif len(arguments) >= 5 and arguments[0] == "split":
        split(arguments[1], arguments[2], arguments[3], arguments[4:])
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
