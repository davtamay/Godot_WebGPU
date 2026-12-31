# Native prefix selection for direct 3D MultiMesh draws

Use this optional provider for immutable, unshadowed opaque or cutout geometry in a single tracked camera. Each group keeps its original mesh, index bands and placement count. Before a direct draw, an object wholly beyond a frustum plane cannot contribute pixels. The selector reduces visible_instance_count only when all records from a given row to the end of the group meet that condition. This can reduce vertex work without issuing a compute dispatch, splitting the draw or rewriting transforms during play. It still has a CPU and browser-bridge cost. Measure startup, frame intervals, GPU timings and camera transitions before deciding whether to enable it.

## Supported geometry

The application must explicitly qualify a group before registration.

- Use direct, transform-only 3D MultiMeshes with immutable per-row transforms, ordinary depth writing and no visibility fades. Exclude indirect commands, custom data, instance ID semantics, displacement outside the supplied bounds, transparent sorting, runtime animation and motion-vector consumers.
- Use world-space transforms with a static identity host. Exclude shadows, reflections, GI and other views that need the same objects. The default guard restores all draw counts for immersive and unsupported views.
- Preserve the same native bounds used for LOD selection. Assign the complete buffer once. Avoid CPU transform caches that derive a new AABB from the current count. If needed, pin the original full AABB before changing counts.
- Keep all original data available for unsupported clients and setup failures. Full direct restoration restores counts. It retains the installed transform order.

The sorter adds a 3 cm guard to each transformed mesh AABB. Overlapping boxes keep their original relative order. A reverse topological sort can place disjoint boxes in another order. The Z and X sort heuristic favors a path looking toward negative Z, but it never determines visibility. At render time the current camera supplies six normalized outward Godot planes. Every skipped AABB must lie outside one plane by another 37.5 cm. The scan stops at the first potentially visible row. At least one row remains, allowing native group culling to handle a fully rejected batch.

## Export options

Import provider.py from this directory. Emit script() into the application's existing same-origin browser script and insert selector() into a Godot field controller. The latter returns the inner class CountSelector. Alternatively, use selector.gd directly through its CountSelector class. A caller should keep the browser factory and its state local to the owned field.

For dynamic registration, create one browser godotNativePrefix() object and pass it to CountSelector.new(). Before assigning the MultiMesh buffer, use the packed transform rows returned by register(mm, rows). Eligible groups have four to 512 instances. The browser receives the final transforms after all terrain adjustments. This variant makes one setup exchange per group.

For an authored transform page, the bulk path uses one page exchange. Build a PagePlan from verified page bytes. Call add() once per participating segment in registration order:

```python
from provider import PagePlan, script, selector

plan = PagePlan(original_page)
for cell in approved_cells:
    plan.add(cell.key, cell.byte_offset, cell.original_rows, cell.final_rows,
             cell.local_center_and_half_size, cell.excluded_rows)
browser_source = script(plan.finish())
godot_source = selector(bulk=True)
```

The supported page format has 3D integer keys and packed float32 arrays with 12 values per row. Supply the byte offset of the first transform and a six-value local center/half-size tuple. A compiled segment supports four to 255 input rows and at least four retained rows. Adjusted transforms may change X/Y translation only. Retained rows cannot cross an omitted row, so masks keep their exact slots. The compiler rejects overlapping page ranges, inconsistent mesh bounds, unsupported edits and misplaced transform bytes.

Call stage(verifiedPage) on the browser provider before transferring the result to Godot. It builds a separate page. If staging returns null, use the original and disable the selector. Then register only the participating groups in the same order as the compiler, after applying the same adjustments and exclusions. The bulk class registers counts without reordering a second time. Bind the plan and adjustments to the exact deployment manifest. The word checksum catches accidental mismatch. Keep independent content verification on the original page.

## Frame contract

1. Call update(camera) after movement while the geometry and camera contract holds. Otherwise call direct().
2. Before rendering, call check(fieldRoot) through RenderingServer.frame_pre_draw. A camera change, projection change, late transform, XR switch or host displacement restores direct counts. Disconnect the signal and call direct() when parking or freeing the field.
3. Record provider.stats. Confirm the expected groups and rows, rising frames and guards, and no late-camera events before trusting a performance run. Monitor changes and fallbacks. A static page hash or render count alone does not prove the selector executed.

The provider emits JSON arrays of ascending slot/count integer pairs with -1 for full restoration. The default GDScript validates the entire canonical record before any renderer mutation, including unique slots, integer types, valid ranges and strict ordering. Invalid records disable selection and restore direct counts. The application can preserve a pinned earlier export separately when reproducing previous device timings.

## CPU tests

Run `python -B test_provider.py` here with NumPy and Node available. It checks both browser paths, mismatched pages, overlapping ordering constraints, adjustments and 300 synthetic planes per path. Place selector.gd and test_guard.gd beside each other in a temporary Godot project and run `godot --headless --path . --script test_guard.gd`. The native tests cover late rotation, FOV changes, camera identity, host displacement, missing cameras, restoration and malformed result arrays. The fixture tests run without a display, GPU or network.

The independent M683 application replay checked 250 groups and 9,123 placements at 1,151 poses. Its coverage oracle used all transformed corners and checked that the skipped suffix stayed beyond the guard. The 60–90 m approach model predicted about 6.7% fewer enrolled fern rows and 7.8% fewer sedge rows. These are affected placement counts from modeled frusta. They do not establish phone or headset speed or pixel identity.
