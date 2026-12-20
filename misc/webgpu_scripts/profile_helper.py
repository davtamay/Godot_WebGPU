"""File-editing helpers for build-web-profiled.sh.

Small jobs that shell quoting makes fragile: enabling the detection plugin
in a project.godot, curating the detected profile, pointing an export preset
at the stripped template, checking an export carries it, and reporting the
size a strip bought.
"""

import gzip
import hashlib
import json
import os
import re
import sys
import zipfile

PLUGIN_ENTRY = '"res://addons/build_profile_tool/plugin.cfg"'


def enable_plugin(path):
    """Add the detection plugin to a project's enabled editor plugins."""
    with open(path, encoding="utf-8", newline="") as f:
        text = f.read()
    if PLUGIN_ENTRY in text:
        return
    pattern = r"^enabled=PackedStringArray\((.*)\)$"
    if re.search(pattern, text, re.M):
        def merge(match):
            existing = match.group(1).strip()
            entries = PLUGIN_ENTRY if not existing else existing + ", " + PLUGIN_ENTRY
            return "enabled=PackedStringArray(%s)" % entries

        text = re.sub(pattern, merge, text, count=1, flags=re.M)
    else:
        text = text.rstrip("\n") + "\n\n[editor_plugins]\n\nenabled=PackedStringArray(%s)\n" % PLUGIN_ENTRY
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text)


def curate(path, keep_options):
    """Re-enable build options the target needs regardless of the project.

    Detection answers "does this project use it", which is the right question
    for classes and the wrong one for a handful of build options: a web export
    needs its rendering device, a renderer and the WebGL fallback whether or
    not any scene mentions them.
    """
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    options = data.get("disabled_build_options", {})
    restored = [key for key in keep_options if key in options]
    for key in restored:
        del options[key]
    data["disabled_build_options"] = options
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent="\t", sort_keys=True)
    print("CURATE classes=%d options=%d restored=%s"
          % (len(data.get("disabled_classes", [])), len(options), ",".join(restored) or "none"))
    if options:
        print("CURATE off: %s" % ", ".join(sorted(options)))


def _compressed(data):
    """Brotli at the export's quality when available, else gzip."""
    try:
        import brotli
        return "brotli", len(brotli.compress(data, quality=11))
    except ImportError:
        return "gzip", len(gzip.compress(data, 9))


def _template_wasm(path):
    with zipfile.ZipFile(path) as z:
        return z.read("godot.wasm")


def size(before_path, after_path):
    """Compare the engine a player downloads, not the zips around it."""
    before, after = _template_wasm(before_path), _template_wasm(after_path)
    kind, b = _compressed(before)
    _, a = _compressed(after)
    print("  engine wasm %.1f -> %.1f MB raw, %.2f -> %.2f MB %s (%+.1f%%)"
          % (len(before) / 1048576, len(after) / 1048576, b / 1048576, a / 1048576,
             kind, 100 * (a - b) / b))


def preset(path, name, template, threads):
    """Point one export preset's release template at the stripped build."""
    with open(path, encoding="utf-8", newline="") as f:
        text = f.read()
    sections = re.split(r"(?m)^(?=\[preset\.\d+(?:\.options)?\]$)", text)
    index = None
    for section in sections:
        match = re.match(r"\[preset\.(\d+)\]\n", section)
        if match and re.search(r'(?m)^name="%s"$' % re.escape(name), section):
            index = match.group(1)
    if index is None:
        print("no export preset named %s" % name)
        return 1
    out = []
    for section in sections:
        if section.startswith("[preset.%s.options]" % index):
            wants = "true" if threads == "yes" else "false"
            found = re.search(r'(?m)^variant/thread_support=(\w+)$', section)
            if found and found.group(1) != wants:
                print("preset %s has thread_support=%s but the template was built with threads=%s"
                      % (name, found.group(1), threads))
                return 1
            value = 'custom_template/release="%s"' % template.replace("\\", "/")
            if re.search(r"(?m)^custom_template/release=.*$", section):
                section = re.sub(r"(?m)^custom_template/release=.*$", lambda m: value, section, count=1)
            else:
                section = section.rstrip("\n") + "\n" + value + "\n\n"
        out.append(section)
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write("".join(out))
    return 0


def same_engine(template, wasm):
    """An export must carry the template's engine byte for byte."""
    with open(wasm, "rb") as f:
        exported = hashlib.sha256(f.read()).hexdigest()
    built = hashlib.sha256(_template_wasm(template)).hexdigest()
    if exported != built:
        print("  exported engine %s... is not the stripped template's %s..." % (exported[:12], built[:12]))
        return 1
    return 0


def download(folder):
    """What a first visit downloads: the engine and the game's pack."""
    total = 0
    for name in ("index.wasm", "index.pck", "index.js"):
        path = os.path.join(folder, name)
        if not os.path.exists(path):
            continue
        with open(path, "rb") as f:
            kind, packed = _compressed(f.read())
        total += packed
        print("  %-10s %6.2f MB %s" % (name, packed / 1048576, kind))
    print("  first visit downloads about %.2f MB (before any content bundles)" % (total / 1048576))


def main(argv):
    if len(argv) < 2:
        print(__doc__)
        return 2
    command, args = argv[1], argv[2:]
    if command == "enable" and len(args) == 1:
        enable_plugin(args[0])
    elif command == "curate" and args:
        curate(args[0], args[1:])
    elif command == "size" and len(args) == 2:
        size(args[0], args[1])
    elif command == "preset" and len(args) == 4:
        return preset(*args)
    elif command == "same-engine" and len(args) == 2:
        return same_engine(*args)
    elif command == "download" and len(args) == 1:
        download(args[0])
    else:
        print("usage: profile_helper.py enable <project.godot> | curate <profile> [option...] | size <a> <b>"
              " | preset <cfg> <name> <template> <threads> | same-engine <template.zip> <index.wasm> | download <dir>")
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
