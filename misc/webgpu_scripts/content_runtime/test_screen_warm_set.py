from copy import deepcopy
from hashlib import sha256
import json
import unittest

from screen_warm_set import plan


class WarmSet(unittest.TestCase):
    def setUp(self):
        rows = [dict(d=dict(mask=i, multisample=dict(count=1), fragment=dict(
            targets=[dict(format='rgb10a2unorm')])), stages={}) for i in range(10)]
        self.group = dict(group='gate', rows=rows, preparationOrder=list(reversed(range(10))))
        self.log = dict(name='gate', size=10, rows=[dict(index=i, compile=950, first=None if i == 3 else 12)
                                                   for i in range(10)])

    def check(self, expected, screen=True, override=None):
        raw = json.dumps(self.group).encode()
        record = dict(self.log, sha=sha256(raw).hexdigest())
        second = deepcopy(record)
        if override:
            override(second)
        body, removed = plan(raw, [record, second], screen=screen, optional=[3, 4, 5])
        self.assertEqual(removed, expected)
        if not expected:
            self.assertEqual(body, raw)
        else:
            group = json.loads(body)
            order = [group['rows'][i]['d']['mask'] for i in group['preparationOrder']]
            self.assertEqual(order, [9,8,7,6,5,4,2,1,0])

    def test_preserve_each_observed_descriptor(self):
        self.check([3])
        self.check([], screen=False)
        self.check([], override=lambda r: r['rows'][3].update(first=50))
        self.check([], override=lambda r: r.update(sha='wrong'))
        self.check([], override=lambda r: r.update(name='other'))
        self.check([], override=lambda r: r['rows'].pop())
        self.check([], override=lambda r: r['rows'][3].update(index=2))
        self.check([], override=lambda r: r['rows'][3].update(compile=float('nan')))

    def test_protect_specializations_multisampling_depth_and_swapchain(self):
        row = self.group['rows'][3]
        row['stages']['fragment'] = dict(m=0)
        self.check([])
        row['stages'].clear()
        row['d']['multisample']['count'] = 4
        self.check([])
        row['d']['multisample']['count'] = 1
        for targets in [[], [dict(format='rgba8unorm')], [dict(format='bgra8unorm')]]:
            row['d']['fragment']['targets'] = targets
            self.check([])


if __name__ == '__main__':
    unittest.main()
