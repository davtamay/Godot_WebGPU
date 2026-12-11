"""Derive bounded laboratory findings without changing raw capture validity."""
import hashlib
import json
import statistics
from datetime import datetime, timezone
from pathlib import Path

root = Path(__file__).parent
repo = Path('C:/ws/xr/engine/Godot_WebGPU')
folder = json.loads((root / 'pass-cost-latest.json').read_text())['directory']
assert Path(folder).name == folder
report_path = root / folder / 'report.json'
r = json.loads(report_path.read_text())
summary = json.loads(report_path.with_name('report-summary.json').read_text())
comparison = json.loads((root / 'comparison.json').read_text())
profile_path = repo / 'misc/webgpu_scripts/profile-render-passes.mjs'
profile_source = profile_path.read_text()
sha = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()
now = datetime.now(timezone.utc).isoformat()
passes = r['route']['passes']
results = passes['results']
labels = ['route-2000', 'route-6500', 'route-8200', 'route-9800']
included = [s for s in results if s['label'] in labels]
first_touch = min(e['at'] for e in r['route']['inputs'])
next_batch = min(s['at'] for s in results if s['label'] == 'route-13000')

# The next successful capture cannot start until the previous batch has fully
# read back. Its first encoder timestamp is a conservative completion bound.
# The report's sample `at` field by itself is NOT a GPU completion timestamp.
assert "if (report.remaining || report.inFlight) throw new Error('Previous capture is still pending')" in profile_source
assert len(included) == 16 and all(sum(s['label'] == label for s in included) == 4 for label in labels)
assert len(results) == 28 and all(s['status'] == 'complete' for s in results)
assert len({s['encoder'] for s in results}) == 28
assert all(s['at'] < next_batch < first_touch for s in included)
assert not r['passed'] and 'pointerdown' in r['failure']
assert r['route']['inputs'] == [{'type': 'pointerdown', 'at': first_touch}]
assert not r['errors'] and not passes['errors'] and not r['route']['visibility']
assert not r['route']['hidden'] and passes['inFlight'] == 0 and passes['remaining'] == 0
assert not any(passes['skipped'].values())
assert r['layout']['canvas'] == [1614, 538]
assert r['metadata']['quality'] == 'high' and r['metadata']['msaa'] == 4
assert r['metadata']['profile']['multiplier'] == 4 and r['native_identity'] == 'references-v2'
assert r['device']['original_settings'] == r['device']['after_settings']
assert not r['device']['cleanup_errors'] and not r['device']['display_settings_changed']
assert all(r[k]['thermal_status'] == 0 and not r[k]['charging'] for k in ['before', 'after'])
assert all(s['content_wait_seconds'] == 0 for s in r['status'])

validation = {
    'updated_at': now,
    'raw_report': str(report_path), 'raw_report_sha256': sha(report_path),
    'full_capture_passed': r['passed'],
    'full_capture_failure': 'One trusted pointerdown late in the extraction hold; whole route remains invalid as an untouched run.',
    'subset_valid_for_pass_cost_diagnosis': True,
    'selection': 'Post-capture temporal exclusion: include every sample in the forest and laboratory batches (2, 6.5, 8.2, 9.8 seconds), regardless of its measured cost. Exclude all later batches from the main finding.',
    'labels': labels, 'sample_count': len(included),
    'excluded_labels': sorted({s['label'] for s in results} - set(labels)),
    'first_trusted_input_browser_ms': first_touch,
    'included_encoder_start_range_browser_ms': [min(s['at'] for s in included), max(s['at'] for s in included)],
    'included_readbacks_completed_before_browser_ms': next_batch,
    'completion_margin_before_input_ms': first_touch - next_batch,
    'completion_bound_proof': 'capture() refuses a new batch while remaining or inFlight is nonzero. Successful route-13000 allocation proves every earlier batch finished its readback before this allocation; this is over 12 seconds before the trusted pointerdown. Sample at values are encoder allocation times, not completion times.',
    'profiler_source': str(profile_path), 'profiler_source_sha256': sha(profile_path),
    'gpu_or_runtime_errors': [], 'visibility_changes': [], 'content_wait_seconds': 0,
    'before': r['before'], 'after': r['after'],
    'settings_preserved': True, 'cleanup_errors': [],
    'limitation': 'Only 4 sampled encoders per location in one diagnostic run, with timestamp/readback overhead. Not an untouched whole-route acceptance test or a performance A/B.',
}
(root / folder / 'sample-validation.json').write_text(json.dumps(validation, indent=2))

measurements = []
metadata = []
for label in labels:
    phase = summary['phases'][label]
    group = [s for s in included if s['label'] == label]
    opaque = []
    for s in group:
        hdr = [row for row in s['rows'] if row['colors'] and row['colors'][0]['view']['texture']['format'] == 'rgba16float' and row['colors'][0]['loadOp'] == 'clear']
        assert len(hdr) == 1
        row = hdr[0]
        assert not row['bundles']
        assert row['colors'][0]['view']['texture']['samples'] == 4
        assert row['depth']['view']['texture']['samples'] == 4
        # Scene depth-equal draws plus a single fullscreen sky triangle.
        assert all(p['pipeline']['depthStencil']['depthCompare'] == 'equal' for p in row['pipelines'][:-1])
        sky = row['pipelines'][-1]
        assert sky['draws'] == 1 and sky['elements'] == 3 and sky['pipeline']['id'] == 2
        assert sky['pipeline']['depthStencil']['depthCompare'] == 'greater-equal'
        opaque.append(row)
    measurements.append({
        'label': label, 'samples': len(group),
        'render_pass_total_median_ms': phase['total_render_gpu_ms']['median_ms'],
        'render_pass_total_min_ms': phase['total_render_gpu_ms']['min_ms'],
        'render_pass_total_max_ms': phase['total_render_gpu_ms']['max_ms'],
        'opaque_and_sky_median_ms': phase['categories']['opaque_and_sky']['median_ms'],
        'shadow_maps_median_ms': statistics.median(s['totals']['directional_shadow'] + s['totals']['spot_shadow'] for s in phase['samples']),
        'depth_normal_prepass_median_ms': phase['categories']['depth_normal_prepass']['median_ms'],
        'opaque_and_sky_draws_median': statistics.median(row['draws'] for row in opaque),
        'opaque_and_sky_index_or_vertex_elements_median': statistics.median(row['elements'] for row in opaque),
    })
    metadata.append({
        'label': label, 'pass_index': opaque[0]['index'],
        'color': '1614x538 rgba16float, 4 samples, clear/store',
        'depth': '1614x538 depth24plus-stencil8, 4 samples, load',
        'pipeline_ids': sorted({p['pipeline']['id'] for row in opaque for p in row['pipelines']}),
        'pipeline_specializations': sorted({json.dumps(p['pipeline']['fragmentConstants'], sort_keys=True) for row in opaque for p in row['pipelines']}),
    })
base = measurements[0]
for m in measurements[1:]:
    m['opaque_and_sky_share_of_render_pass_increase'] = (m['opaque_and_sky_median_ms'] - base['opaque_and_sky_median_ms']) / (m['render_pass_total_median_ms'] - base['render_pass_total_median_ms'])
assert len({tuple(m['pipeline_ids']) for m in metadata}) == 1
assert len({tuple(m['pipeline_specializations']) for m in metadata}) == 1

findings = {
    'updated_at': now,
    'status': 'Matched engine comparison and S25 pass-cost localization completed; laboratory stutter fix not yet validated.',
    'cause_status': 'Measured laboratory rendering pressure is concentrated in the existing merged Forward+ opaque/sky pass, with secondary shadow-map cost. The cache-lifetime correction does not remove the laboratory cadence problem. Pass timing identifies the dominant GPU path, but does not isolate a shader instruction, hardware-clock effect, or the exact queue/presentation mechanism behind every 67 ms gap. The occasional 133 ms GPU-service CPU outlier remains separate and unresolved.',
    'paired_comparison': [{
        'engine': e['engine'], 'laboratory_presentation_median_ms': e['laboratory']['presentation_ms']['median'],
        'laboratory_presentation_p95_ms': e['laboratory']['presentation_ms']['p95'],
        'laboratory_gaps_over_50_ms': e['laboratory']['over_50_ms'],
    } for e in comparison['results']],
    'pass_cost_measurements': measurements,
    'pass_identity_evidence': metadata,
    'interpretation': [
        'Forest render passes total about 8.26 ms; laboratory medians rise to 15.60-17.37 ms. These sums exclude compute, copies, and gaps between passes and are not displayed frame times.',
        'The combined opaque/sky pass rises from about 4.00 ms to 8.59-10.06 ms and accounts for roughly 62-67% of the increase in median render-pass cost. Shadow maps rise from about 1.84 ms to 3.54-3.87 ms.',
        'At 6.5 and 8.2 seconds, opaque/sky draw counts and geometry element counts are below the forest sample while pass time more than doubles. All sampled locations use the same pipeline IDs and specialization constants. A larger draw count or a newly selected pipeline is not sufficient to explain the measured increase.',
        'The loaded scene is ready and content waits remain zero; this diagnostic does not show a streaming wait causing the laboratory slowdown.',
        'Optimize and measure the Forward+ opaque/sky GPU path next. Fragment lighting/shadow sampling is a plausible target, but per-pass data does not yet distinguish it from sky, bandwidth, hardware clock changes, or other costs inside that pass.',
    ],
    'engine_source_targets': [
        {'path': str(repo / 'servers/rendering/renderer_rd/forward_clustered/render_forward_clustered.cpp'), 'line': 2323, 'role': 'Android opaque/sky merge and pass creation; scene draws at 2364, sky at 2366.'},
        {'path': str(repo / 'servers/rendering/renderer_rd/shaders/forward_clustered/scene_forward_clustered.glsl'), 'line': 2858, 'role': 'Clustered spot-light iteration inside the scene fragment shader; a candidate for finer attribution, not a proven defect.'},
        {'path': str(repo / 'servers/rendering/renderer_rd/shaders/scene_forward_lights_inc.glsl'), 'line': 803, 'role': 'Spot attenuation, shadow sampling, and lighting; already guards shadow work by attenuation.'},
    ],
    'sample_validation': validation,
    'limitations': comparison['limits'] + [
        'The physical pass probe uses the candidate only and ran cooler than the earlier engine pair. Do not infer an A/B speedup from these pass costs.',
        'Thermal status 0 at both endpoints does not freeze GPU clocks. The pass probe does not record a validated per-sample GPU frequency.',
        'Whole route remains failed due to late manual input. All 16 forest/laboratory samples are a separately justified pre-input subset.',
        'Opaque and sky share one pass and one timestamp interval. Do not relabel the measured interval as isolated lighting or shadow-sampling time.',
        'No native engine fix was implemented in this checkpoint. The previous cache fix remains a separate correctness/performance change.',
    ],
    'next': 'Attribute the combined opaque/sky interval at a fixed laboratory view while preserving output, and include compute plus submission/completion timing to relate GPU workload to presentation gaps. Then implement and A/B-test a generic engine optimization in the measured path. Retain the distinct 133 ms GPU-service CPU outlier as an unresolved investigation; do not claim it fixed from one disappearance.',
    'capture_finished': True, 'phone_released_to_user': True,
    'phone_settings_changed': False, 'native_code_changed_this_checkpoint': False,
}
(root / 'findings.json').write_text(json.dumps(findings, indent=2))
connectivity = json.loads((root / 'connectivity.json').read_text())
connectivity.update(updated_at=now, pass_capture_finished=True, pass_capture_full_route_passed=False,
                    laboratory_subset_valid=True, phone_released_to_user=True,
                    next='Phone capture completed; findings and checkpoint saved locally.')
(root / 'connectivity.json').write_text(json.dumps(connectivity, indent=2))
progress = json.loads((root / 'progress.json').read_text())
progress.update(updated_at=now, status=findings['status'], next=findings['next'],
                pass_cost_report=str(report_path), sample_validation=str(root / folder / 'sample-validation.json'))
progress['capture_changes'] = [x for x in progress['capture_changes'] if 'Require thermal status' not in x]
progress['capture_changes'].append('Both completed v2 comparisons used <=35.5 C before load, <=36.5 C before route, thermal status 0, unplugged. The physical pass probe started at 32.2 C and finished at 34.6 C, thermal status 0 at both endpoints.')
(root / 'progress.json').write_text(json.dumps(progress, indent=2))
print(json.dumps({'status': findings['status'], 'measurements': measurements,
                  'laboratory_subset_valid': True, 'full_route_passed': r['passed'],
                  'margin_before_touch_ms': first_touch - next_batch}))
