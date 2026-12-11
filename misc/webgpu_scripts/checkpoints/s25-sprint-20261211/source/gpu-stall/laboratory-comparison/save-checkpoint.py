import json,hashlib,subprocess,zipfile
from datetime import datetime,timezone
from pathlib import Path
root=Path(__file__).parent;work=root.parent.parent;repo=Path('C:/ws/xr/engine/Godot_WebGPU')
sha=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()
comparison=json.loads((root/'comparison.json').read_text())
pass_pointer=root/'pass-cost-latest.json'
pass_folder=json.loads(pass_pointer.read_text())['directory'] if pass_pointer.exists() else 'pass-cost'
assert Path(pass_folder).name==pass_folder
pass_path=root/pass_folder/'report.json'
pass_report=json.loads(pass_path.read_text()) if pass_path.exists() else None
files=[root.parent/'capture-commands.mjs',root/'probe-passes.mjs',root/'capture-pass-cost.mjs',root/'analyze-phases.py',root/'summarize-passes.py',root/'compare.py',root/'save-checkpoint.py',root/'original-v2-config.json',root/'cache-fixed-v2-config.json',root/'gpu-work.pbtx']
files += [root/'analyze-laboratory-findings.py',root/'pass-cost-v2-config.json',root.parent/'android-browser-session.mjs',root.parent/'owned-tab-cdp.mjs',repo/'misc/webgpu_scripts/profile-render-passes.mjs',repo/'misc/webgpu_scripts/keyboard-route.mjs']
assert len({p.name for p in files})==len(files), 'Archive filenames must be unique'
with zipfile.ZipFile(root/'capture-source.zip','w',zipfile.ZIP_DEFLATED) as z:
 for p in files:z.write(p,p.name)
out={'updated_at':datetime.now(timezone.utc).isoformat(),'status':comparison['status'],
 'request':'Compare original and cache-fixed engines on the same laboratory/extraction route, find the engine-level laboratory stutter cause, save another checkpoint.',
 'branch':subprocess.check_output(['git','branch','--show-current'],cwd=repo,text=True).strip(),
 'base':subprocess.check_output(['git','rev-parse','HEAD'],cwd=repo,text=True).strip(),
 'native_code_changed_this_checkpoint':False,'committed':False,'pushed':False,
 'prior_checkpoint':str(root.parent/'checkpoint.json'),'comparison':comparison,
 'runtime_preflight':json.loads((root/'runtime-preflight.json').read_text()),
 'capture_fix':'Snapshot and validate the route, stop Perfetto, close only the owned game tab, then download the trace. This prevents continued game rendering during transfer. Verified in both completed runs. Battery/thermal snapshot consolidated to one ADB call.',
 'excluded_attempt':'original/report.json: pre-load cooling deadline expired; no timed route collected. Charging resumed while waiting, then user unplugged. Old 33.5 C gate and failure are retained. Both v2 runs used equal revised limits declared before measurements (35.5 C before load, 36.5 C before route, thermal 0).',
 'validation':['Both v2 captures passed route, no manual input, quality, visibility, content-wait and GPU/runtime error checks','Both traces have zero reported data loss','Native candidate identity references-v2 verified','Original and candidate runtime cache manifests verified','Original orientation settings verified after both runs; cleanup errors empty','Desktop render-pass probe passed with 28 completed timestamp samples','Capture runner JavaScript syntax passed'],
 'source_snapshot':{'path':str(root/'capture-source.zip'),'sha256':sha(root/'capture-source.zip')},
 'desktop_pass_probe':str(root/'desktop-passes.json'),
 'pass_cost_capture':{'path':str(pass_path),'passed':pass_report.get('passed'),'failure':pass_report.get('failure')} if pass_report else None,
 'cause_status':'Cache invalidation is not sufficient to explain the laboratory cadence. Precise expensive render passes still need physical in-pass timestamps; the general GPU-work trace category emitted none. The original 133 ms exit GPU-service CPU outlier remains a separate unresolved mechanism.',
 'next':'Complete the prepared sampled S25 render-pass diagnostic when the user is ready, then target the measured engine rendering path. Do not claim a validated laboratory stutter fix or a repeatable whole-route speedup from this single pair.',
 'phone_settings_changed':False,'server_unchanged':True}
if (root/pass_folder/'report-summary.json').exists():out['pass_cost_summary']=json.loads((root/pass_folder/'report-summary.json').read_text())
if (root/'connectivity.json').exists():out['latest_connectivity']=json.loads((root/'connectivity.json').read_text())
if (root/'findings.json').exists():
 out['findings']=json.loads((root/'findings.json').read_text())
 out['status']=out['findings']['status'];out['cause_status']=out['findings']['cause_status'];out['next']=out['findings']['next']
 out['validation'] += ['S25 render-pass probe collected 28 complete samples with no GPU/runtime errors; whole route remains failed due to one late trusted touch', 'All 16 forest/laboratory samples completed readback more than 12 seconds before the trusted touch; separately validated temporal subset', 'Pass identity checked against attachment metadata, pipeline depth modes, fullscreen sky draw and engine source', 'S25 probe orientation/settings preserved, cleanup errors empty, unplugged and thermal status 0 at both endpoints']
 out['phone_released_to_user']=True
 artifacts=[root/'findings.json',pass_path,root/pass_folder/'report-summary.json',root/pass_folder/'sample-validation.json']
 out['analysis_artifacts']=[{'path':str(p),'bytes':p.stat().st_size,'sha256':sha(p)} for p in artifacts]
 out['analysis_source_files']=[{'path':str(p),'sha256':sha(p)} for p in files]
(root/'checkpoint.json').write_text(json.dumps(out,indent=2))
main_path=work/'checkpoint.json';main=json.loads(main_path.read_text());main.update(updated_at=out['updated_at'],latest_laboratory_checkpoint=str(root/'checkpoint.json'),laboratory_status=out['status'],laboratory_cause_status=out['cause_status'])
main['pending']=[out['next'],'Manual fullscreen confirmation remains a separate viewport-changing test']
main_path.write_text(json.dumps(main,indent=2))
print(json.dumps({'checkpoint':str(root/'checkpoint.json'),'status':out['status'],'cause_status':out['cause_status']}))
