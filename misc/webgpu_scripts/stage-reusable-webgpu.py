#!/usr/bin/env python3
"""Stage a private Windows WebGPU kit from a matching clean Godot build.

Pass a new output directory, the Tint executable, a folder containing tint-trim
and spirv-opt, and the applicable third-party notices. Archive the resulting
folder before running the editor to avoid including local editor state.
"""
import argparse
import hashlib
from pathlib import Path
import runpy
import shutil
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parents[2]
TOOLS = "misc/webgpu_scripts/"
SCRIPTS = (
    "install-world-stream.py", "build-stream-world.py", "prepare-webgpu-groups.py",
    "covered-ready.js", "prepare-webgpu-frame.py", "REUSABLE-WEBGPU.md", "partition-content.py",
    "prepare-startup.py", "shader_dictionary.py", "capture-startup.mjs",
    "page-problems.mjs", "steady-clock.mjs", "serve.py",
    "order-webgpu-xr-group.py", "xr-frame-meter.js",
)


def git(*args):
    return subprocess.check_output(["git", "-C", ROOT, *args], text=True).strip()


def kit_sources():
    paths = ["LICENSE.txt", "COPYRIGHT.txt", "AUTHORS.md", "docs/webgpu-*.md",
             TOOLS + "content_runtime/", TOOLS + "world_stream_addon/",
             TOOLS + "verified_pack/", TOOLS + "render_quality/", TOOLS + "texture_stream/"]
    return {rel: ROOT / rel for rel in git("ls-files", *paths).splitlines() + [TOOLS + x for x in SCRIPTS]}


def stage(out, tint, trim, notices):
    head = git("rev-parse", "HEAD")
    if git("status", "--porcelain", "--untracked-files=no"):
        raise ValueError("Build and stage from clean tracked sources")
    version = runpy.run_path(str(ROOT / "version.py"))
    parts = [str(version[k]) for k in ("major", "minor")]
    if version["patch"]:
        parts.append(str(version["patch"]))
    version_dir = ".".join(parts + [version["status"]])
    editor = ROOT / "bin/godot.windows.editor.x86_64.exe"
    console = editor.with_name(editor.stem + ".console.exe")
    template = ROOT / "bin/godot.web.template_release.wasm32.zip"
    with zipfile.ZipFile(template) as z:
        if z.testzip() or head.encode() not in z.read("godot.wasm") or head.encode() not in editor.read_bytes():
            raise ValueError("Rebuild the editor and threaded release template from HEAD")
        loader = z.read("godot.js")
        if not all(api in loader for api in (b"verifyWebGPUZone", b"claimVerifiedPack", b"getWebFrameTrace", b"array_upload", b"streamWebGPUTexture", b"headroom_follow")):
            raise ValueError("Missing WebGPU runtime")
    files = {
        editor.name: editor, console.name: console, "tint.exe": tint,
        "tint-trim.exe": trim / "tint-trim.exe", "spirv-opt.exe": trim / "spirv-opt.exe",
        f"editor_data/export_templates/{version_dir}/web_release.zip": template,
        "README.md": ROOT / TOOLS / "windows-reusable.md",
    }
    for i, notice in enumerate(notices):
        files[f"notices/{i+1}-{notice.parent.name}-{notice.name}.txt"] = notice
    files.update(kit_sources())
    for path in files.values():
        if not path.is_file():
            raise FileNotFoundError(path)
    out.mkdir(parents=True, exist_ok=False)
    for rel, src in files.items():
        (out / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, out / rel)
    (out / "_sc_").touch()
    (out / "BUILD.txt").write_text(f"Godot {version_dir} Windows x86_64 / WebGPU threaded release\n{head}\n", encoding="utf8")
    lines = []
    for path in sorted(out.rglob("*")):
        if path.is_file():
            lines.append(hashlib.sha256(path.read_bytes()).hexdigest() + "  " + path.relative_to(out).as_posix())
    (out / "SHA256SUMS").write_text("\n".join(lines) + "\n", encoding="utf8")
    print(head, len(lines), "files in", out)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("output", type=Path)
    cli.add_argument("tint", type=Path)
    cli.add_argument("trim_tools", type=Path)
    cli.add_argument("notices", nargs="+", type=Path)
    args = cli.parse_args()
    stage(args.output, args.tint, args.trim_tools, args.notices)
