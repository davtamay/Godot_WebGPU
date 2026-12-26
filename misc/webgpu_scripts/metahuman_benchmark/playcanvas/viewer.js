// CoolGuy in PlayCanvas, set up to match the Godot version: same model, textures,
// four spot lights, 4x MSAA, ambient occlusion, bloom, AgX tone mapping and resolution.
import * as pc from './playcanvas.js';

const PHONE_SCALE = 0.7;
const phone = /Android|iPhone|iPad/.test(navigator.userAgent);
const canvas = document.getElementById('canvas');
const label = document.getElementById('label');
const bar = document.getElementById('bar');
const note = document.getElementById('note');

const maps = {
	skin_color: true, body_color: true, eye_l: true, eye_r: true, shirt_color: true, shorts_color: true, teeth_color: true,
	hair: true, eyebrows: true, mustache: true, lashes: true,
	skin_normal: false, body_normal: false, shirt_normal: false, shorts_normal: false, teeth_normal: false,
	skin_rough: false, body_rough: false,
};

let done = 0;
const steps = Object.keys(maps).length + 1;
const step = () => {
	done += 1;
	bar.value = done / steps * 0.95;
};

async function loadTexture(device, name, srgb) {
	const response = await fetch(`${name}.webp`);
	if (!response.ok) {
		throw new Error(`Could not download ${name} (${response.status}).`);
	}
	const image = await createImageBitmap(await response.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
	const texture = new pc.Texture(device, {
		name, width: image.width, height: image.height,
		format: srgb ? pc.PIXELFORMAT_SRGBA8 : pc.PIXELFORMAT_RGBA8,
		mipmaps: true, anisotropy: 8, addressU: pc.ADDRESS_REPEAT, addressV: pc.ADDRESS_REPEAT,
		minFilter: pc.FILTER_LINEAR_MIPMAP_LINEAR, magFilter: pc.FILTER_LINEAR, flipY: false,
	});
	texture.setSource(image);
	step();
	return texture;
}

async function loadCharacter(app) {
	const response = await fetch('character.bin');
	if (!response.ok) {
		throw new Error(`Could not download the character (${response.status}).`);
	}
	const model = await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
	const asset = new pc.Asset('coolguy', 'container', { url: 'coolguy.glb', filename: 'coolguy.glb', contents: model });
	await new Promise((resolve, reject) => {
		asset.once('load', resolve);
		asset.once('error', (message) => reject(new Error(message)));
		app.assets.add(asset);
		app.assets.load(asset);
	});
	step();
	return asset;
}

function surface(color, normal, options) {
	const m = new pc.StandardMaterial();
	m.useMetalness = true;
	m.metalness = 0;
	m.glossInvert = true;
	m.diffuseMap = color;
	if (normal) {
		m.normalMap = normal;
	}
	Object.assign(m, options);
	m.update();
	return m;
}

// White hair scatters light into its own shade: glow is a stand-in for that.
function hairCards(map, color, blended, glow = 0) {
	return surface(map, null, {
		diffuse: new pc.Color(...color),
		emissive: new pc.Color(glow * 0.95, glow, glow * 1.04), emissiveMap: glow ? map : null,
		opacityMap: map, opacityMapChannel: 'a',
		gloss: blended ? 0.55 : 0.42, specularityFactor: blended ? 0.3 : 0.36,
		cull: pc.CULLFACE_NONE, twoSidedLighting: true,
		blendType: blended ? pc.BLEND_NORMAL : pc.BLEND_NONE,
		depthWrite: !blended,
		alphaTest: blended ? 0 : 0.22,
		alphaToCoverage: !blended,
	});
}

function spot(app, position, target, color, intensity, angle, shadow) {
	const light = new pc.Entity();
	light.addComponent('light', {
		type: 'spot', color: new pc.Color(...color), intensity, range: 7,
		innerConeAngle: angle * 0.35, outerConeAngle: angle, falloffMode: pc.LIGHTFALLOFF_INVERSESQUARED,
		castShadows: shadow > 0, shadowResolution: shadow || 1024, shadowType: pc.SHADOW_PCF5_32F, 
		// The light behind him skims the skin: an offset along the normal would let it reach his nose.
		shadowBias: position[2] < 0 ? 0.2 : 0.05, normalOffsetBias: position[2] < 0 ? 0 : 0.02,
	});
	light.setPosition(...position);
	light.lookAt(...target);
	light.rotateLocal(90, 0, 0); // PlayCanvas spot lights shine along their own -Y axis.
	app.root.addChild(light);
}

function studioSky(device) {
	const sky = document.createElement('canvas');
	sky.width = 256;
	sky.height = 128;
	const draw = sky.getContext('2d');
	const shade = draw.createLinearGradient(0, 0, 0, sky.height);
	for (const [at, rgb] of [[0, '#8c99ad'], [0.42, '#1f242e'], [0.5, '#0d0e12'], [0.62, '#050607'], [1, '#030303']]) {
		shade.addColorStop(at, rgb);
	}
	draw.fillStyle = shade;
	draw.fillRect(0, 0, sky.width, sky.height);
	const source = new pc.Texture(device, { width: 256, height: 128, format: pc.PIXELFORMAT_SRGBA8, mipmaps: false, projection: pc.TEXTUREPROJECTION_EQUIRECT, addressU: pc.ADDRESS_REPEAT });
	source.setSource(sky);
	return pc.EnvLighting.generateAtlas(source);
}

// Keep what this device measured beside the page.
const runName = `runs/playcanvas-${Date.now()}`;
const session = [];
async function save(run) {
	const db = window.claude && await window.claude.use('db');
	if (db) {
		await db.doc(runName).set(run);
	}
}

async function main() {
	const device = await pc.createGraphicsDevice(canvas, { deviceTypes: [pc.DEVICETYPE_WEBGPU, pc.DEVICETYPE_WEBGL2], antialias: false });
	device.maxPixelRatio = window.devicePixelRatio;
	const app = new pc.Application(canvas, { graphicsDevice: device, touch: 'ontouchstart' in window ? new pc.TouchDevice(canvas) : undefined });
	app.setCanvasFillMode(pc.FILLMODE_FILL_WINDOW);
	app.setCanvasResolution(pc.RESOLUTION_AUTO);
	window.addEventListener('resize', () => app.resizeCanvas());

	const names = Object.keys(maps);
	const [asset, ...loaded] = await Promise.all([loadCharacter(app), ...names.map((n) => loadTexture(device, n, maps[n]))]);
	const t = Object.fromEntries(names.map((n, i) => [n, loaded[i]]));
	note.textContent = 'Preparing graphics';
	const downloaded = performance.now();
	let seen = 0;

	const hollows = { aoVertexColor: true, aoVertexColorChannel: 'b', occludeDirect: true };
	const skin = surface(t.skin_color, t.skin_normal, { glossMap: t.skin_rough, glossMapChannel: 'r', gloss: 0.92, bumpiness: 0.9, specularityFactor: 0.84, ...hollows });
	const materials = {
		Skin: skin, Cartilage: skin,
		Body: surface(t.body_color, t.body_normal, { glossMap: t.body_rough, glossMapChannel: 'r', gloss: 0.95, bumpiness: 0.9, specularityFactor: 0.8, ...hollows }),
		Teeth: surface(t.teeth_color, t.teeth_normal, { gloss: 0.25, diffuse: new pc.Color(0.75, 0.72, 0.7) }),
		EyeL: surface(t.eye_l, null, { gloss: 0.05 }), EyeR: surface(t.eye_r, null, { gloss: 0.05 }),
		Shirt: surface(t.shirt_color, t.shirt_normal, { gloss: 0.92, specularityFactor: 0.25 }),
		Shorts: surface(t.shorts_color, t.shorts_normal, { gloss: 0.92, specularityFactor: 0.25 }),
		Hair: hairCards(t.hair, [0.86, 0.865, 0.87], false, 0.3),
		Eyebrows: hairCards(t.eyebrows, [0.13, 0.09, 0.07], true),
		Mustache: hairCards(t.mustache, [0.10, 0.065, 0.05], true),
		Lashes: hairCards(t.lashes, [0.05, 0.04, 0.035], true),
	};
	const guy = asset.resource.instantiateRenderEntity({ castShadows: true, receiveShadows: true });
	guy.findComponents('render').forEach((render) => {
		const part = render.entity.name;
		if (materials[part]) {
			render.meshInstances.forEach((mesh) => { mesh.material = materials[part]; });
		} else if (part === 'EyeShell') {
			render.enabled = false;
		}
	});
	guy.addComponent('anim', { activate: true });
	guy.anim.assignAnimation('Idle', asset.resource.animations[0].resource);
	app.root.addChild(guy);

	const floor = new pc.Entity();
	floor.addComponent('render', { type: 'plane' });
	floor.setLocalScale(14, 1, 14);
	const ground = new pc.StandardMaterial();
	Object.assign(ground, { useMetalness: true, metalness: 0, glossInvert: true, gloss: 0.35, diffuse: new pc.Color(0.18, 0.19, 0.2), emissive: new pc.Color(0.095, 0.11, 0.13) }); // its far end meets the background
	ground.update();
	floor.render.meshInstances[0].material = ground;
	app.root.addChild(floor);

	// Only the first light and the one behind him cast shadows. How deep a hollow lies is in
	// the vertex colour: ears and nostrils get little of any light.
	spot(app, [0.95, 2.65, 2.2], [0, 1.72, 0.05], [1, 0.965, 0.93], 1.15, 26, 2048);
	spot(app, [-1.9, 1.7, 1.8], [0, 1.6, 0], [0.86, 0.91, 1], 0.42, 34, 0);
	spot(app, [-1.6, 2.3, -1.7], [0, 1.6, 0], [0.42, 0.93, 1], 0.5, 30, 1024);
	spot(app, [1.7, 2.1, -1.6], [0, 1.6, 0], [1, 0.68, 0.54], 0.3, 30, 0);
	app.scene.envAtlas = studioSky(device);
	app.scene.skyboxIntensity = 0.38;

	const camera = new pc.Entity();
	camera.addComponent('camera', { clearColor: new pc.Color(0.0095, 0.012, 0.016), fov: 28, nearClip: 0.05, farClip: 40 });
	camera.camera.layers = camera.camera.layers.filter((id) => id !== pc.LAYERID_SKYBOX);
	app.root.addChild(camera);
	const frame = new pc.CameraFrame(app, camera.camera);
	const scale = phone ? PHONE_SCALE : 1;
	frame.rendering.renderTargetScale = scale;
	frame.rendering.samples = 4;
	frame.rendering.toneMapping = pc.TONEMAP_AGX;
	frame.bloom.intensity = 0.0015;
	frame.ssao.type = pc.SSAOTYPE_LIGHTING;
	frame.ssao.radius = 0.12;
	frame.ssao.intensity = 0.4;
	frame.update();

	const view = { yaw: 0.35, pitch: 0.03, distance: 1.05, drift: 0, idle: 0 };
	const fingers = new Map();
	canvas.addEventListener('pointerdown', (e) => { fingers.set(e.pointerId, [e.clientX, e.clientY]); canvas.setPointerCapture(e.pointerId); });
	for (const end of ['pointerup', 'pointercancel']) {
		canvas.addEventListener(end, (e) => fingers.delete(e.pointerId));
	}
	const zoom = (factor) => {
		view.idle = 0;
		view.distance = Math.min(3.6, Math.max(0.42, view.distance * factor));
	};
	canvas.addEventListener('pointermove', (e) => {
		const last = fingers.get(e.pointerId);
		if (!last) {
			return;
		}
		if (fingers.size === 1) {
			view.idle = 0;
			view.yaw -= (e.clientX - last[0]) / innerWidth * 4.5;
			view.pitch = Math.min(0.6, Math.max(-0.3, view.pitch + (e.clientY - last[1]) / innerWidth * 2.5));
		} else {
			const other = [...fingers].find(([id]) => id !== e.pointerId)[1];
			const now = Math.hypot(e.clientX - other[0], e.clientY - other[1]);
			zoom(Math.min(1.25, Math.max(0.8, Math.hypot(last[0] - other[0], last[1] - other[1]) / Math.max(now, 1))));
		}
		fingers.set(e.pointerId, [e.clientX, e.clientY]);
	});
	canvas.addEventListener('wheel', (e) => { e.preventDefault(); zoom(e.deltaY < 0 ? 0.92 : 1.08); }, { passive: false });

	device.gpuProfiler.enabled = true;
	let frames = 0;
	let elapsed = 0;
	let slowest = 0;
	let shown = 0;
	let readouts = 0;
	app.on('update', (dt) => {
		if (view.time >= 0) {
			guy.anim.baseLayer.activeStateCurrentTime = view.time;
		}
		view.idle += dt;
		if (view.idle > 2) {
			view.drift += dt * 0.12;
		}
		const reach = view.distance * Math.max(1, 0.72 * innerHeight / innerWidth);
		const s = Math.min(1, Math.max(0, (view.distance - 0.9) / 2.3));
		const far = s * s * (3 - 2 * s);
		const focus = new pc.Vec3(0, 1.76 + (1.22 - 1.76) * far, 0.02 * (1 - far));
		const angle = view.yaw + 0.55 * Math.sin(view.drift);
		camera.setPosition(focus.x + Math.sin(angle) * Math.cos(view.pitch) * reach, focus.y + Math.sin(view.pitch) * reach, focus.z + Math.cos(angle) * Math.cos(view.pitch) * reach);
		camera.lookAt(focus);

		frames += 1;
		elapsed += dt;
		slowest = Math.max(slowest, dt);
		if (elapsed >= 1) {
			let gpu = 0;
			app.stats.gpu.forEach((ms) => { gpu += ms; });
			label.textContent = `${Math.round(frames / elapsed)} fps, slowest frame ${Math.round(slowest * 1000)} ms\nGPU ${gpu > 0 ? `${gpu.toFixed(1)} ms` : 'time not reported'}, ${Math.round(canvas.width * scale)} x ${Math.round(canvas.height * scale)}\nPlayCanvas on ${device.deviceType}\nLoaded in ${(seen / 1000).toFixed(1)} s: download ${(downloaded / 1000).toFixed(1)}, first picture ${((seen - downloaded) / 1000).toFixed(1)}`;
			session.push([Math.round(frames / elapsed), Math.round(slowest * 1000), Math.round(gpu * 10) / 10, Math.round(view.distance * 100) / 100, fingers.size, canvas.width, canvas.height].join());
			frames = elapsed = slowest = 0;
			readouts += 1;
			if ([8, 20, 40, 60, 90, 120, 180].includes(readouts)) {
				save({ started: new Date().toISOString(), engine: 'playcanvas', browser: navigator.userAgent, idle: label.textContent, session: [...session], network: performance.getEntriesByType('resource').map((e) => [e.name.split('/').pop().split('?')[0], e.transferSize, Math.round(e.startTime), Math.round(e.responseEnd)]).map(String) }).catch(() => {});
			}
		}
	});
	app.on('frameend', () => {
		shown += 1;
		if (shown === 3) {
			seen = performance.now();
			document.getElementById('wait').remove();
		}
	});
	app.start();
	const fixed = new URLSearchParams(location.search).get('view');
	if (fixed) {
		[view.yaw, view.pitch, view.distance, view.time] = fixed.split(',').map(Number);
		view.idle = -1e9;
	}
}

main().catch((error) => {
	console.error(error);
	bar.hidden = true;
	note.textContent = `He could not start.\n${error && error.message ? error.message : error}`;
});
