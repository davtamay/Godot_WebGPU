#!/usr/bin/env python3
"""Compare a build's screenshots with two runs of the full build.

    compare-pictures.py <first_reference_dir> <second_reference_dir> <candidate_dir> [difference_dir]

Two runs of the same build differ where the game moves. Those places, with a border, say
nothing about the candidate and are left out; everywhere else it has to look the same. A
picture that moves almost everywhere, or shows one colour only, fails: it proves nothing, so
take that screenshot at a calmer moment. Needs Pillow.
"""
import json
from pathlib import Path
import sys

from PIL import Image, ImageChops, ImageFilter

STEP = 8  # Of 255, in any channel. Trimmed shaders differ by 1 at most.
BORDER = 17  # Pixels, the size of the square put around each one that moves.
DIFFERENT_LIMIT = 0.001  # Of the picture, outside what moves.
MOVING_LIMIT = 0.2


def difference(a, b):
    """White where two pictures differ visibly."""
    red, green, blue = ImageChops.difference(a, b).split()
    return ImageChops.lighter(ImageChops.lighter(red, green), blue).point(lambda v: 255 if v > STEP else 0)


def share(mask):
    return mask.histogram()[255] / (mask.width * mask.height)


def compare(first, second, candidate):
    pictures = [Image.open(path).convert('RGB') for path in (first, second, candidate)]
    if len({p.size for p in pictures}) != 1:
        return {'passed': False, 'reason': 'the pictures have different sizes'}, None
    one, two, other = pictures
    noise = difference(one, two)
    moving = noise.filter(ImageFilter.MaxFilter(BORDER))
    changed = ImageChops.subtract(difference(one, other), moving)
    result = {'noise': share(noise), 'moving': share(moving), 'different': share(changed), 'passed': False}
    if all(low == high for low, high in one.getextrema()):
        result['reason'] = 'the full build shows one colour only'
    elif result['moving'] > MOVING_LIMIT:
        result['reason'] = 'the full build differs from itself in too much of the picture; take it at a calmer moment'
    elif result['different'] > DIFFERENT_LIMIT:
        result['reason'] = 'it does not look like the full build'
    else:
        result['passed'] = True
    return result, changed


def compare_all(first, second, candidate, output=None):
    names = [sorted(p.name for p in Path(folder).glob('*.png')) for folder in (first, second, candidate)]
    if not names[0] or names[1] != names[0] or names[2] != names[0]:
        raise ValueError(f'The runs have different screenshots, or none: {names}')
    results = {}
    for name in names[0]:
        result, changed = compare(*(Path(folder) / name for folder in (first, second, candidate)))
        results[name.removesuffix('.png')] = result
        if output and changed and not result['passed']:
            Path(output).mkdir(parents=True, exist_ok=True)
            changed.save(Path(output) / name)
    return results


def main(argv):
    if len(argv) not in (4, 5):
        print(__doc__)
        return 2
    results = compare_all(*argv[1:])
    print(json.dumps(results, indent=2))
    return 0 if all(r['passed'] for r in results.values()) else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv))
