# Keeping a streamed view intact across a portal

For a scene that returns through a known doorway, use a single ArrivalResidency slot on the scene coordinator. It owns only detachable, stationary decorative nodes from already verified assets. The outgoing level can release its world, navigation state, camera, characters and dynamic jobs. The retained children are outside the scene tree while indoors, so they consume memory but do not draw. Limit their count and profile memory for each content set.

Use a per-world identity that includes your content revision if packs can change while the owner lives. Call all methods on the scene thread. Keep the same world origin and relative transform. Do not transfer nodes that need a particular owner, independent processing, live physics, references to a freed scene or HTTP state.

```gdscript
var slot = preload("res://arrival_residency.gd").new()

func leave_exterior(root, revision, chunks, bands, shared_meshes):
    slot.park(root, revision, chunks, bands, shared_meshes, 4096)
    # The outgoing maps remain with the old scene. Only completed chunks
    # are eligible. Cancel its stream generation and dispose of that scene.

func arrive_exterior(root, revision, chunks, bands, meshes):
    # Supply empty chunk and band maps and the new scene's mesh cache.
    var counts = slot.resume_into(root, revision, chunks, bands, meshes)
    # Validate these counts with the active manifest before declaring
    # residency. The return consumes the slot even if validation fails.
    return counts

func _exit_tree():
    slot.clear()
```

Hold the outgoing snapshot across nested interiors. While indoors, warm missing verified resources for the predicted return camera. On actual arrival, select the current and retained cells again. Reject stale responses. Restore logical weights from the arrival camera for every selected band, including those behind the camera. Remove the age ramp for this covered reconstruction. Keep normal age blending on later mobile cells. Ensure the render queue has completed a populated frame before releasing the transition cover. A timeout for optional content needs a defined fallback.

The slot is renderer independent. It does not choose camera coordinates, schedule verification, drive the UI or decide when the view is ready. A co-located test covers eviction limits, stale identities, ownership, repeated consumption and cleanup. Copy both GDScript files into a clean test project and run Godot with `--headless --path PROJECT --script res://test_arrival_residency.gd`. Only the reusable slot is required by an application.
