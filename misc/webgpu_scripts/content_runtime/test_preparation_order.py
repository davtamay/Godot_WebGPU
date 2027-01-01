import json
import unittest
from hashlib import sha256
from preparation_order import order, bind, depth_arrivals
from observed_demand import schedule


class TimingTests(unittest.TestCase):
    def test_exact_depth(self):
        rows = [dict(d=dict(layout=0, vertex=dict(module=0), mask=i), stages={}) for i in range(11)]
        group = dict(group='gate', approach=dict(layouts=[[]], modules=['shader'], rows=rows))
        def sample(i, name='gate', source='shader'):
            return dict(name=name, raw=dict(label='diagnostic', layout=[], vertex=dict(module=source), mask=i))
        self.assertEqual(depth_arrivals(group, [sample(3), sample(3), sample(1, 'other'),
                                                sample(5, source='different'), sample(0)]), [3, 0])
        self.assertEqual(depth_arrivals(group, [sample(i) for i in range(11)]), list(range(8)))
        rows[1]['d']['fragment'] = dict(targets=[dict(format='rgba8unorm')])
        with self.assertRaises(ValueError):
            depth_arrivals(group, [sample(0)])

    def test_rank(self):
        run = dict(name='indoor', size=3, rows=[
            dict(index=0, compile=2, first=None),
            dict(index=2, compile=80, first=18),
            dict(index=1, compile=10, first=4)])
        self.assertEqual(order(3, [run]), [2, 1, 0])
        raw = json.dumps(dict(group='indoor', rows=[0, 1, 2])).encode()
        run['sha'] = sha256(raw).hexdigest()
        self.assertEqual(bind(raw + b' ', [run]), raw + b' ')
        self.assertEqual(json.loads(bind(raw, [run]))['preparationOrder'], [2, 1, 0])
        for k, bad in [('index', -1), ('index', 1), ('index', 3), ('index', False),
                       ('compile', float('nan')), ('first', -2), ('compile', None)]:
            with self.subTest(field=k, bad=bad):
                first = {**run['rows'][0], k: bad}
                with self.assertRaises((TypeError, ValueError)):
                    order(3, [dict(size=3, rows=[first, *run['rows'][1:]])])

    def test_current_view_and_swapchain_are_protected(self):
        def row(format):
            return dict(kind='render', desc=dict(vertex={}, fragment=dict(targets=[dict(format=format)])))
        pack = b'{}\n' + json.dumps(dict(pipelines=[
            row('rgb10a2unorm'), row('rgba8unorm'), row('rg16float')])).encode()
        pin = sha256(pack).hexdigest()
        sample = dict(pack=pin, format='rgba8unorm', profile=dict(godotWorkers=4, mode='screen'),
                      lost=False, errors=[], first=20, openPipelines=[[0, 1, 1, 3, 5], [1, 0, 2, 3, None], [2, 0, 2, 4, None]],
                      pipelineTimings=[[0, 1, 1, 3, 5], [1, 1, 2, 3, 21], [2, 1, 2, 4, 23]])
        self.assertEqual(schedule(pack, pin, sample)['order'], [2])
        for override in [dict(pack='x'), dict(lost=True), dict(errors=['compile']),
                         dict(openPipelines=[]), dict(first=24)]:
            with self.assertRaises(ValueError):
                schedule(pack, pin, {**sample, **override})


if __name__ == '__main__':
    unittest.main()
