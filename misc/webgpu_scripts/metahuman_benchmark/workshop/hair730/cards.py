import unreal as u
from pathlib import Path
import json
import os
root=Path(os.environ['MH_WORKSPACE'])/'hair730/raw'
root.mkdir(parents=True,exist_ok=False)
styles=['Hair_S_AfroFade','Hair_S_SlickBack','Hair_S_RecedeMessy','Hair_M_BobStraight','Hair_S_UpdoBuns','Hair_L_AfroCurly','Hair_M_Layered','Hair_M_BobCurly','Hair_M_BobBangs','Hair_S_SweptUp']
p='/MetaHumanCharacter/Optional/Grooms/GroomAssets/Hair'
opts=u.GLTFExportOptions()
opts.bake_material_inputs=u.GLTFMaterialBakeMode.DISABLED
opts.texture_image_format=u.GLTFTextureImageFormat.NONE
opts.export_vertex_colors=True
opts.export_morph_targets=False
opts.default_level_of_detail=0
r={}
for n in styles:
    path=p+'/'+n+'/'+n
    try:
        card=u.EditorAssetLibrary.load_asset(path+'_CardsMesh_Group0_LOD1')
        attr=u.EditorAssetLibrary.load_asset(path+'_CardsAtlas_Attribute')
        if not card or not attr:raise RuntimeError('missing card or atlas')
        glb=root/(n+'.glb')
        png=root/(n+'.png')
        u.GLTFExporter.export_to_gltf(card,str(glb),opts,set())
        task=u.AssetExportTask()
        task.object=attr
        task.filename=str(png)
        task.automated=True
        task.prompt=False
        task.replace_identical=True
        task.exporter=u.TextureExporterPNG()
        u.Exporter.run_asset_export_task(task)
        r[n]=dict(mesh=glb.stat().st_size,map=png.stat().st_size,path=path)
        u.log('HAIR730 '+n+' OK')
    except Exception as e:
        r[n]={'error':str(e)}
        u.log_warning('HAIR730 '+n+str(e))
    (root/'receipt.json').write_text(json.dumps(r,indent=1))
