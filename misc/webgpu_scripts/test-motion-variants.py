import json
import copy
import hashlib
import unittest
from content_runtime.motion_variants import motion_variants


def pack(flags, module='fragment', layout=0, format='rgb10a2unorm', reorder=False):
    vertex = {'constants': {'0': flags}, 'module': {'m': int(reorder)}, 'entryPoint': 'main'}
    fragment = dict(vertex, module={'m': int(not reorder)}, targets=[{'format': format}])
    modules = ['vertex', module]
    body = dict(modules=modules[::-1] if reorder else modules, bgls=[[{'binding': layout}]], pls=[[{'g': 0}]],
                pipelines=[dict(kind='render', desc=dict(vertex=vertex, fragment=fragment, layout={'p': 0}))])
    return b'{"engine":"test"}\n' + json.dumps(body).encode()


class MotionVariants(unittest.TestCase):
    def test_reuse(self):
        base = pack(0)
        self.assertEqual(motion_variants(base, pack(2, reorder=True)),
                         {'base': hashlib.sha256(base).hexdigest(), 'rows': [[0, {'0': 2}]]})
        for trace in (pack(0), pack(1, module='other'), pack(1, layout=1), pack(1, format='bgra8unorm'),
                      pack(-2), pack(True), pack(2**32)):
            self.assertEqual(motion_variants(base, trace)['rows'], [])
        with self.assertRaises(ValueError):
            motion_variants(base, pack(1).replace(b'test', b'other'))

    def test_duplicate_and_cap(self):
        head, body = pack(1).split(b'\n')
        data = json.loads(body)
        rows = data['pipelines']
        rows.append(copy.deepcopy(rows[0]))
        encode = lambda: head + b'\n' + json.dumps(data).encode()
        self.assertEqual(len(motion_variants(pack(0), encode())['rows']), 1)
        for n in range(2, 26):
            rows.append(copy.deepcopy(rows[0]))
            for key in ('vertex', 'fragment'):
                rows[-1]['desc'][key]['constants']['0'] = n
        with self.assertRaises(ValueError):
            motion_variants(pack(0), encode())


if __name__ == '__main__':
    unittest.main()
