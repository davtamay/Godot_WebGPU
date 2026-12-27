import importlib.util
from pathlib import Path
import tempfile
import unittest

from PIL import Image, ImageDraw

spec = importlib.util.spec_from_file_location('pictures', Path(__file__).with_name('compare-pictures.py'))
pictures = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pictures)


def scene(mover=100, cube=(200, 40, 40), sky=(90, 120, 200), size=(640, 360)):
    image = Image.new('RGB', size, sky)
    draw = ImageDraw.Draw(image)
    draw.rectangle((400, 150, 460, 210), fill=cube)
    draw.rectangle((mover, 300, mover + 20, 320), fill=(255, 255, 255))
    return image


class Compare(unittest.TestCase):
    def run_all(self, *images):
        with tempfile.TemporaryDirectory() as folder:
            for name, image in zip('abc', images):
                (Path(folder) / name).mkdir()
                if image:
                    image.save(Path(folder) / name / 'shot.png')
            return pictures.compare_all(*(Path(folder) / n for n in 'abc'), Path(folder) / 'out')['shot']

    def test_same(self):
        self.assertTrue(self.run_all(scene(), scene(), scene())['passed'])

    def test_movement_is_not_a_difference(self):
        result = self.run_all(scene(100), scene(112), scene(106))
        self.assertTrue(result['passed'])
        self.assertGreater(result['noise'], 0)
        self.assertEqual(result['different'], 0)

    def test_changed_object_is(self):
        for changed in [scene(106, cube=(40, 200, 40)), scene(106, cube=(90, 120, 200)), scene(106, sky=(90, 120, 180))]:
            result = self.run_all(scene(100), scene(112), changed)
            self.assertFalse(result['passed'])
            self.assertIn('does not look like', result['reason'])

    def test_rounding_is_not(self):
        self.assertTrue(self.run_all(scene(), scene(), scene(sky=(91, 121, 201)))['passed'])

    def test_nothing_proven(self):
        blank = Image.new('RGB', (640, 360))
        self.assertIn('one colour', self.run_all(blank, blank, blank)['reason'])
        self.assertIn('calmer', self.run_all(scene(), scene(sky=(0, 0, 0)), scene())['reason'])
        self.assertIn('sizes', self.run_all(scene(), scene(), scene(size=(320, 180)))['reason'])
        with self.assertRaises(ValueError):
            self.run_all(scene(), scene(), None)

    def test_the_full_build_alone(self):
        blank = Image.new('RGB', (640, 360))
        for pair, reason in (((scene(100), scene(112)), None), ((scene(), scene(sky=(0, 0, 0))), 'calmer'), ((scene(), blank), 'one colour'),
                             ((blank, scene()), 'one colour'), ((scene(), scene(size=(320, 180))), 'sizes')):
            with tempfile.TemporaryDirectory() as folder:
                for name, image in zip('ab', pair):
                    (Path(folder) / name).mkdir()
                    image.save(Path(folder) / name / 'shot.png')
                result = pictures.check_reference(Path(folder) / 'a', Path(folder) / 'b')['shot']
                self.assertEqual(result['passed'], reason is None)
                self.assertIn(reason or '', result.get('reason', ''))
                (Path(folder) / 'b/shot.png').unlink()
                with self.assertRaises(ValueError):
                    pictures.check_reference(Path(folder) / 'a', Path(folder) / 'b')


if __name__ == '__main__':
    unittest.main()
