"""CPU tests for the sequential WebGPU stereo trace verifier."""
import unittest
from xr_output import analyze


def image(i, samples=1, z=0):
    return dict(id=i, z=z, n=1, mip=0, fmt="rgba8unorm" if i == 3 else "rgb10a2unorm",
                s=samples, w=64, h=64)


def step(view, resolve=None):
    return dict(type="render", draws=1, colors=[dict(view=view, resolve=resolve,
                load="load" if not resolve else "clear", store="store" if not resolve else "discard")],
                pipes=["a"], used={"source": image(2)} if not resolve else {})


class Trace(unittest.TestCase):
    def setUp(self):
        self.steps = [s for z in (0, 1) for s in (step(image(1, 4), image(2)), step(image(3, z=z)))]
        self.frame = dict(label="a", entry=1, frame=1, passes=self.steps,
                          eyes=dict(hash=[1, 2], lit=[50, 51], diff=4))
        self.trace = dict(outputs=[dict(entry=1, target=dict(image(3), n=2))],
                          fragments=dict(a=dict(src="...", targets=[dict(format="rgba8unorm")])),
                          missing=[], frames=[self.frame])
        self.proof = [dict(label="a", entry=1, frame=2, z=z, w=64, h=64, diff0=0, diff1=0, diffClear=0,
                           ops=[["setViewport", 0, 0, 64, 64, 0, 1], ["setScissorRect", 0, 0, 64, 64]])
                      for z in (0, 1)]

    def test_sequential_reuse(self):
        self.steps[1]["used"]["unused"] = image(8)
        result = analyze(self.trace, self.proof)
        self.assertEqual(result["sentinelEyes"], 2)
        self.assertEqual(result["frames"][0]["counts"], {"render": 4, "resolves": 2})
        self.assertEqual([e["scenePass"] for e in result["frames"][0]["eyes"]], [0, 2])

    def test_incomplete_data(self):
        for mutate in (lambda: self.trace["missing"].append("group"),
                       lambda: self.frame["eyes"].update(hash=[1, 1]),
                       lambda: self.steps.pop(), lambda: self.steps.pop(2),
                       lambda: self.steps[3]["colors"][0]["view"].update(z=0),
                       lambda: self.steps[1]["used"]["source"].update(id=40),
                       lambda: self.steps[0]["colors"][0]["resolve"].update(fmt="rgba8unorm"),
                       lambda: self.steps[0]["colors"][0]["view"].update(s=1),
                       lambda: self.steps.append(dict(type="copyTextureToTexture", source=image(2)))):
            self.setUp()
            mutate()
            self.assertRaises(ValueError, analyze, self.trace)

    def test_sentinel(self):
        for mutate in (lambda: self.proof[0].update(diff0=1),
                       lambda: self.proof[0].update(diff1=1),
                       lambda: self.proof[0].update(diffClear=1),
                       lambda: self.proof[1].update(z=0),
                       lambda: self.proof[0]["ops"][1].pop(),
                       lambda: self.proof[0]["ops"].append(["setViewport", 0, 0, 32, 64, 0, 1]),
                       lambda: self.trace["fragments"]["a"]["targets"][0].update(blend=True),
                       lambda: self.proof.pop()):
            self.setUp()
            mutate()
            self.assertRaises(ValueError, analyze, self.trace, self.proof)


if __name__ == "__main__":
    unittest.main()
