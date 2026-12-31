// Load before the host normalizes search parameters. Diagnostic opt-in only.
window.requestGodotFieldCompaction = (() => {
    try {
        const args = new URLSearchParams(location.search);
        return args.getAll("fieldcompact").length === 1 && args.get("fieldcompact") === "1"
            && !!navigator.gpu && navigator.userAgentData?.mobile === false
            && navigator.maxTouchPoints === 0 && matchMedia("(hover: hover) and (pointer: fine)").matches
            && !window.__godotXRSession && !window.xrInVR;
    } catch {
        return false;
    }
})();
