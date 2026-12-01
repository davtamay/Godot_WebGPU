/**************************************************************************/
/*  webxr_interface_js.h                                                  */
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

#pragma once

#ifdef WEB_ENABLED

#include "webxr_interface.h"

#include "core/templates/rb_map.h"

#ifdef WEBGPU_ENABLED
#include "servers/rendering/rendering_device.h"
#endif

/**
	The WebXR interface is a VR/AR interface that can be used on the web.
*/

namespace GLES3 {
class TextureStorage;
}

class WebXRCompositionLayer;
class XRHandTracker;

class WebXRInterfaceJS : public WebXRInterface {
	GDCLASS(WebXRInterfaceJS, WebXRInterface);

private:
	bool initialized;
	Ref<XRPositionalTracker> head_tracker;
	Transform3D head_transform;

	String session_mode;
	String required_features;
	String optional_features;
	String requested_reference_space_types;
	String reference_space_type;
	String enabled_features;
	bool disable_webxr_layers = false;

	XRInterface::EnvironmentBlendMode environment_blend_mode = XRInterface::XR_ENV_BLEND_MODE_OPAQUE;

	Size2 render_targetsize;
	RBMap<unsigned int, RID> texture_cache;
	// True when the viewport is drawn once per view instead of once with
	// multiview; the active draw pass then selects the view.
	uint32_t current_draw_pass = 0;
	bool _uses_per_view_passes() const;
	// Near and far planes from the camera node's last request, so a pass can
	// rebuild its projection with the same planes the frame was set up with.
	double pass_z_near = 0.05;
	double pass_z_far = 4000.0;
	bool _view_projection(uint32_t p_view, double p_z_near, double p_z_far, Projection &r_projection) const;
	bool _view_offset(uint32_t p_view, Transform3D &r_offset);
#ifdef WEBGPU_ENABLED
	// Per-view slices of the wrapped layer texture, one per draw pass
	// (freed before their owner in texture_cache).
	RBMap<unsigned int, Vector<RID>> texture_slice_cache;
	uint32_t layer_generation = 0;
	void _free_rd_layer_textures();
	RID _get_rd_layer_texture(unsigned int p_texture_id, RenderingDevice::DataFormat p_format, BitField<RenderingDevice::TextureUsageBits> p_usage, const Size2i &p_size);
	RID depth_sensing_texture;
	RID depth_sensing_readback;
	RID depth_sensing_view0;
	uint64_t depth_sensing_generation = 0;
	Dictionary depth_sensing_info;
	void _free_depth_sensing();
	void _update_depth_sensing();
#endif
	struct Touch {
		bool is_touching = false;
		Vector2 position;
	} touches[5];

	static constexpr uint8_t input_source_count = 16;

	struct InputSource {
		Ref<XRControllerTracker> tracker;
		bool active = false;
		TargetRayMode target_ray_mode;
		int touch_index = -1;
	} input_sources[input_source_count];

	static const int WEBXR_HAND_JOINT_MAX = 25;
	static const int HAND_MAX = 2;
	Ref<XRHandTracker> hand_trackers[HAND_MAX];

	RID color_texture;
	RID depth_texture;
	// Space warp on the RenderingDevice path: this pass's view of the layer's
	// motion-vector and depth textures, and their size.
	RID velocity_texture;
	RID velocity_depth_texture;
	Size2i velocity_size;

	// Per-frame matrix cache, refreshed once per process(): every
	// godot_webxr_* call is a synchronous worker-to-main-thread crossing,
	// so the head/view transforms and projections arrive in one fetch.
	// Layout: [0..15] head, then per view [transform 16][projection 16].
	float frame_matrices[16 + 2 * 32] = {};
	uint32_t frame_matrix_view_count = 0;

	// Composition layers: each registered node's SubViewport renders into a
	// layer texture the browser's compositor samples at display time. The
	// node pushes its state from the scene side once per frame; pre_render()
	// creates the browser layer, fetches this frame's texture and points the
	// viewport's render target at it (the OpenXR composition layer pattern).
	struct CompositionLayerState {
		bool active = false;
		int layer_type = 0;
		float params[16] = {};
		RID viewport;
		Size2i size;
		int js_id = 0;
		Size2i js_size;
		bool create_failed = false;
		unsigned int generation = 0;
		unsigned int own_generation = 0;
		RBMap<unsigned int, RID> textures;
		RID override_texture;
		RID override_rt;
	};
	HashMap<WebXRCompositionLayer *, CompositionLayerState> composition_layers;
	bool composition_layer_size_warned = false;
	// A session on a base layer (WebXR Layers disabled, or GL stereo
	// without multiview) has no layer list for composition layers to join.
	bool session_on_base_layer = false;
	void _update_composition_layers();
	void _set_composition_layer_override(CompositionLayerState &p_state, RID p_texture);
	void _free_composition_layer_textures(CompositionLayerState &p_state);
	void _free_composition_layer(CompositionLayerState &p_state);
	RID _wrap_layer_texture(unsigned int p_handle, const Size2i &p_size);
	void _free_layer_texture(RID p_texture);

	RID _get_color_texture();
	RID _get_depth_texture();
	RID _get_texture(unsigned int p_texture_id);
	Transform3D _js_matrix_to_transform(float *p_js_matrix);
	void _update_input_source(int p_input_source_id);

	Vector2 _get_screen_position_from_joy_vector(const Vector2 &p_joy_vector);

public:
	virtual void is_session_supported(const String &p_session_mode) override;
	virtual void set_session_mode(const String &p_session_mode) override;
	virtual String get_session_mode() const override;
	virtual void set_required_features(const String &p_required_features) override;
	virtual String get_required_features() const override;
	virtual void set_optional_features(const String &p_optional_features) override;
	virtual String get_optional_features() const override;
	virtual void set_requested_reference_space_types(const String &p_requested_reference_space_types) override;
	virtual String get_requested_reference_space_types() const override;
	virtual String get_reference_space_type() const override;
	virtual String get_enabled_features() const override;
	virtual void set_disable_webxr_layers(bool p_disable_webxr_layers) override;
	virtual bool get_disable_webxr_layers() const override;
	virtual bool is_input_source_active(int p_input_source_id) const override;
	virtual Ref<XRControllerTracker> get_input_source_tracker(int p_input_source_id) const override;
	virtual void offer_session() override;
	virtual TargetRayMode get_input_source_target_ray_mode(int p_input_source_id) const override;
	virtual String get_visibility_state() const override;
	virtual PackedVector3Array get_play_area() const override;

	virtual float get_display_refresh_rate() const override;
	virtual void set_display_refresh_rate(float p_refresh_rate) override;
	virtual Array get_available_display_refresh_rates() const override;

	virtual float get_fixed_foveation() const override;
	virtual void set_fixed_foveation(float p_level) override;

	virtual float get_render_target_size_multiplier() const override;
	virtual void set_render_target_size_multiplier(float p_multiplier) override;

	virtual bool get_space_warp() const override;
	virtual void set_space_warp(bool p_enable) override;

	virtual Array get_supported_environment_blend_modes() override;
	virtual XRInterface::EnvironmentBlendMode get_environment_blend_mode() const override;
	virtual bool set_environment_blend_mode(EnvironmentBlendMode p_new_environment_blend_mode) override;

	virtual StringName get_name() const override;
	virtual uint32_t get_capabilities() const override;

	virtual bool is_initialized() const override;
	virtual bool initialize() override;
	virtual void uninitialize() override;
	virtual Dictionary get_system_info() override;

	virtual Size2 get_render_target_size() override;
	virtual uint32_t get_view_count() override;
	virtual uint32_t get_draw_pass_count() override;
	virtual void set_current_draw_pass(uint32_t p_pass) override;
	virtual bool get_draw_pass_camera(TypedArray<Projection> &r_projections, TypedArray<Transform3D> &r_offsets) override;
	virtual bool get_shared_shadow_camera(TypedArray<Projection> &r_projections, TypedArray<Transform3D> &r_offsets) override;
	virtual Transform3D get_camera_transform() override;
	virtual TypedArray<Projection> get_camera_projections(const StringName &p_tracker_name, double p_aspect, double p_z_near, double p_z_far) override;
	virtual TypedArray<Transform3D> get_camera_offsets(const StringName &p_tracker_name) override;
#ifndef DISABLE_DEPRECATED
	virtual Transform3D get_transform_for_view(uint32_t p_view, const Transform3D &p_cam_transform) override;
	virtual Projection get_projection_for_view(uint32_t p_view, double p_aspect, double p_z_near, double p_z_far) override;
#endif
	virtual bool pre_draw_viewport(RID p_render_target) override;
	virtual Vector<RenderingServerTypes::BlitToScreen> post_draw_viewport(RID p_render_target, const Rect2 &p_screen_rect) override;
	virtual RID get_color_texture() override;
	virtual RID get_depth_texture() override;
	virtual RID get_velocity_texture() override;
	virtual RID get_velocity_depth_texture() override;
	virtual Size2i get_velocity_target_size() override;

	virtual void process() override;
	virtual void pre_render() override;

	// Composition layer nodes register while in the tree and push their
	// state every frame; supported means the session granted "layers".
	void composition_layer_register(WebXRCompositionLayer *p_layer);
	void composition_layer_unregister(WebXRCompositionLayer *p_layer);
	void composition_layer_update(WebXRCompositionLayer *p_layer, bool p_active, const float *p_params, RID p_viewport, const Size2i &p_size);
	bool composition_layers_supported() const;
	bool composition_layer_is_supported(const WebXRCompositionLayer *p_layer) const;
	void _on_session_state_changed();

	void _on_input_event(int p_event_type, int p_input_source_id);

	// Internal setters used by callbacks from Emscripten.
	inline void _set_reference_space_type(const String &p_reference_space_type) { reference_space_type = p_reference_space_type; }
	inline void _set_enabled_features(const String &p_enabled_features) { enabled_features = p_enabled_features; }
	void _set_environment_blend_mode(const String &p_blend_mode_string);

	WebXRInterfaceJS();
	~WebXRInterfaceJS();

private:
	StringName tracker_names[16] = {
		StringName("left_hand"),
		StringName("right_hand"),
		StringName("tracker_2"),
		StringName("tracker_3"),
		StringName("tracker_4"),
		StringName("tracker_5"),
		StringName("tracker_6"),
		StringName("tracker_7"),
		StringName("tracker_8"),
		StringName("tracker_9"),
		StringName("tracker_10"),
		StringName("tracker_11"),
		StringName("tracker_12"),
		StringName("tracker_13"),
		StringName("tracker_14"),
		StringName("tracker_15"),
	};

	StringName touch_names[5] = {
		StringName("touch_0"),
		StringName("touch_1"),
		StringName("touch_2"),
		StringName("touch_3"),
		StringName("touch_4"),
	};

	StringName standard_axis_names[10] = {
		StringName("touchpad_x"),
		StringName("touchpad_y"),
		StringName("thumbstick_x"),
		StringName("thumbstick_y"),
		StringName("axis_4"),
		StringName("axis_5"),
		StringName("axis_6"),
		StringName("axis_7"),
		StringName("axis_8"),
		StringName("axis_9"),
	};

	StringName standard_vector_names[2] = {
		StringName("touchpad"),
		StringName("thumbstick"),
	};

	StringName standard_button_names[10] = {
		StringName("trigger_click"),
		StringName("grip_click"),
		StringName("touchpad_click"),
		StringName("thumbstick_click"),
		StringName("ax_button"),
		StringName("by_button"),
		StringName("button_6"),
		StringName("button_7"),
		StringName("button_8"),
		StringName("button_9"),
	};

	StringName standard_button_pressure_names[10] = {
		StringName("trigger"),
		StringName("grip"),
		StringName("touchpad_click_pressure"),
		StringName("thumbstick_click_pressure"),
		StringName("ax_button_pressure"),
		StringName("by_button_pressure"),
		StringName("button_pressure_6"),
		StringName("button_pressure_7"),
		StringName("button_pressure_8"),
		StringName("button_pressure_9"),
	};

	StringName unknown_button_names[10] = {
		StringName("button_0"),
		StringName("button_1"),
		StringName("button_2"),
		StringName("button_3"),
		StringName("button_4"),
		StringName("button_5"),
		StringName("button_6"),
		StringName("button_7"),
		StringName("button_8"),
		StringName("button_9"),
	};

	StringName unknown_axis_names[10] = {
		StringName("axis_0"),
		StringName("axis_1"),
		StringName("axis_2"),
		StringName("axis_3"),
		StringName("axis_4"),
		StringName("axis_5"),
		StringName("axis_6"),
		StringName("axis_7"),
		StringName("axis_8"),
		StringName("axis_9"),
	};

	StringName unknown_button_pressure_names[10] = {
		StringName("button_pressure_0"),
		StringName("button_pressure_1"),
		StringName("button_pressure_2"),
		StringName("button_pressure_3"),
		StringName("button_pressure_4"),
		StringName("button_pressure_5"),
		StringName("button_pressure_6"),
		StringName("button_pressure_7"),
		StringName("button_pressure_8"),
		StringName("button_pressure_9"),
	};
};

#endif // WEB_ENABLED
