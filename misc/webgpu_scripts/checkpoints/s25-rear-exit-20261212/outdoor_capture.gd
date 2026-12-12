extends RefCounted

const KEEP_US := 8_000_000
const CAPACITY := 600
const COLUMNS := ["us", "physics_tick", "px", "py", "pz", "vx", "vy", "vz", "cx", "cy", "cz", "fx", "fy", "fz", "yaw", "sprinting", "stick_x", "stick_y", "indoor_framing", "camera_ray_hit", "content_blocked", "horizontal_speed", "gpu_ms", "viewport_cpu_ms", "draws", "primitives", "counters_us"]
var rows: Array = []
var cursor := 0
var count := 0
var mission: Node
var bridge: JavaScriptObject
var on_mark: JavaScriptObject
var counters := {}
var counters_us := 0

func _init(game: Node) -> void:
	mission = game
	rows.resize(CAPACITY)
	if OS.has_feature("web"):
		JavaScriptBridge.eval("""(() => {
			const key='stormbreak.outdoor.v1:'+location.pathname;
			const box=document.createElement('div');
			box.style.cssText='position:fixed;top:4px;left:50%;transform:translateX(-50%);z-index:2147483647;display:flex;gap:6px;background:#12232a;color:white;padding:4px;border-radius:6px;font:15px system-ui';
			document.body.append(box);
			const add=text=>{const b=document.createElement('button');b.type='button';b.textContent=text;b.style.cssText='font:inherit;padding:5px 10px';box.append(b);return b};
			const mark=add('Felt lag'),save=add('Save JSON');
			for(const e of ['pointerdown','pointerup','pointermove','mousedown','mouseup','touchstart','touchend','touchmove']) box.addEventListener(e,x=>x.stopPropagation());
			const clock=()=>performance.now();
			const visibility=[];
			document.addEventListener('visibilitychange',()=>{visibility.push([clock(),document.visibilityState]);if(visibility.length>64)visibility.shift()});
			let saved;
			try {saved=JSON.parse(localStorage.getItem(key))} catch {}
			save.hidden=!saved;mark.disabled=true;
			const api=window.outdoorCapture={
				enable(){mark.disabled=false},
				clickTime:0,
				store(text){saved=JSON.parse(text);saved.browser={marked_ms:api.clickTime,backing_px:[document.querySelector('canvas').width,document.querySelector('canvas').height],visibility:document.visibilityState,visibility_events:visibility.slice()};
					let stored=true;try{localStorage.setItem(key,JSON.stringify(saved))}catch{stored=false}
					save.hidden=false;mark.disabled=false;mark.textContent=stored?'Marked':'Marked · download';setTimeout(()=>mark.textContent='Felt lag',1100)}
			};
			mark.onclick=()=>{api.clickTime=clock();mark.disabled=true;api.mark()};
			save.onclick=()=>{const u=URL.createObjectURL(new Blob([JSON.stringify(saved)],{type:'application/json'}));const a=document.createElement('a');a.href=u;a.download='stormbreak-outdoor-sprint.json';document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),30000)};
		})()""", true)
		bridge = JavaScriptBridge.get_interface("outdoorCapture")
		on_mark = JavaScriptBridge.create_callback(_mark)
		bridge.mark = on_mark

func sample(focal: Vector3, indoor: bool, hit: bool) -> void:
	var t := Time.get_ticks_usec()
	if not is_same(counters, EngineBenchmark.latest):
		counters = EngineBenchmark.latest
		counters_us = t
	var player: CharacterBody3D = mission.player
	var camera: Camera3D = mission.camera
	var p := player.global_position
	var v := focal - Vector3.UP * 1.5
	var c := camera.global_position
	var f := -camera.global_basis.z
	var stick: Vector2 = mission.ui.stick
	rows[cursor] = [t,Engine.get_physics_frames(),p.x,p.y,p.z,v.x,v.y,v.z,c.x,c.y,c.z,f.x,f.y,f.z,
		mission.camera_yaw,player.running,stick.x,stick.y,indoor,hit,mission.content_blocked(),
		Vector2(player.velocity.x,player.velocity.z).length(),counters.get("viewport_gpu_ms",0.0),
		counters.get("viewport_cpu_ms",0.0),counters.get("draw_calls",0),counters.get("primitives",0),counters_us]
	cursor = (cursor + 1) % CAPACITY
	count = mini(count + 1, CAPACITY)
	if count == 1 and bridge != null:
		bridge.enable()

func _mark(_args: Array) -> void:
	# Freeze the cutoff as the button is pressed. Serialize after this callback.
	save_mark.call_deferred(Time.get_ticks_usec())

func capture(at: int) -> Dictionary:
	var recent: Array = []
	for i in count:
		var row: Array = rows[posmod(cursor - count + i, CAPACITY)]
		if row[0] >= at - KEEP_US and row[0] <= at:
			recent.append(row)
	return {"version":1, "marked_us":at, "columns":COLUMNS, "rows":recent,
		"engine":Engine.get_version_info().hash, "profile":mission.PROFILES[mission.profile_index].name,
		"tier":mission.fidelity.tier, "fidelity":mission.fidelity.read_state(), "renderer":RenderingServer.get_current_rendering_driver_name(),
		"scope":"Engine frame samples through the mark. GPU and CPU viewport counters repeat the latest asynchronous reading. The camera ray describes the desired camera position."}

func save_mark(at: int) -> void:
	bridge.store(JSON.stringify(capture(at)))
