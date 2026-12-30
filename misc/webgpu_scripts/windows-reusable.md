# Godot WebGPU for Windows x64

Private development build. See BUILD.txt for the exact revision. Keep this folder together in a writable location. Start **godot.windows.editor.x86_64.exe**. The _sc_ marker keeps editor data beside it. This build includes Tint for shader baking, plus tint-trim and spirv-opt for recorded pipelines. Existing GODOT_TINT_PATH and GODOT_WEBGPU_TRIM_TOOLS overrides take priority.

1. Import a project copy or create a new project using the Mobile renderer. Set the Web rendering method to mobile and the Web rendering device driver to webgpu.
2. Add a Web export preset. Enable WebGPU, Shader Baker and thread support. Keep Extensions Support off. Export **Release**. The matching template is in the version folder under editor_data/export_templates as web_release.zip. Clear a stale custom template path or select this ZIP explicitly. Web debug, extension and other platform templates are separate builds.
3. Follow the [project setup and capture guide](misc/webgpu_scripts/REUSABLE-WEBGPU.md) to enable startup and delivery options individually. Use an empty output directory and serve all files over HTTPS or localhost with the required cross-origin isolation headers.
4. For larger levels run `python -B misc/webgpu_scripts/install-world-stream.py "C:/path/to/project"` from this folder. See [World Streaming](misc/webgpu_scripts/world_stream_addon/README.md) for baking, gate hints and actor lighting. Use Python 3.9+ for the add-on. Advanced content partitioning needs Python Brotli. Automated browser capture needs Node and Playwright.

Keep project-specific scenes, input, art, performance profiles, recordings and staging data in their own project workspace. See [content delivery](docs/webgpu-content-streaming.md) for partitioned network worlds. Installing the add-on alone does not turn a PCK into spatially delivered content.

BUILD.txt records the build revision. SHA256SUMS lists the original packaged files. The editor may populate editor_data after first launch. This local kit is for development on the owner's machines. Recheck third-party notices and dependencies before external distribution.
