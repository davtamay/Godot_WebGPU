# Give the first scene compiler priority

Hosts can set window.__godotPrioritizeFirstFrame = true before startup. The default path is unchanged when absent.

On a flat screen, after a speculative group has passed the identity and offscreen checks, the first hint can wait while the starting renderer still has work behind the Godot cover. Download, digest verification and descriptor parsing can overlap startup. Only work on the optional group waits. Completion of initial compiles, removal of the cover, cancellation, a direct request for this group or a 2.4 second limit releases the wait. Subsequent groups run normally. This applies to both matched canvases and verified offscreen-only groups. It never authorizes unverified groups, changes the number of required descriptors or marks the scene ready. A host with its own covered desktop scheduling or immersive mode keeps its existing path.

Inspect window.__godotRenderGroupStats.firstFrameYield and issued. Record first presentation, response, movement intervals for at least the first ten seconds and time until the next scene is ready. The work still runs. Delaying too much can affect early movement. For a control omit the opt-in. Always use the same pack, presentation settings and input timing. Run node --test test-prepared-groups.mjs from this directory.
