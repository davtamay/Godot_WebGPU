/**************************************************************************/
/*  library_godot_webxr.js                                                */
/**************************************************************************/
/*                         This file is part of:                          */
/*                             GODOT ENGINE                               */
/*                        https://godotengine.org                         */
/**************************************************************************/
/* Copyright (c) 2014-present Godot Engine contributors (see AUTHORS.md). */
/* Copyright (c) 2007-2014 Juan Linietsky, Ariel Manzur.                  */
/*                                                                        */
/* Permission is hereby granted, free of charge, to any person obtaining  */
/* a copy of this software and associated documentation files (the        */
/* "Software"), to deal in the Software without restriction, including    */
/* without limitation the rights to use, copy, modify, merge, publish,    */
/* distribute, sublicense, and/or sell copies of the Software, and to     */
/* permit persons to whom the Software is furnished to do so, subject to  */
/* the following conditions:                                              */
/*                                                                        */
/* The above copyright notice and this permission notice shall be         */
/* included in all copies or substantial portions of the Software.        */
/*                                                                        */
/* THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,        */
/* EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF     */
/* MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. */
/* IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY   */
/* CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,   */
/* TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE      */
/* SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.                 */
/**************************************************************************/

const GodotWebXR = {
	$GodotWebXR__deps: ['$MainLoop', '$GL', '$GodotRuntime', '$runtimeKeepalivePush', '$runtimeKeepalivePop'],
	$GodotWebXR: {
		gl: null,

		// Optional page diagnostics. No renderer policy or report UI lives here.
		diagnostic_frame_reported: false,
		reportDiagnostic: (detail) => {
			window.dispatchEvent(new CustomEvent('godot-xr-diagnostic', { detail: detail }));
		},

		session: null,
		gl_binding: null,
		disable_webxr_layers: false,
		// WebGPU path (via Module['GodotWebGPUXR'], present only in builds
		// that link the WebGPU driver): an XRGPUBinding instead of the
		// XRWebGLBinding, chosen at session start by the active renderer.
		gpu_binding: null,
		gpu_color_format: null,
		layer: null,
		// Recreating the layer (resize, view-count change) invalidates every
		// texture wrapped from it; the engine watches this counter to evict.
		layer_generation: 0,
		// Layer generation whose sub-image layout has been verified.
		subimage_checked_generation: -1,
		// Color formats the engine can map to a RenderingDevice format.
		SUPPORTED_COLOR_FORMATS: ['rgba8unorm', 'rgba8unorm-srgb', 'bgra8unorm', 'bgra8unorm-srgb'],
		// getViewSubImage() is only valid once per frame per view; several
		// engine calls need it, so it is computed once per animation frame.
		frame_subimage: null,
		// The WebXR/WebGPU Binding spec (Aug 2026) releases layer textures
		// after every animation frame, so conforming browsers hand out fresh
		// GPUTexture objects each frame; earlier implementations (Quest
		// Browser 148) cycle a small stable set instead. Detected at runtime
		// from import-table growth; when true, imports are recycled per frame.
		texture_lifecycle_per_frame: false,
		// Requested fixed foveation level (0.0 = off, 1.0 = maximum). The
		// compositor applies it when rendering the projection layer, so it
		// costs the engine nothing; runtimes without support ignore it.
		fixed_foveation: 0.0,
		fixed_foveation_requested: false,
		// Multiplier on the render size the browser recommends, read when a
		// layer is created (1.0 = the recommended resolution).
		render_target_size_multiplier: 1.0,
		// Space warp (WebXR Layers): requested when set before the session
		// starts; the layer gets depth and motion vectors when granted.
		space_warp: false,
		depth_near: 0.0,
		depth_far: 0.0,
		// A session granted through navigator.xr.offerSession(), held until
		// the app's normal start path calls initialize() to consume it.
		offered_session: null,
		offered_session_mode: null,
		space: null,
		frame: null,
		pose: null,
		view_count: 1,
		// One-shot latch so a joint-count mismatch reports once, not per frame.
		hand_joint_overflow_reported: false,
		input_sources: new Array(16),
		touches: new Array(5),
		onsimpleevent: null,

		// Monkey-patch the requestAnimationFrame() used by Emscripten for the main
		// loop, so that we can swap it out for XRSession.requestAnimationFrame()
		// when an XR session is started.
		orig_requestAnimationFrame: null,
		requestAnimationFrame: (callback) => {
			if (GodotWebXR.session && GodotWebXR.space) {
				const session = GodotWebXR.session;
				const onFrame = function (time, frame) {
					// A queued callback must never advance the main loop for a replacement session.
					if (session !== GodotWebXR.session) {
						return;
					}
					// Optional application observer. Only time callbacks owned by the
					// active XR session. Never wait on the GPU or expose pose samples.
					const observer = window['godotXRFrameObserver'];
					const quality = typeof Module === 'undefined' ? null : Module['godotAdaptiveFoveation'];
					const start = typeof observer === 'function' || quality ? performance.now() : null;
					try {
						GodotWebXR.frame = frame;
						GodotWebXR.pose = frame.getViewerPose(GodotWebXR.space);
						GodotWebXR.frame_subimage = null;
						callback(time);
						if (quality && session === GodotWebXR.session) {
							try {
								quality['sample'](session, GodotWebXR.layer, time, performance.now() - start,
										GodotWebXR.pose ? GodotWebXR.pose.views.length : 0,
										!!(GodotWebXR.frame_subimage || GodotWebXR.disable_webxr_layers),
										GodotWebXR.fixed_foveation_requested);
							} catch (error) {
								Module['godotAdaptiveFoveation'] = null;
								GodotRuntime.error('WebXR adaptive foveation disabled: ' + String(error));
							}
						}
						if (typeof observer === 'function' && session === GodotWebXR.session) {
							try {
								observer(session, time, performance.now() - start,
										GodotWebXR.pose ? GodotWebXR.pose.views.length : 0,
										!!(GodotWebXR.frame_subimage || GodotWebXR.disable_webxr_layers),
										GodotWebXR.gpu_binding ? 'webgpu' : 'webgl', HEAPU8.buffer.byteLength);
							} catch (error) {
								// A failed profiler must never interrupt presentation.
								if (window['godotXRFrameObserver'] === observer) window['godotXRFrameObserver'] = null;
								GodotRuntime.error('WebXR frame observer disabled: ' + String(error));
							}
						}
						if (!GodotWebXR.diagnostic_frame_reported && GodotWebXR.pose
							&& (GodotWebXR.frame_subimage || GodotWebXR.disable_webxr_layers)) {
							GodotWebXR.diagnostic_frame_reported = true;
							GodotWebXR.reportDiagnostic({
								'type': 'frame',
								'binding': GodotWebXR.gpu_binding ? 'webgpu' : 'webgl',
								'views': GodotWebXR.pose.views.length,
								'evidence': 'xr-callback-completed-with-projection-target',
							});
						}
					} finally {
						GodotWebXR.frame = null;
						GodotWebXR.pose = null;
						GodotWebXR.frame_subimage = null;
					}
				};
				session.requestAnimationFrame(onFrame);
			} else {
				GodotWebXR.orig_requestAnimationFrame(callback);
			}
		},
		monkeyPatchRequestAnimationFrame: (enable) => {
			if (GodotWebXR.orig_requestAnimationFrame === null) {
				GodotWebXR.orig_requestAnimationFrame = MainLoop.requestAnimationFrame;
			}
			MainLoop.requestAnimationFrame = enable
				? GodotWebXR.requestAnimationFrame
				: GodotWebXR.orig_requestAnimationFrame;
		},
		pauseResumeMainLoop: () => {
			// Once both GodotWebXR.session and GodotWebXR.space are set or
			// unset, our monkey-patched requestAnimationFrame() should be
			// enabled or disabled. When using the WebXR API Emulator, this
			// gets picked up automatically, however, in the Oculus Browser
			// on the Quest, we need to pause and resume the main loop.
			MainLoop.pause();
			runtimeKeepalivePush();
			window.setTimeout(function () {
				runtimeKeepalivePop();
				MainLoop.resume();
			}, 0);
		},

		applyFixedFoveation: (layer) => {
			// fixedFoveation is an optional attribute of XRCompositionLayer;
			// only assign when the runtime exposes it and a level was
			// requested, so unsupporting browsers see no behavior change.
			if (layer && GodotWebXR.fixed_foveation_requested && 'fixedFoveation' in layer) {
				layer.fixedFoveation = GodotWebXR.fixed_foveation;
			}
		},

		spaceWarpGranted: () => {
			const enabled = GodotWebXR.session && GodotWebXR.session['enabledFeatures'];
			return !!(GodotWebXR.gpu_binding && enabled && Array.from(enabled).indexOf('space-warp') >= 0);
		},

		scaledLayerInit: (init, member) => {
			// Name the scale only when one was requested, so sessions at the
			// default hand the browser the dictionary they always did.
			if (GodotWebXR.render_target_size_multiplier !== 1.0) {
				init[member] = GodotWebXR.render_target_size_multiplier;
			}
			return init;
		},

		// Depth options are preferences: an unknown or renamed dictionary
		// member is ignored silently and the session falls back to browser
		// defaults. Comparing what was granted against what was asked for is
		// the only way to notice, and the difference matters (temporally
		// fused depth erases the moving objects occlusion needs).
		reportDepthSensingMismatch: (session, session_init) => {
			const wanted = session_init['depthSensing'];
			if (!wanted) {
				return;
			}
			const granted = [
				['usage', session.depthUsage, wanted.usagePreference],
				['data format', session.depthDataFormat, wanted.dataFormatPreference],
				['depth type', session.depthType, wanted.depthTypeRequest],
			];
			for (const [label, got, preferences] of granted) {
				if (got !== undefined && preferences && preferences.indexOf(got) < 0) {
					GodotRuntime.print(`WebXR: depth ${label} '${got}' was not among the requested ${preferences.join(', ')} - this runtime may have changed its depth options.`);
				}
			}
		},

		buildSessionInit: (required_features, optional_features, use_webgpu_binding) => {
			const session_init = {};
			if (required_features.length > 0) {
				session_init['requiredFeatures'] = required_features;
			}
			if (optional_features.length > 0) {
				session_init['optionalFeatures'] = optional_features;
			}
			if (required_features.includes('depth-sensing') || optional_features.includes('depth-sensing')) {
				// The depth-sensing feature is only granted when this init dict
				// accompanies it; without it browsers silently drop the feature
				// (Android XR grants depth to WebGL sessions too).
				session_init['depthSensing'] = {
					// Prefer GPU depth only when this browser exposes the binding API.
					// WebGPU depth never uses luminance-alpha (Depth Sensing draft).
					'usagePreference': use_webgpu_binding && typeof globalThis.XRGPUBinding !== 'undefined' && typeof globalThis.XRGPUBinding.prototype.getDepthInformation === 'function' ? ['gpu-optimized', 'cpu-optimized'] : ['cpu-optimized', 'gpu-optimized'],
					'dataFormatPreference': use_webgpu_binding ? ['float32', 'unsigned-short'] : ['luminance-alpha', 'float32', 'unsigned-short'],
					'matchDepthView': true,
					// Prefer RAW depth: consumers use depth live (occlusion,
					// per-frame view), where temporal 'smooth' fusion blends
					// moving objects (a hand) into the background and erases
					// exactly what dynamic occlusion needs. Smooth only helped a
					// persistent accumulated scan, which is no longer the default.
					// UAs predating depthTypeRequest ignore it (backward-safe).
					'depthTypeRequest': ['raw', 'smooth'],
				};
			}
			return session_init;
		},

		getLayer: () => {
			// Immersive sessions are stereo, so before the first pose arrives
			// the view count is assumed to be 2: the eagerly created layer is
			// then already the final one, avoiding a recreate plus a second
			// updateRenderState on the first frame. A pose that later reports
			// a different count still recreates the layer below.
			const new_view_count = (GodotWebXR.pose) ? GodotWebXR.pose.views.length : 2;
			let layer = GodotWebXR.layer;

			if (layer && (GodotWebXR.disable_webxr_layers || GodotWebXR.view_count === new_view_count)) {
				return layer;
			}

			if (!GodotWebXR.session) {
				return null;
			}

			if (GodotWebXR.gpu_binding) {
				// The XRGPUBinding default layer shape is a texture array
				// (one layer per view); passing an explicit textureType has
				// produced broken sub-images on experimental implementations.
				const gpu_layer_init = {
					colorFormat: GodotWebXR.gpu_color_format,
				};
				if (GodotWebXR.spaceWarpGranted()) {
					// Space warp needs depth, and gives each view's sub-image a
					// motion-vector texture of the depth texture's size.
					gpu_layer_init['depthStencilFormat'] = 'depth32float';
				}
				layer = GodotWebXR.gpu_binding.createProjectionLayer(GodotWebXR.scaledLayerInit(gpu_layer_init, 'scaleFactor'));
				GodotWebXR.applyFixedFoveation(layer);
				// Composition layers (library_godot_webxr_ext.js) sort themselves
				// around the projection layer.
				GodotWebXR.session.updateRenderState({ layers: Module['GodotWebXRLayers'] ? Module['GodotWebXRLayers'].compose(layer) : [layer] });
			} else {
				const gl = GodotWebXR.gl;

				if (GodotWebXR.disable_webxr_layers) {
					layer = new XRWebGLLayer(GodotWebXR.session, gl, GodotWebXR.scaledLayerInit({
						antialias: false,
					}, 'framebufferScaleFactor'));
					GodotWebXR.session.updateRenderState({ baseLayer: layer });
				} else {
					if (!GodotWebXR.gl_binding || !GodotWebXR.gl_binding.createProjectionLayer) {
						return null;
					}

					layer = GodotWebXR.gl_binding.createProjectionLayer(GodotWebXR.scaledLayerInit({
						textureType: new_view_count > 1 ? 'texture-array' : 'texture',
						colorFormat: gl.RGBA8,
						depthFormat: gl.DEPTH_COMPONENT24,
					}, 'scaleFactor'));
					GodotWebXR.applyFixedFoveation(layer);
					// Composition layers (library_godot_webxr_ext.js) sort themselves
					// around the projection layer.
					GodotWebXR.session.updateRenderState({ layers: Module['GodotWebXRLayers'] ? Module['GodotWebXRLayers'].compose(layer) : [layer] });
				}
			}

			GodotWebXR.layer = layer;
			GodotWebXR.layer_generation++;
			if (GodotWebXR.gpu_binding && Module['GodotWebGPUXR']) {
				// The old layer's textures never come back: drop their import
				// refs in lockstep with the generation bump that makes the
				// engine evict its wrappers, so a resize does not leak them.
				Module['GodotWebGPUXR'].clear();
			}
			GodotWebXR.frame_subimage = null;
			GodotWebXR.view_count = new_view_count;
			return layer;
		},

		getSubImage: () => {
			if (GodotWebXR.frame_subimage) {
				return GodotWebXR.frame_subimage;
			}
			if (!GodotWebXR.pose || GodotWebXR.disable_webxr_layers) {
				return null;
			}
			const layer = GodotWebXR.getLayer();
			if (layer === null) {
				return null;
			}

			// A layer handed to updateRenderState() only joins the ACTIVE
			// render state on the next animation frame; querying sub-images
			// before that throws on strict implementations (Android XR),
			// while others tolerate it. Present nothing until it is active.
			const active_layers = GodotWebXR.session.renderState.layers;
			if (!active_layers || active_layers.indexOf(layer) < 0) {
				return null;
			}

			if (GodotWebXR.gpu_binding && Module['GodotWebGPUXR']) {
				if (GodotWebXR.texture_lifecycle_per_frame) {
					// Per the binding spec, last frame's textures are already
					// destroyed: release their import refs and bump the
					// generation so the engine rewraps this frame's textures.
					GodotWebXR.layer_generation++;
					Module['GodotWebGPUXR'].clear();
				} else if (Module['GodotWebGPUXR'].size() > 24) {
					// A swap-chain style browser cycles a handful of stable
					// texture objects; unbounded import-table growth means
					// this one returns fresh textures every frame.
					GodotWebXR.texture_lifecycle_per_frame = true;
				}
			}

			// Multiview layers are texture arrays and single-view layers are
			// plain textures, so in both cases view 0's sub-image covers the
			// whole layer. Verified once per layer: were a runtime to hand
			// out per-view textures or side-by-side viewports instead, this
			// would render only the left eye and report nothing.
			const binding = GodotWebXR.gpu_binding || GodotWebXR.gl_binding;
			GodotWebXR.frame_subimage = binding.getViewSubImage(layer, GodotWebXR.pose.views[0]);
			GodotWebXR.verifySharedSubImage(binding, layer);
			return GodotWebXR.frame_subimage;
		},

		// Runs once per layer generation: compares view 1's sub-image with
		// view 0's. They must share one texture and start at the same
		// origin for the single-sub-image path above to be correct.
		verifySharedSubImage: (binding, layer) => {
			if (GodotWebXR.subimage_checked_generation === GodotWebXR.layer_generation
					|| !GodotWebXR.pose || GodotWebXR.pose.views.length < 2) {
				return;
			}
			GodotWebXR.subimage_checked_generation = GodotWebXR.layer_generation;
			try {
				const first = GodotWebXR.frame_subimage;
				const second = binding.getViewSubImage(layer, GodotWebXR.pose.views[1]);
				if (!first || !second) {
					return;
				}
				const same_texture = first.colorTexture === second.colorTexture;
				const same_origin = !first.viewport || !second.viewport
					|| (first.viewport.x === second.viewport.x && first.viewport.y === second.viewport.y);
				if (!same_texture || !same_origin) {
					GodotRuntime.error('WebXR: this runtime gives each view its own sub-image, which the renderer does not expect - only one eye will be rendered. Please report this with your browser and device.');
				}
			} catch (e) {
				// A runtime that refuses a second query in one frame is fine;
				// the check is diagnostic only.
			}
		},

		getTextureHandle: (texture) => {
			if (!texture) {
				return 0;
			}
			if (GodotWebXR.gpu_binding) {
				// A stable WGPUTexture handle the WebGPU driver can wrap.
				return Module['GodotWebGPUXR'].importTexture(texture);
			}
			return GodotWebXR.getTextureId(texture);
		},

		getViewport: () => {
			if (!GodotWebXR.pose) {
				return null;
			}
			if (GodotWebXR.disable_webxr_layers) {
				const layer = GodotWebXR.getLayer();
				if (layer === null) {
					return null;
				}
				return layer.getViewport(GodotWebXR.pose.views[0]);
			}
			const subimage = GodotWebXR.getSubImage();
			if (subimage === null) {
				return null;
			}
			return subimage.viewport;
		},

		// Some custom WebGL code for blitting our eye textures to the
		// framebuffer we get from WebXR.
		shaderPrograms: {},
		programInfos: {},
		buffer: null,
		sampler: null,
		// Vertex shader source.
		vsSource: `#version 300 es
			const vec2 scale = vec2(0.5, -0.5);
			const vec2 offset = vec2(0.5, 0.5);
			in vec4 aVertexPosition;

			out highp vec2 vTextureCoord;

			void main () {
				gl_Position = aVertexPosition;
				vTextureCoord = aVertexPosition.xy * scale + offset;
			}
		`,
		// Fragment shader source.
		fsSource: `#version 300 es
			precision highp float;

			in highp vec2 vTextureCoord;

			uniform sampler2D uSampler;

			out vec4 fragColor;

			void main() {
				fragColor = texture(uSampler, vTextureCoord);
			}
		`,
		// Fragment shader source for texture arrays (one layer per view).
		fsSourceArray: `#version 300 es
			precision highp float;
			precision highp sampler2DArray;

			in highp vec2 vTextureCoord;

			uniform sampler2DArray uSampler;
			uniform float uLayer;

			out vec4 fragColor;

			void main() {
				fragColor = texture(uSampler, vec3(vTextureCoord, uLayer));
			}
		`,

		initShaderProgram: (gl, vsSource, fsSource) => {
			const vertexShader = GodotWebXR.loadShader(gl, gl.VERTEX_SHADER, vsSource);
			const fragmentShader = GodotWebXR.loadShader(gl, gl.FRAGMENT_SHADER, fsSource);

			const shaderProgram = gl.createProgram();
			gl.attachShader(shaderProgram, vertexShader);
			gl.attachShader(shaderProgram, fragmentShader);
			gl.linkProgram(shaderProgram);

			if (!gl.getProgramParameter(shaderProgram, gl.LINK_STATUS)) {
				GodotRuntime.error(`Unable to initialize the shader program: ${gl.getProgramInfoLog(shaderProgram)}`);
				return null;
			}

			return shaderProgram;
		},
		loadShader: (gl, type, source) => {
			const shader = gl.createShader(type);
			gl.shaderSource(shader, source);
			gl.compileShader(shader);

			if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
				GodotRuntime.error(`An error occurred compiling the shader: ${gl.getShaderInfoLog(shader)}`);
				gl.deleteShader(shader);
				return null;
			}

			return shader;
		},
		initBuffer: (gl) => {
			const positionBuffer = gl.createBuffer();
			gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
			const positions = [
				-1.0, -1.0,
				1.0, -1.0,
				-1.0, 1.0,
				1.0, 1.0,
			];
			gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(positions), gl.STATIC_DRAW);
			return positionBuffer;
		},
		initSampler: (gl) => {
			const sampler = gl.createSampler();
			gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
			gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
			gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
			gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
			return sampler;
		},
		getProgramInfo: (gl, is_array) => {
			const key = is_array ? 'array' : '2d';
			if (!GodotWebXR.shaderPrograms[key]) {
				const shaderProgram = GodotWebXR.initShaderProgram(gl, GodotWebXR.vsSource, is_array ? GodotWebXR.fsSourceArray : GodotWebXR.fsSource);
				GodotWebXR.shaderPrograms[key] = shaderProgram;
				GodotWebXR.programInfos[key] = {
					program: shaderProgram,
					attribLocations: {
						vertexPosition: gl.getAttribLocation(shaderProgram, 'aVertexPosition'),
					},
					uniformLocations: {
						uSampler: gl.getUniformLocation(shaderProgram, 'uSampler'),
						uLayer: gl.getUniformLocation(shaderProgram, 'uLayer'),
					},
				};
			}
			return GodotWebXR.programInfos[key];
		},
		blitTexture: (gl, texture, is_array, layer) => {
			const programInfo = GodotWebXR.getProgramInfo(gl, is_array);
			if (GodotWebXR.buffer === null) {
				GodotWebXR.buffer = GodotWebXR.initBuffer(gl);
			}
			if (GodotWebXR.sampler === null) {
				GodotWebXR.sampler = GodotWebXR.initSampler(gl);
			}
			const texture_target = is_array ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D;

			const orig_program = gl.getParameter(gl.CURRENT_PROGRAM);
			gl.useProgram(programInfo.program);

			const orig_vertex_array = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
			gl.bindVertexArray(null);
			gl.bindBuffer(gl.ARRAY_BUFFER, GodotWebXR.buffer);
			gl.vertexAttribPointer(programInfo.attribLocations.vertexPosition, 2, gl.FLOAT, false, 0, 0);
			gl.enableVertexAttribArray(programInfo.attribLocations.vertexPosition);

			gl.activeTexture(gl.TEXTURE0);
			gl.bindTexture(texture_target, texture);
			gl.bindSampler(0, GodotWebXR.sampler);
			gl.uniform1i(programInfo.uniformLocations.uSampler, 0);
			if (is_array) {
				gl.uniform1f(programInfo.uniformLocations.uLayer, layer);
			}

			const blend_enabled = gl.getParameter(gl.BLEND);
			if (blend_enabled) {
				gl.disable(gl.BLEND);
			}
			const depth_test_enabled = gl.getParameter(gl.DEPTH_TEST);
			if (depth_test_enabled) {
				gl.disable(gl.DEPTH_TEST);
			}
			const cull_face_enabled = gl.getParameter(gl.CULL_FACE);
			if (cull_face_enabled) {
				gl.disable(gl.CULL_FACE);
			}
			const scissor_test_enabled = gl.getParameter(gl.SCISSOR_TEST);
			if (scissor_test_enabled) {
				gl.disable(gl.SCISSOR_TEST);
			}
			const stencil_test_enabled = gl.getParameter(gl.STENCIL_TEST);
			if (stencil_test_enabled) {
				gl.disable(gl.STENCIL_TEST);
			}

			gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

			// Restore state.
			gl.bindSampler(0, null);
			gl.bindTexture(texture_target, null);
			gl.disableVertexAttribArray(programInfo.attribLocations.vertexPosition);
			gl.bindBuffer(gl.ARRAY_BUFFER, null);
			gl.bindVertexArray(orig_vertex_array);
			gl.useProgram(orig_program);
			if (blend_enabled) {
				gl.enable(gl.BLEND);
			}
			if (depth_test_enabled) {
				gl.enable(gl.DEPTH_TEST);
			}
			if (cull_face_enabled) {
				gl.enable(gl.CULL_FACE);
			}
			if (scissor_test_enabled) {
				gl.enable(gl.SCISSOR_TEST);
			}
			if (stencil_test_enabled) {
				gl.enable(gl.STENCIL_TEST);
			}
		},

		getTextureId: (texture) => {
			if (texture.name !== undefined) {
				return texture.name;
			}

			const id = GL.getNewId(GL.textures);
			texture.name = id;
			GL.textures[id] = texture;

			return id;
		},

		addInputSource: (input_source) => {
			let name = -1;
			if (input_source.targetRayMode === 'tracked-pointer' && input_source.handedness === 'left') {
				name = 0;
			} else if (input_source.targetRayMode === 'tracked-pointer' && input_source.handedness === 'right') {
				name = 1;
			} else {
				for (let i = 2; i < 16; i++) {
					if (!GodotWebXR.input_sources[i]) {
						name = i;
						break;
					}
				}
			}
			if (name >= 0) {
				GodotWebXR.input_sources[name] = input_source;
				input_source.name = name;

				// Find a free touch index for screen sources.
				if (input_source.targetRayMode === 'screen') {
					let touch_index = -1;
					for (let i = 0; i < 5; i++) {
						if (!GodotWebXR.touches[i]) {
							touch_index = i;
							break;
						}
					}
					if (touch_index >= 0) {
						GodotWebXR.touches[touch_index] = input_source;
						input_source.touch_index = touch_index;
					}
				}
			}
			return name;
		},

		removeInputSource: (input_source) => {
			if (input_source.name !== undefined) {
				const name = input_source.name;
				// Only clear the slot if it still holds THIS source: a
				// replacement may already occupy it.
				if (name >= 0 && name < 16 && GodotWebXR.input_sources[name] === input_source) {
					GodotWebXR.input_sources[name] = null;
				}

				if (input_source.touch_index !== undefined) {
					const touch_index = input_source.touch_index;
					if (touch_index >= 0 && touch_index < 5) {
						GodotWebXR.touches[touch_index] = null;
					}
				}
				return name;
			}
			return -1;
		},

		getInputSourceId: (input_source) => {
			if (input_source !== undefined) {
				return input_source.name;
			}
			return -1;
		},

		getTouchIndex: (input_source) => {
			if (input_source.touch_index !== undefined) {
				return input_source.touch_index;
			}
			return -1;
		},
	},

	godot_webxr_is_supported__proxy: 'sync',
	godot_webxr_is_supported__sig: 'i',
	godot_webxr_is_supported: function () {
		return !!navigator.xr;
	},

	godot_webxr_is_session_supported__proxy: 'sync',
	godot_webxr_is_session_supported__sig: 'vii',
	godot_webxr_is_session_supported: function (p_session_mode, p_callback) {
		const session_mode = GodotRuntime.parseString(p_session_mode);
		const cb = GodotRuntime.get_func(p_callback);
		if (navigator.xr) {
			navigator.xr.isSessionSupported(session_mode).then(function (supported) {
				const c_str = GodotRuntime.allocString(session_mode);
				cb(c_str, supported ? 1 : 0);
				GodotRuntime.free(c_str);
			});
		} else {
			const c_str = GodotRuntime.allocString(session_mode);
			cb(c_str, 0);
			GodotRuntime.free(c_str);
		}
	},

	godot_webxr_initialize__deps: ['emscripten_webgl_get_current_context'],
	godot_webxr_initialize__proxy: 'sync',
	godot_webxr_initialize__sig: 'viiiiiiiiiii',
	godot_webxr_initialize: function (p_use_webgpu_binding, p_session_mode, p_required_features, p_optional_features, p_requested_reference_spaces, p_disable_webxr_layers, p_on_session_started, p_on_session_ended, p_on_session_failed, p_on_input_event, p_on_simple_event) {
		GodotWebXR.monkeyPatchRequestAnimationFrame(true);

		const session_mode = GodotRuntime.parseString(p_session_mode);
		const required_features = GodotRuntime.parseString(p_required_features).split(',').map((s) => s.trim()).filter((s) => s !== '');
		const optional_features = GodotRuntime.parseString(p_optional_features).split(',').map((s) => s.trim()).filter((s) => s !== '');

		// Without the 'webgpu' session feature the browser creates a
		// WebGL-based session that XRGPUBinding refuses to attach to.
		// The engine passes which renderer actually booted: a pre-initialized
		// device on Module is NOT sufficient (the loader can prepare WebGPU
		// while a gl_compatibility project still boots GLES3).
		const use_webgpu_binding = !!(p_use_webgpu_binding && Module['preinitializedWebGPUDevice'] && Module['GodotWebGPUXR']);
		if (use_webgpu_binding && !required_features.includes('webgpu')) {
			required_features.push('webgpu');
		}
		// Space warp is offered on WebGPU sessions only: the engine renders
		// the motion vectors and depth it needs on the RenderingDevice path.
		if (use_webgpu_binding && GodotWebXR.space_warp && !required_features.includes('space-warp') && !optional_features.includes('space-warp')) {
			optional_features.push('space-warp');
		}
		const requested_reference_space_types = GodotRuntime.parseString(p_requested_reference_spaces).split(',').map((s) => s.trim());
		const onstarted = GodotRuntime.get_func(p_on_session_started);
		const onended = GodotRuntime.get_func(p_on_session_ended);
		const failed_callback = GodotRuntime.get_func(p_on_session_failed);
		const onfailed = (message) => {
			GodotWebXR.reportDiagnostic({ 'type': 'failure', 'message': GodotRuntime.parseString(message) });
			failed_callback(message);
		};
		const oninputevent = GodotRuntime.get_func(p_on_input_event);
		const onsimpleevent = GodotRuntime.get_func(p_on_simple_event);

		let disable_webxr_layers = !!p_disable_webxr_layers;

		// Use the same check as the WebXR Layers Polyfill.
		const webxr_layers_supported = (typeof XRWebGLBinding !== 'undefined') && (typeof XRMediaBinding !== 'undefined');
		if (!disable_webxr_layers && !webxr_layers_supported) {
			console.log('WebXR: Disabling WebXR Layers because it doesn\'t appear to be supported'); // eslint-disable-line no-console
			disable_webxr_layers = true;
		}

		const session_init = GodotWebXR.buildSessionInit(required_features, optional_features, use_webgpu_binding);

		// The request is made from a timer task rather than from inside the
		// engine's requestAnimationFrame callback, which is where this call
		// otherwise originates. Transient user activation survives a
		// zero-delay timer, so the gesture still counts, and the request
		// then reaches the browser the same way it does from a DOM button
		// handler - the shape every other WebXR application uses.
		setTimeout(function () {
		let session_promise;
		if (GodotWebXR.offered_session && GodotWebXR.offered_session_mode === session_mode) {
			// The browser already granted this session through offerSession();
			// requesting another would fail without fresh user activation.
			session_promise = Promise.resolve(GodotWebXR.offered_session);
		} else {
			if (GodotWebXR.offered_session) {
				// Offered for a different mode than the app is starting.
				GodotWebXR.offered_session.end().catch(function (e) { });
			}
			session_promise = navigator.xr.requestSession(session_mode, session_init);
		}
		GodotWebXR.offered_session = null;
		GodotWebXR.offered_session_mode = null;
		session_promise.then(function (session) {
			GodotWebXR.session = session;
			GodotWebXR.diagnostic_frame_reported = false;
			GodotWebXR.reportDiagnostic({ 'type': 'requested', 'mode': session_mode });
			GodotWebXR.reportDepthSensingMismatch(session, session_init);

			session.addEventListener('end', function (evt) {
				GodotWebXR.reportDiagnostic({ 'type': 'ended' });
				if (Module['GodotWebXRLayers']) {
					Module['GodotWebXRLayers'].clear();
				}
				onended();
			});

			session.addEventListener('inputsourceschange', function (evt) {
				// Removals first: when the browser replaces a source in a
				// single event (e.g. re-adding a hand in a different mode),
				// processing the add first lets the stale removal wipe the
				// slot the replacement just claimed.
				evt.removed.forEach(GodotWebXR.removeInputSource);
				evt.added.forEach(GodotWebXR.addInputSource);
			});

			['selectstart', 'selectend', 'squeezestart', 'squeezeend'].forEach((input_event, index) => {
				session.addEventListener(input_event, function (evt) {
					// Ignore delayed events from an old session or a recycled slot.
					const id = evt.inputSource && GodotWebXR.getInputSourceId(evt.inputSource);
					if (session !== GodotWebXR.session || !Number.isInteger(id) || id < 0 ||
							id >= GodotWebXR.input_sources.length || GodotWebXR.input_sources[id] !== evt.inputSource) {
						return;
					}
					// Since this happens in-between normal frames, we need to
					// grab the frame from the event in order to get poses for
					// the input sources.
					try {
						GodotWebXR.frame = evt.frame;
						oninputevent(index, id);
					} finally {
						GodotWebXR.frame = null;
					}
				});
			});

			session.addEventListener('visibilitychange', function (evt) {
				const c_str = GodotRuntime.allocString('visibility_state_changed');
				onsimpleevent(c_str);
				GodotRuntime.free(c_str);
			});

			// Store onsimpleevent so we can use it later.
			GodotWebXR.onsimpleevent = onsimpleevent;

			function onReferenceSpaceSuccess(reference_space, reference_space_type) {
				GodotWebXR.space = reference_space;
				const device = Module['preinitializedWebGPUDevice'];
				GodotWebXR.reportDiagnostic({
					'type': 'started',
					'mode': session_mode,
					'binding': GodotWebXR.gpu_binding ? 'webgpu' : 'webgl',
					'reference_space': reference_space_type,
					'requested_features': { 'required': required_features, 'optional': optional_features },
					'enabled_features': session.enabledFeatures ? Array.from(session.enabledFeatures) : null,
					'frame_rate': session.frameRate || null,
					'gpu_features': device ? Array.from(device.features) : null,
					'gpu_limits': device ? {
						'maxSampledTexturesPerShaderStage': device.limits.maxSampledTexturesPerShaderStage,
						'maxStorageBuffersPerShaderStage': device.limits.maxStorageBuffersPerShaderStage,
						'maxTextureDimension2D': device.limits.maxTextureDimension2D,
					} : null,
				});

				// Using reference_space.addEventListener() crashes when
				// using the polyfill with the WebXR Emulator extension,
				// so we set the event property instead.
				reference_space.onreset = function (evt) {
					const c_str = GodotRuntime.allocString('reference_space_reset');
					onsimpleevent(c_str);
					GodotRuntime.free(c_str);
				};

				// Now that both GodotWebXR.session and GodotWebXR.space are
				// set, we need to pause and resume the main loop for the XR
				// main loop to kick in.
				GodotWebXR.pauseResumeMainLoop();

				// Call in setTimeout() so that errors in the onstarted()
				// callback don't bubble up here and cause Godot to try the
				// next reference space.
				window.setTimeout(function () {
					const reference_space_c_str = GodotRuntime.allocString(reference_space_type);
					const enabled_features = 'enabledFeatures' in session ? Array.from(session.enabledFeatures) : [];
					const enabled_features_c_str = GodotRuntime.allocString(enabled_features.join(','));
					const environment_blend_mode = 'environmentBlendMode' in session ? session.environmentBlendMode : '';
					const environment_blend_mode_c_str = GodotRuntime.allocString(environment_blend_mode);
					onstarted(reference_space_c_str, enabled_features_c_str, environment_blend_mode_c_str);
					GodotRuntime.free(reference_space_c_str);
					GodotRuntime.free(enabled_features_c_str);
					GodotRuntime.free(environment_blend_mode_c_str);
				}, 0);
			}

			function requestReferenceSpace() {
				const reference_space_type = requested_reference_space_types.shift();
				session.requestReferenceSpace(reference_space_type)
					.then((refSpace) => {
						onReferenceSpaceSuccess(refSpace, reference_space_type);
					})
					.catch(() => {
						if (requested_reference_space_types.length === 0) {
							const c_str = GodotRuntime.allocString('Unable to get any of the requested reference space types');
							onfailed(c_str);
							GodotRuntime.free(c_str);
						} else {
							requestReferenceSpace();
						}
					});
			}

			function setupWebGPU() {
				try {
					GodotWebXR.gpu_binding = Module['GodotWebGPUXR'].createBinding(session);
					if (!GodotWebXR.gpu_binding) {
						throw new Error('This browser cannot bind WebXR sessions to WebGPU (XRGPUBinding is unavailable).');
					}
					const preferred = GodotWebXR.gpu_binding.getPreferredColorFormat
						? GodotWebXR.gpu_binding.getPreferredColorFormat()
						: 'rgba8unorm';
					// The engine maps a fixed set of formats to its own; a layer
					// created in anything else would be wrapped as the wrong
					// format and produce garbage with no error, so an unknown
					// preference is reported and a supported format is used.
					if (GodotWebXR.SUPPORTED_COLOR_FORMATS.indexOf(preferred) < 0) {
						GodotRuntime.error(`WebXR: unsupported preferred color format '${preferred}'; using rgba8unorm.`);
						GodotWebXR.gpu_color_format = 'rgba8unorm';
					} else {
						GodotWebXR.gpu_color_format = preferred;
					}

					// This will trigger the layer to get created.
					const layer = GodotWebXR.getLayer();
					if (!layer) {
						throw new Error('Unable to create WebXR Layer.');
					}

					requestReferenceSpace();
				} catch (error) {
					const c_str = GodotRuntime.allocString(`Unable to bind WebXR to WebGPU: ${error}`);
					onfailed(c_str);
					GodotRuntime.free(c_str);
				}
			}

			function setupWebGL() {
				const gl_context_handle = _emscripten_webgl_get_current_context();
				const gl = GL.getContext(gl_context_handle).GLctx;
				GodotWebXR.gl = gl;

				gl.makeXRCompatible().then(function () {
					if (!disable_webxr_layers) {
						try {
							GodotWebXR.gl_binding = new XRWebGLBinding(session, gl);
						} catch (error) {
							console.log('WebXR: Unable to create XRWebGLBinding (disabling WebXR Layers): ', error); // eslint-disable-line no-console
							disable_webxr_layers = true;
						}
					}

					if (!disable_webxr_layers && !GodotWebXR.gl_binding.createProjectionLayer) {
						console.log('WebXR: XRWebGLBinding.createProjectionLayer is missing (disabling WebXR Layers)'); // eslint-disable-line no-console
						disable_webxr_layers = true;
						GodotWebXR.gl_binding = null;
					}

					GodotWebXR.disable_webxr_layers = disable_webxr_layers;

					// This will trigger the layer to get created.
					const layer = GodotWebXR.getLayer();
					if (!layer) {
						throw new Error('Unable to create WebXR Layer.');
					}

					requestReferenceSpace();
				}).catch(function (error) {
					const c_str = GodotRuntime.allocString(`Unable to make WebGL context compatible with WebXR: ${error}`);
					onfailed(c_str);
					GodotRuntime.free(c_str);
				});
			}

			// The renderer that booted decides the binding type: only a
			// WebGPU-driver boot stashes the pre-initialized device and
			// the WebGPU XR bridge on Module.
			if (use_webgpu_binding) {
				setupWebGPU();
			} else {
				setupWebGL();
			}
		}).catch(function (error) {
			const c_str = GodotRuntime.allocString(`Unable to start session: ${error}`);
			onfailed(c_str);
			GodotRuntime.free(c_str);
		});
		}, 0);
	},

	godot_webxr_uninitialize__proxy: 'sync',
	godot_webxr_uninitialize__sig: 'v',
	godot_webxr_uninitialize__deps: ['$GodotWebXRDepth'],
	godot_webxr_uninitialize: function () {
		GodotWebXRDepth.reset();
		if (GodotWebXR.session) {
			GodotWebXR.session.end()
				// Prevent exception when session has already ended.
				.catch((e) => { });
		}

		GodotWebXR.disable_webxr_layers = false;

		if (GodotWebXR.gpu_binding && Module['GodotWebGPUXR']) {
			Module['GodotWebGPUXR'].clear();
		}
		GodotWebXR.texture_lifecycle_per_frame = false;

		GodotWebXR.session = null;
		GodotWebXR.gl_binding = null;
		GodotWebXR.gpu_binding = null;
		GodotWebXR.gpu_color_format = null;
		GodotWebXR.layer = null;
		GodotWebXR.space = null;
		GodotWebXR.frame = null;
		GodotWebXR.pose = null;
		GodotWebXR.frame_subimage = null;
		GodotWebXR.view_count = 1;
		GodotWebXR.input_sources = new Array(16);
		GodotWebXR.touches = new Array(5);
		GodotWebXR.onsimpleevent = null;

		// Disable the monkey-patched window.requestAnimationFrame() and
		// pause/restart the main loop to activate it on all platforms.
		GodotWebXR.monkeyPatchRequestAnimationFrame(false);
		GodotWebXR.pauseResumeMainLoop();
	},

	godot_webxr_get_view_count__proxy: 'sync',
	godot_webxr_get_view_count__sig: 'i',
	godot_webxr_get_view_count: function () {
		if (!GodotWebXR.session || !GodotWebXR.pose) {
			return 1;
		}
		const view_count = GodotWebXR.pose.views.length;
		return view_count > 0 ? view_count : 1;
	},

	godot_webxr_get_render_target_size__proxy: 'sync',
	godot_webxr_get_render_target_size__sig: 'ii',
	godot_webxr_get_render_target_size: function (r_size) {
		const viewport = GodotWebXR.getViewport();
		if (viewport === null) {
			return false;
		}

		GodotRuntime.setHeapValue(r_size + 0, viewport.width, 'i32');
		GodotRuntime.setHeapValue(r_size + 4, viewport.height, 'i32');

		return true;
	},

	godot_webxr_get_transform_for_view__proxy: 'sync',
	godot_webxr_get_transform_for_view__sig: 'iii',
	godot_webxr_get_transform_for_view: function (p_view, r_transform) {
		if (!GodotWebXR.session || !GodotWebXR.pose) {
			return false;
		}

		const views = GodotWebXR.pose.views;
		let matrix;
		if (p_view >= 0) {
			matrix = views[p_view].transform.matrix;
		} else {
			// For -1 (or any other negative value) return the HMD transform.
			matrix = GodotWebXR.pose.transform.matrix;
		}

		for (let i = 0; i < 16; i++) {
			GodotRuntime.setHeapValue(r_transform + (i * 4), matrix[i], 'float');
		}

		return true;
	},

	godot_webxr_get_projection_for_view__proxy: 'sync',
	godot_webxr_get_projection_for_view__sig: 'iii',
	godot_webxr_get_projection_for_view: function (p_view, r_transform) {
		if (!GodotWebXR.session || !GodotWebXR.pose) {
			return false;
		}

		const matrix = GodotWebXR.pose.views[p_view].projectionMatrix;
		for (let i = 0; i < 16; i++) {
			GodotRuntime.setHeapValue(r_transform + (i * 4), matrix[i], 'float');
		}

		return true;
	},

	godot_webxr_get_color_texture__proxy: 'sync',
	godot_webxr_get_color_texture__sig: 'i',
	godot_webxr_get_color_texture: function () {
		const subimage = GodotWebXR.getSubImage();
		if (subimage === null) {
			return 0;
		}
		return GodotWebXR.getTextureHandle(subimage.colorTexture);
	},

	godot_webxr_get_depth_texture__proxy: 'sync',
	godot_webxr_get_depth_texture__sig: 'i',
	godot_webxr_get_depth_texture: function () {
		const subimage = GodotWebXR.getSubImage();
		if (subimage === null) {
			return 0;
		}
		if (!subimage.depthStencilTexture) {
			return 0;
		}
		return GodotWebXR.getTextureHandle(subimage.depthStencilTexture);
	},

	godot_webxr_get_velocity_texture__proxy: 'sync',
	godot_webxr_get_velocity_texture__sig: 'i',
	godot_webxr_get_velocity_texture: function () {
		const subimage = GodotWebXR.getSubImage();
		if (subimage === null) {
			return 0;
		}
		if (!subimage.motionVectorTexture) {
			return 0;
		}
		return GodotWebXR.getTextureHandle(subimage.motionVectorTexture);
	},

	godot_webxr_commit_render_target__proxy: 'sync',
	godot_webxr_commit_render_target__sig: 'vii',
	godot_webxr_commit_render_target: function (p_texture_id, p_layer_count) {
		if (!GodotWebXR.session || !GodotWebXR.pose || !GodotWebXR.disable_webxr_layers) {
			return;
		}

		const glLayer = GodotWebXR.getLayer();
		const texture = GL.textures[p_texture_id];
		if (glLayer === null || !texture) {
			return;
		}

		const gl = GodotWebXR.gl;
		const is_array = p_layer_count > 1;

		const orig_framebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING);
		const orig_viewport = gl.getParameter(gl.VIEWPORT);

		// Bind to WebXR's framebuffer.
		gl.bindFramebuffer(gl.FRAMEBUFFER, glLayer.framebuffer);

		// Drawn rather than blitted: with foveated rendering (visionOS) the reported
		// viewports are in screen space and only rasterization goes through the rate map.
		GodotWebXR.pose.views.forEach((view, view_index) => {
			const viewport = glLayer.getViewport(view);
			gl.viewport(viewport.x, viewport.y, viewport.width, viewport.height);
			GodotWebXR.blitTexture(gl, texture, is_array, view_index);
		});

		// Restore state.
		gl.bindFramebuffer(gl.FRAMEBUFFER, orig_framebuffer);
		gl.viewport(orig_viewport[0], orig_viewport[1], orig_viewport[2], orig_viewport[3]);
	},

	godot_webxr_update_input_source__proxy: 'sync',
	godot_webxr_update_input_source__sig: 'iiiiiiiiiiiiiii',
	godot_webxr_update_input_source: function (p_input_source_id, r_target_pose, r_target_ray_mode, r_touch_index, r_has_grip_pose, r_grip_pose, r_has_standard_mapping, r_button_count, r_buttons, r_axes_count, r_axes, r_has_hand_data, r_hand_joints, r_hand_radii) {
		if (!GodotWebXR.session || !GodotWebXR.frame) {
			return 0;
		}

		if (p_input_source_id < 0 || p_input_source_id >= GodotWebXR.input_sources.length || !GodotWebXR.input_sources[p_input_source_id]) {
			return false;
		}

		const input_source = GodotWebXR.input_sources[p_input_source_id];
		const frame = GodotWebXR.frame;
		const space = GodotWebXR.space;

		// Target pose.
		const target_pose = frame.getPose(input_source.targetRaySpace, space);
		if (!target_pose) {
			// This can mean that the controller lost tracking.
			return false;
		}
		const target_pose_matrix = target_pose.transform.matrix;
		for (let i = 0; i < 16; i++) {
			GodotRuntime.setHeapValue(r_target_pose + (i * 4), target_pose_matrix[i], 'float');
		}

		// Target ray mode.
		let target_ray_mode = 0;
		switch (input_source.targetRayMode) {
		case 'gaze':
			target_ray_mode = 1;
			break;

		case 'tracked-pointer':
			target_ray_mode = 2;
			break;

		case 'screen':
			target_ray_mode = 3;
			break;

		case 'transient-pointer':
			target_ray_mode = 4;
			break;

		default:
		}
		GodotRuntime.setHeapValue(r_target_ray_mode, target_ray_mode, 'i32');

		// Touch index.
		GodotRuntime.setHeapValue(r_touch_index, GodotWebXR.getTouchIndex(input_source), 'i32');

		// Grip pose.
		let has_grip_pose = false;
		if (input_source.gripSpace) {
			const grip_pose = frame.getPose(input_source.gripSpace, space);
			if (grip_pose) {
				const grip_pose_matrix = grip_pose.transform.matrix;
				for (let i = 0; i < 16; i++) {
					GodotRuntime.setHeapValue(r_grip_pose + (i * 4), grip_pose_matrix[i], 'float');
				}
				has_grip_pose = true;
			}
		}
		GodotRuntime.setHeapValue(r_has_grip_pose, has_grip_pose ? 1 : 0, 'i32');

		// Gamepad data (mapping, buttons and axes).
		let has_standard_mapping = false;
		let button_count = 0;
		let axes_count = 0;
		if (input_source.gamepad) {
			if (input_source.gamepad.mapping === 'xr-standard') {
				has_standard_mapping = true;
			}

			button_count = Math.min(input_source.gamepad.buttons.length, 10);
			for (let i = 0; i < button_count; i++) {
				GodotRuntime.setHeapValue(r_buttons + (i * 4), input_source.gamepad.buttons[i].value, 'float');
			}

			axes_count = Math.min(input_source.gamepad.axes.length, 10);
			for (let i = 0; i < axes_count; i++) {
				GodotRuntime.setHeapValue(r_axes + (i * 4), input_source.gamepad.axes[i], 'float');
			}
		}
		GodotRuntime.setHeapValue(r_has_standard_mapping, has_standard_mapping ? 1 : 0, 'i32');
		GodotRuntime.setHeapValue(r_button_count, button_count, 'i32');
		GodotRuntime.setHeapValue(r_axes_count, axes_count, 'i32');

		// Hand tracking data.
		let has_hand_data = false;
		if (input_source.hand && r_hand_joints !== 0 && r_hand_radii !== 0) {
			// The engine's arrays are sized for the 25 joints the hand-input
			// module defines. fillPoses throws when handed an array too small
			// for the collection, so a runtime reporting more joints must be
			// trimmed rather than allowed to kill hand tracking every frame.
			//
			// Materialized as an ARRAY, never kept as the raw iterator:
			// fillPoses consumes an iterator, so fillJointRadii would receive
			// an exhausted one - zero spaces against a 25-length radii buffer
			// - and throw "Buffer sizes must be equal" every frame. Uncaught
			// in the animation-frame callback, that killed everything after
			// it: on-device this presented as a session whose UI half-renders
			// and responds to nothing, in VR and AR alike.
			let joints = Array.from(input_source.hand.values());
			if (joints.length > 25) {
				if (!GodotWebXR.hand_joint_overflow_reported) {
					GodotWebXR.hand_joint_overflow_reported = true;
					GodotRuntime.print(`WebXR: this runtime reports ${joints.length} hand joints; using the first 25.`);
				}
				joints = joints.slice(0, 25);
			}
			const hand_joint_array = new Float32Array(25 * 16);
			const hand_radii_array = new Float32Array(25);
			if (frame.fillPoses(joints, space, hand_joint_array) && frame.fillJointRadii(joints, hand_radii_array)) {
				GodotRuntime.heapCopy(HEAPF32, hand_joint_array, r_hand_joints);
				GodotRuntime.heapCopy(HEAPF32, hand_radii_array, r_hand_radii);
				has_hand_data = true;
			}
		}
		GodotRuntime.setHeapValue(r_has_hand_data, has_hand_data ? 1 : 0, 'i32');

		return true;
	},

	godot_webxr_get_visibility_state__proxy: 'sync',
	godot_webxr_get_visibility_state__sig: 'i',
	godot_webxr_get_visibility_state: function () {
		if (!GodotWebXR.session || !GodotWebXR.session.visibilityState) {
			return 0;
		}

		return GodotRuntime.allocString(GodotWebXR.session.visibilityState);
	},

	godot_webxr_get_bounds_geometry__proxy: 'sync',
	godot_webxr_get_bounds_geometry__sig: 'ii',
	godot_webxr_get_bounds_geometry: function (r_points) {
		if (!GodotWebXR.space || !GodotWebXR.space.boundsGeometry) {
			return 0;
		}

		const point_count = GodotWebXR.space.boundsGeometry.length;
		if (point_count === 0) {
			return 0;
		}

		const buf = GodotRuntime.malloc(point_count * 3 * 4);
		for (let i = 0; i < point_count; i++) {
			const point = GodotWebXR.space.boundsGeometry[i];
			GodotRuntime.setHeapValue(buf + ((i * 3) + 0) * 4, point.x, 'float');
			GodotRuntime.setHeapValue(buf + ((i * 3) + 1) * 4, point.y, 'float');
			GodotRuntime.setHeapValue(buf + ((i * 3) + 2) * 4, point.z, 'float');
		}
		GodotRuntime.setHeapValue(r_points, buf, 'i32');

		return point_count;
	},

	godot_webxr_get_frame_rate__proxy: 'sync',
	godot_webxr_get_frame_rate__sig: 'i',
	godot_webxr_get_frame_rate: function () {
		if (!GodotWebXR.session || GodotWebXR.session.frameRate === undefined) {
			return 0;
		}
		return GodotWebXR.session.frameRate;
	},

	godot_webxr_update_target_frame_rate__proxy: 'sync',
	godot_webxr_update_target_frame_rate__sig: 'vi',
	godot_webxr_update_target_frame_rate: function (p_frame_rate) {
		if (!GodotWebXR.session || GodotWebXR.session.updateTargetFrameRate === undefined) {
			return;
		}

		GodotWebXR.session.updateTargetFrameRate(p_frame_rate).then(() => {
			// The session can end while this is in flight, and teardown clears
			// the callback - reporting then would call through a null pointer.
			if (!GodotWebXR.onsimpleevent) {
				return;
			}
			const c_str = GodotRuntime.allocString('display_refresh_rate_changed');
			GodotWebXR.onsimpleevent(c_str);
			GodotRuntime.free(c_str);
		});
	},

	godot_webxr_get_supported_frame_rates__proxy: 'sync',
	godot_webxr_get_supported_frame_rates__sig: 'ii',
	godot_webxr_get_supported_frame_rates: function (r_frame_rates) {
		if (!GodotWebXR.session || GodotWebXR.session.supportedFrameRates === undefined) {
			return 0;
		}

		const frame_rate_count = GodotWebXR.session.supportedFrameRates.length;
		if (frame_rate_count === 0) {
			return 0;
		}

		const buf = GodotRuntime.malloc(frame_rate_count * 4);
		for (let i = 0; i < frame_rate_count; i++) {
			GodotRuntime.setHeapValue(buf + (i * 4), GodotWebXR.session.supportedFrameRates[i], 'float');
		}
		GodotRuntime.setHeapValue(r_frame_rates, buf, 'i32');

		return frame_rate_count;
	},

};

autoAddDeps(GodotWebXR, '$GodotWebXR');
mergeInto(LibraryManager.library, GodotWebXR);
