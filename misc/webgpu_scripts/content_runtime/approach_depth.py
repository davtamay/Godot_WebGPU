"""Build the optional offscreen approach table of a WebGPU render group."""
import copy
import json


def depth_table(descriptors):
    """Accept raw explicit descriptors captured from the matching export.

    Layouts are arrays of bind-group entry lists. Stage modules carry their
    original WGSL text. Never broaden the set of accepted render targets.
    """
    table = {"modules": [], "layouts": [], "trim": [], "rows": []}
    seen = set()

    def intern(field, value):
        items = table[field]
        if value not in items:
            items.append(value)
        return items.index(value)

    for raw in descriptors:
        desc = copy.deepcopy(raw)
        if not isinstance(desc, dict) or set(desc) - {
            "layout", "vertex", "fragment", "multisample", "primitive", "depthStencil", "label"
        }:
            raise ValueError("Expected render pipeline")
        desc.pop("label", None)
        if desc.get("depthStencil", {}).get("format") not in (
            "depth16unorm", "depth24plus", "depth24plus-stencil8", "depth32float", "depth32float-stencil8"
        ) or desc.get("fragment", {}).get("targets", []) != []:
            raise ValueError("Expected a depth-only pass")
        layouts = desc.get("layout")
        if not isinstance(layouts, list) or len(layouts) > 8 or not all(
            isinstance(group, list) and len(group) <= 128 and all(isinstance(entry, dict) for entry in group)
            for group in layouts
        ):
            raise ValueError("Expected an explicit pipeline layout")
        desc["layout"] = intern("layouts", layouts)
        for key in ("vertex", "fragment"):
            if key == "fragment" and key not in desc:
                continue
            stage = desc.get(key, {})
            if not isinstance(stage.get("module"), str) or not stage["module"] or not stage.get("entryPoint"):
                raise ValueError("Missing shader source or entry point")
            stage["module"] = intern("modules", stage["module"])
        identity = json.dumps(desc, sort_keys=True, allow_nan=False)
        if identity not in seen:
            seen.add(identity)
            table["rows"].append({"d": desc, "stages": {}})
        if len(table["layouts"]) > 16 or len(table["modules"]) > 32:
            raise ValueError("Too many approach layouts or modules")
        if len(seen) > 24:
            raise ValueError("Too many approach pipelines")
    if not seen or len(json.dumps(table, ensure_ascii=False).encode()) > 1048576:
        raise ValueError("Empty or oversized approach table")
    return table
