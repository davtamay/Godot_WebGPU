"""CPU-only semantics and rejection checks for the optional exporter."""
import json
import unittest
import single_lightmap as sl


def fixture():
    declarations = [f'@group(1u) @binding({704+i}u) var v_{i} : texture_2d_array<f32>;' for i in range(16)]
    source = ['@id(3) override sc_emulate_point_size : bool = false;',
              'fn v_138(index : ptr<function, u32>) -> u32 { return *(index); }',
              'param_20 = (instances.rows[(v_41(&(param_19)) + 3u)].z & 65535u);',
              ' ofs = v_138(&(param_20));']
    for i in range(30,40):
        source += [f'let v_{i} = ofs;', f'switch(v_{i}) {{', 'default: { z = use(v_0); }']
        source += [f'case {j}u: {{ z = use(v_{j}); }}' for j in range(16)]
        source.append('}')
    code = '\n'.join(declarations+source)
    frag = {'entryPoint':'main','module':0,'constants':{'3':0}}
    return {'header':{'version':1},'v':1,'modules':[code],'rows':[{'d':{'fragment':frag},'stages':{}}],'trim':[]}


class CheckLightmaps(unittest.TestCase):
    def test_preserves_original(self):
        original = fixture()
        out = sl.specialize_group(original,[0])
        self.assertEqual(original,fixture())
        self.assertEqual(out['modules'],original['modules'])
        self.assertEqual(out['rows'][0]['d'],original['rows'][0]['d'])
        self.assertEqual(out['trim'][0].count('use(v_0)'),10)
        self.assertNotIn('switch(',out['trim'][0])

    def test_rejects_edited_program(self):
        for a,b in [('65535u','255u'),('binding(712u)','binding(713u)'),('return *(index)','return 1u'),
                    ('case 0u','case 16u'),('use(v_1)','use(v_0)'),('default:','case 0u:'),('false','true')]:
            x = fixture()
            x['modules'][0] = x['modules'][0].replace(a,b)
            with self.assertRaises(ValueError,msg=a):
                sl.specialize_group(x,[0])

    def test_invalid_selection(self):
        for ids in ([],[0,0],[-1],[1],[False]):
            with self.assertRaises(ValueError):
                sl.specialize_group(fixture(),ids)
        with self.assertRaises(ValueError):
            sl.specialize_group(sl.specialize_group(fixture(),[0]),[0])
        with self.assertRaises(ValueError):
            sl.install_group('',json.dumps(fixture()).encode(),[0],'x'*64)

    def test_variant_constant(self):
        x = fixture()
        x['rows'][0]['d']['fragment']['constants']['3'] = 1
        with self.assertRaises(ValueError):
            sl.specialize_group(x,[0])


if __name__ == '__main__':
    unittest.main()
