"""Regression tests for the paired image gate, with synthetic PNG fixtures only."""
from pathlib import Path
import hashlib
import tempfile
import unittest

try:
    from PIL import Image
    from compare_effect import compare
except ModuleNotFoundError as e:
    if e.name not in ('PIL', 'numpy'):
        raise
    raise unittest.SkipTest('compare_effect requires Pillow and NumPy') from e


def save(root, row, image):
    path = root / row['file']
    image.save(path)
    row['sha256'] = hashlib.sha256(path.read_bytes()).hexdigest()


def fixture(root, stereo=True):
    views = ['left', 'right'] if stereo else ['mono']
    data = {'mode': 'effect', 'views': views, 'limits': {'endpoint_peak': 0, 'delta_peak': 0, 'delta_mean': 0, 'min_changed': 1},
          'captures': [], 'regions': {}}
    for index, view in enumerate(views):
        data['regions'][view] = [{'name': 'instrument', 'kind': 'protected', 'xywh': [2, 2, 2, 2]},
                               {'name': 'stone', 'kind': 'target', 'xywh': [0, 0, 2, 2]}]
        for side in ['reference', 'candidate']:
            for state in ['off', 'on']:
                row = dict(view=view, side=side, state=state, file=f'{view}-{side}-{state}.png', scene='fixture', assets='fixed',
                         tick=42, camera='route1', pose='eye-' + view, lighting='key1', effects='frozen', aa='4x', quality='full',
                         resolution=[4, 4], exposure='locked', color_space='sRGB8', feature='directional', backend=side,
                         texture_fingerprint='fx', hdr='disabled', fog='enabled', lod='level0', render_scale='1',
                         browser='native' if side == 'reference' else 'simulated', device='synthetic', build='fixture1')
                row['pass'] = 'color'
                im = Image.new('RGB', (4, 4), (140, 135 + index, 130))
                im.putpixel((3, 3), (77, 70, 72))
                if state == 'on':
                    im.putpixel((0, 0), (105, 102, 100))
                save(root, row, im)
                data['captures'].append(row)
    return data


class EffectTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.spec = fixture(self.root)
        self.rows = self.spec['captures']

    def report(self):
        return compare(self.spec, self.root)

    def replace(self, index, xy, color):
        row = self.rows[index]
        with Image.open(self.root / row['file']) as im:
            im = im.copy()
        im.putpixel(xy, color)
        save(self.root, row, im)

    def test_both_views(self):
        self.assertTrue(self.report()['pass'])

    def test_mono(self):
        self.assertTrue(compare(fixture(self.root, False), self.root)['pass'])

    def test_incomplete(self):
        self.rows.pop()
        self.assertRaises(ValueError, self.report)

    def test_duplicate(self):
        self.rows[-1] = self.rows[0]
        self.assertRaises(ValueError, self.report)

    def test_camera_and_quality(self):
        for k, v in [('aa', '1x'), ('lighting', 'other'), ('camera', 'other'), ('pose', 'other'), ('tick', 41), ('browser', 'other'),
                    ('build', 'other'), ('assets', 'other'), ('device', 'other'), ('exposure', 'auto'), ('resolution', [5, 4])]:
            old = self.rows[-1][k]
            self.rows[-1][k] = v
            self.assertRaises(ValueError, self.report)
            self.rows[-1][k] = old

    def test_wrong_eye(self):
        with Image.open(self.root / self.rows[3]['file']) as im:
            save(self.root, self.rows[-1], im)
        self.assertRaises(ValueError, self.report)

    def test_right_only_regression(self):
        self.replace(7, (0, 0), (104, 102, 100))
        r = self.report()
        self.assertFalse(r['pass'])
        self.assertTrue(r['views']['left']['metrics']['full']['pass'])

    def test_both_backends_noop(self):
        for i in (1, 3):
            self.replace(i, (0, 0), (140, 135, 130))
        self.assertFalse(self.report()['pass'])

    def test_both_backends_alter_text(self):
        for i in (1, 3):
            self.replace(i, (2, 2), (0, 0, 0))
        self.assertFalse(self.report()['pass'])

    def test_hidden_delta(self):
        self.spec['limits']['endpoint_peak'] = 2
        self.replace(2, (0, 0), (139, 135, 130))
        self.replace(3, (0, 0), (106, 102, 100))
        r = self.report()['views']['left']['metrics']['stone']
        self.assertEqual(r['delta_peak'], 2)
        self.assertFalse(r['pass'])

    def test_sign(self):
        self.spec['limits'].update(endpoint_peak=255, delta_peak=510, delta_mean=510)
        self.replace(3, (0, 0), (240, 230, 221))
        self.assertFalse(self.report()['pass'])

    def test_dim_and_alpha(self):
        save(self.root, self.rows[-1], Image.new('RGB', (4, 5)))
        self.assertRaises(ValueError, self.report)
        save(self.root, self.rows[-1], Image.new('RGBA', (4, 4), (255, 255, 255, 0)))
        self.assertRaises(ValueError, self.report)

    def test_bounds(self):
        self.spec['regions']['left'][0]['xywh'] = [3, 3, 2, 2]
        self.assertRaises(ValueError, self.report)

    def test_invariant(self):
        self.spec['mode'] = 'invariant'
        self.spec['limits']['min_changed'] = 0
        self.assertFalse(self.report()['pass'])
        for i in (1, 3, 5, 7):
            self.replace(i, (0, 0), (140, 135 + int(i >= 4), 130))
        self.assertTrue(self.report()['pass'])

    def test_hash(self):
        self.rows[2]['sha256'] = '0' * 64
        self.assertRaises(ValueError, self.report)

    def test_invalid_limits(self):
        for val in [float('nan'), -1, True, float('inf')]:
            self.spec['limits']['delta_mean'] = val
            self.assertRaises(ValueError, self.report)

    def test_nonoverlapping_response(self):
        self.spec['limits'].update(endpoint_peak=255, delta_peak=510, delta_mean=510)
        self.replace(3, (0, 0), (140, 135, 130))
        self.replace(3, (1, 0), (105, 102, 100))
        self.assertFalse(self.report()['pass'])

    def test_reused_path(self):
        self.rows[-1].update(file=self.rows[2]['file'], sha256=self.rows[2]['sha256'])
        self.assertRaises(ValueError, self.report)

    def test_uniform_image(self):
        save(self.root, self.rows[-1], Image.new('RGB', (4, 4)))
        self.assertRaises(ValueError, self.report)

    def test_different_device(self):
        for row in self.rows:
            if row['side'] == 'candidate':
                row['device'] = 'other'
        self.assertRaises(ValueError, self.report)

    def test_mixed_browser(self):
        for row in self.rows:
            row['backend'] = 'WebGPU'
        self.assertRaises(ValueError, self.report)

    def test_disjoint_channels(self):
        self.spec['limits'].update(endpoint_peak=255, delta_peak=510, delta_mean=510)
        self.replace(1, (0, 0), (105, 135, 130))
        self.replace(3, (0, 0), (140, 102, 130))
        self.assertFalse(self.report()['pass'])

    def test_missing_region(self):
        self.spec['regions']['right'].pop()
        self.assertRaises(ValueError, self.report)

    def test_nonmatching_baseline(self):
        for i in (2, 3):
            self.replace(i, (3, 2), (6, 5, 4))
        self.assertFalse(self.report()['pass'])


if __name__ == '__main__':
    unittest.main()
