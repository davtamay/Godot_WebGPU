"""Build positive and negative renderer checks in a temporary workspace."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

here = Path(__file__).resolve().parent
if not __debug__:
    raise RuntimeError("Assertions must be enabled")
if not shutil.which("cl"):
    raise RuntimeError("Use the x64 Visual Studio developer prompt")


def run(*cmd):
    subprocess.run(list(cmd), cwd=work, check=True)


with tempfile.TemporaryDirectory(prefix="lighting-") as work:
    for script in ("extract.py", "probes.py"):
        run(sys.executable, "-B", str(here / script))
    for source in ("fixtures.cpp", "scene.h"):
        shutil.copyfile(here / source, Path(work) / source)
    for label, source, options in (
        ("old", "fixtures.cpp", ("-DCONTROL",)),
        ("new", "fixtures.cpp", ()),
        ("previous", "probes_prior.cpp", ()),
        ("current", "probes_fresh.cpp", ()),
    ):
        run("cl", "/nologo", "/EHsc", "/std:c++17", *options, "/Fe:" + label + ".exe", source)
        run(str(Path(work) / (label + ".exe")))
