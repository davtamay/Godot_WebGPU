"""Stage two diagnostic entry pages alongside the verified patch-373 export."""
import argparse
import hashlib
from pathlib import Path

here = Path(__file__).resolve().parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('native', type=Path, help='Native directory from the patch-373 Stormbreak outdoor marker export')
native = parser.parse_args().native
profile = here.parents[1] / 'profile-frame-pacing.mjs'
sha = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()
assert sha(native / 'game.js') == 'a87a9164469e4a7aee08a31b7ccf57ec2b0b7a1da82ef8077528b61b07a41c5e'
assert sha(native / 'game.wasm') == '7c0cc74350302c01547ee8f1203b8a19fc5bac31207e8fa29824c42bf54c71c5'
assert sha(native / 'game.pck') == 'da831bfea39e6c51e279fbdaf30178f7ab602e8716db36dd570dc79e203e0a0b'
# Emscripten's emscripten_set_main_loop import resolves the registered native callback
# from the Wasm table. Wrap that function itself, preserving its return and exceptions.
glue = (native / 'game.js').read_text(encoding='utf8')
registration = 'a=Ll.get(a);Bo(a,b,c)'
assert glue.count(registration) == 1
instrumented = glue.replace(registration, 'a=Ll.get(a);Bo(globalThis.rearPacingWrap ? globalThis.rearPacingWrap(a) : a,b,c)')
(native / 'rear-exit-runtime.js').write_text(instrumented, encoding='utf8')
probe = profile.read_text(encoding='utf8')
assert probe.count('export function installFramePacingProfile(') == 1
(native / 'rear-exit-profiler.js').write_text(probe.replace('export function', 'function', 1), encoding='utf8')
(native / 'rear-exit-run.js').write_bytes((here / 'run.js').read_bytes())
html = (native / 'game.html').read_text(encoding='utf8')
script = '<script src="game.js"></script>'
assert html.count(script) == 1
for trace in [False, True]:
    scripts = ['rear-exit-profiler.js'] if trace else []
    scripts.extend(['rear-exit-run.js', 'rear-exit-runtime.js' if trace else 'game.js'])
    out = 'rear-exit-trace.html' if trace else 'rear-exit.html'
    (native / out).write_text(html.replace(script, '\n'.join(f'<script src="{s}"></script>' for s in scripts)), encoding='utf8')
