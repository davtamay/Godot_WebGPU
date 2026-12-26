# MetaHuman benchmark

One MetaHuman, the same model, textures and lights in every engine, on a phone. What it
is for, how to run it, results and lessons: `docs/webgpu-metahuman-benchmark.md`.

| | |
|---|---|
| `godot/` | The scene, materials and the scripts that measure. `speed_test.gd` runs from the page's button and compares the picture with one part changed at a time; `mat/test/` has the looks it compares with |
| `playcanvas/` | The same scene for PlayCanvas |
| `page.template.html`, `pack-page.py` | The web page around a split engine |
| `stubble.py` | Paints a day's beard into the skin textures |
| `curvature.py` | Adds the vertex color `skin.gdshader` needs |
| `rim_shadow.py` | Then puts the shadow of the light behind him into its green |
| `hollows.py` | Then puts how open the skin is into its blue. Without it the skin stays dark |
| `neck_inset.py` | Then marks jaw and neck in its alpha, which lie under the skin in the shadow map. Without it strips of shadow slide over the neck |
| `neck_smooth.py` | Smooths the normal map on the neck, where it is stretched |
| `playcanvas_model.py` | Makes PlayCanvas's `character.bin`, skin and eyes from the finished Godot project |
| `results.json` | Every published number, with what was in the browser's cache |

**The character is not here.** He was made with Epic's MetaHuman Creator, and its preset
face, hair and clothes may not be handed on as files in a public repository. Never commit
`coolguy.glb`, `character.bin` or anything from `tex/`. Add your own character under those
names; the materials show which textures they expect.
