---
name: metahuman-to-godot
description: Create or restyle MetaHuman actors for the local VIX Godot WebGPU project from Unreal 5.9 Creator presets or an optional portrait. Use for photo-guided characters, varied bodies, fitted hairstyles, costumes, compact skinned head conversion, or validating a moving cast in a forest with wind.
---

# MetaHuman to Godot

Use the isolated authoring project on the authoring workstation. Keep the original Unreal project, base GLB, hosted demo and trained release packs intact. Create a fresh job for each actor. The source project, installed editor, local grooms and engine build are required. Read [the workshop notes](references/workshop.md) for their exact paths, validation and recovery.

## Plan the silhouette first

For an ensemble, choose clearly different stature, shoulder width, torso depth, leg length, stance and outline. Compare the characters at a fixed camera scale, then moving at gameplay distance. A face swap or shirt tint alone fails this goal. Use the following tested starting points. The face preset and role can be chosen independently.

| Role for -Look | Creator starting face | Shape and costume |
|---|---|---|
| Nessa | Ada | Short scout with a short stride, hair buns, scarf and satchel |
| Hale | Bruce | Tall, broad guard with layered shoulder plates and high boots |
| Aster | Zuri | Long-legged archer with full curls and quiver |
| Galen | Walter | Stooped older traveler with a round waist, receding hair and pack |
| Iris | Aoi | Slight, hooded traveler with bangs and long tunic |
| Ellis | Isaiah | Tall, lean hunter with close curls and one armored shoulder |
| Maris | Etta | Shorter, fuller merchant with a bob and apron |
| Fenn | Mateo | Medium build with layered hair, cross straps and bedroll |

## Create

Use PowerShell 7 and a new name. Set the workspace to the matching installation. The launcher reserves the GPU, opens Creator, exports the local preview, validates the donor, stages an actor and fits the selected groom. Omit -Photo for an authored preset. Include -Look for the clothed, proportioned cast version. The standalone actor.tscn uses the original carrier before styling.

```powershell
$kit="$HOME/.codex/skills/metahuman-to-godot"
$work="C:/path/to/workspace"
pwsh -NoProfile -File "$kit/scripts/run.ps1" -Name Alder01 -Preset Zuri -Look Aster -Photo "C:/path/to/reference.png" -Workspace $work
```

For a picture, use a supplied, authorized single frontal adult portrait with level eyes, an unobstructed jaw, neutral expression and closed mouth. Keep the reference and job data local. The photo guides small feature changes. Explain that skin textures, hairstyle, body and wardrobe come from the chosen design. Do not promise exact identity, facial animation or cloud-assembled Creator quality. If no portrait was supplied for a workflow test, use the locally rendered fictional fixture and identify it as such. For a specific person's likeness, request the reference when missing.

## Verify and deliver

Inspect the job receipt, fitted role and conversion report. Render the compact role in the real eight-person scene with a fresh tag. Compare it to the unmodified lineup. Check hairline, neck, ear coverage, hands, feet and garment motion. Keep overlays separate and report the old role replaced. A styled job overrides one role without changing the master roster. Do not stack two complete roster scripts.

```powershell
Set-Location $work
python -B lineup730/render.py --pck stress730/game730ensembleb/index.pck --overlay mh730/jobs/Alder01/styled --count 8 --tag Alder01
```

Supply previews and local output paths. Distinguish desktop rendering from WebGPU or physical-device measurements. Package only runtime content when a build is requested. Keep portraits, recipes, source assets and editor data out of the hosted files.
