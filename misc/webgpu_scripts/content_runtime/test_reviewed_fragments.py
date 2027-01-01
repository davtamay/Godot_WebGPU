import json
import unittest

from reviewed_fragments import digest, restore


def make(code, *, engine='old', layout=3, constant=0, alias=False, target='rgba8unorm'):
    header = dict(version=1, engine=engine, canvas='bgra8unorm')
    desc = dict(layout=dict(p=0), vertex=dict(module=dict(m=0)),
                fragment=dict(module=dict(m=1), constants={'1': constant}, targets=[dict(format=target)]))
    base = dict(pls=[[dict(g=0)]], bgls=[dict(binding=layout)],
                modules=['vertex', 'fragment'], pipelines=[dict(kind='render', desc=desc)])
    slot = dict(m=0, entryPoint='main')
    stages = dict(fragment=slot)
    if alias:
        stages['vertex'] = slot
    trim = dict(modules=[code], pipelines=[stages])
    return b'\n'.join(json.dumps(x).encode() for x in (header, base, trim))


class Reuse(unittest.TestCase):
    def setUp(self):
        self.source = make('a\nb')
        self.reviewed = make('new')
        self.opt = dict(reviewed=(digest(self.source), digest(self.reviewed)), same_materials=True, immersive=False)

    def check(self, raw, **overrides):
        return restore(raw, self.source, self.reviewed, **{**self.opt, **overrides})

    def test_import(self):
        raw = make('a\r\nb', engine='current')
        result = self.check(raw)
        self.assertEqual(result.splitlines()[:2], raw.splitlines()[:2])
        self.assertEqual(json.loads(result.splitlines()[2])['modules'], ['new'])
        self.assertEqual(self.check(result), result)

    def test_keep_alias_or_mismatch(self):
        for variant in [dict(alias=True), dict(constant=8), dict(layout=4), dict(target='rg16float')]:
            raw = make('a\nb', **variant)
            self.assertEqual(raw, self.check(raw))
        for raw in (make('a\n b'), b'bad pack', self.source + b'\nextra'):
            self.assertEqual(self.check(raw), raw)
        for flags in [dict(reviewed=None), dict(immersive=True), dict(immersive=None),
                      dict(same_materials=False), dict(reviewed=('other', 'pins'))]:
            self.assertEqual(self.check(self.source, **flags), self.source)

    def test_pinned_but_unrelated(self):
        after = make('new', layout=2)
        self.assertEqual(restore(self.source, self.source, after, immersive=False, same_materials=True,
                                 reviewed=(digest(self.source), digest(after))), self.source)


if __name__ == '__main__':
    unittest.main()
