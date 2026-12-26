// The scoreboard scene in PlayCanvas. ../godot/main.gd is its counterpart: both
// read scene.json and draw the same random numbers in the same order.
import * as pc from './playcanvas.mjs';

const board = window.scoreboard;
const query = new URLSearchParams(location.search);
const objectCount = Number(query.get('n') ?? 500);
const unique = query.get('unique') === '1';
const moving = query.get('moving') === '1';
const spec = await (await fetch('/scene.json')).json();
const countedFrames = Number(query.get('frames') ?? spec.frames);
const warmRounds = Number(query.get('warm_rounds') ?? spec.warm_rounds);

function mulberry32(a) {
	return () => {
		a = (a + 0x6D2B79F5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const canvas = document.getElementById('canvas');
const device = await pc.createGraphicsDevice(canvas, { deviceTypes: ['webgpu'], antialias: true, powerPreference: 'high-performance' });
if (!device.isWebGPU) {
	throw new Error('PlayCanvas did not start on WebGPU');
}
device.maxPixelRatio = window.devicePixelRatio;
const app = new pc.AppBase(canvas);
app.init({
	graphicsDevice: device,
	componentSystems: [pc.RenderComponentSystem, pc.CameraComponentSystem, pc.LightComponentSystem],
	resourceHandlers: [],
});
app.setCanvasFillMode(pc.FILLMODE_FILL_WINDOW);
app.setCanvasResolution(pc.RESOLUTION_AUTO);
app.scene.ambientLight = new pc.Color(spec.ambient, spec.ambient, spec.ambient);

const camera = new pc.Entity('camera');
camera.addComponent('camera', {
	fov: spec.camera.fov, nearClip: spec.camera.near, farClip: spec.camera.far,
	clearColor: new pc.Color(...spec.background), toneMapping: pc.TONEMAP_ACES,
});
app.root.addChild(camera);

const sun = new pc.Entity('sun');
sun.addComponent('light', {
	type: 'directional', intensity: spec.sun.energy, castShadows: true, shadowResolution: spec.sun.shadow_size,
	shadowDistance: spec.sun.shadow_distance, shadowBias: 0.2, normalOffsetBias: 0.05, numCascades: 1,
});
sun.setPosition(...spec.sun.from);
sun.lookAt(0, 0, 0);
sun.rotateLocal(90, 0, 0); // PlayCanvas lights shine along their own -Y axis.
app.root.addChild(sun);

const { grid, spacing } = spec.lights;
for (let j = 0; j < grid; j++) {
	for (let i = 0; i < grid; i++) {
		const light = new pc.Entity();
		light.addComponent('light', {
			type: 'omni', color: new pc.Color(...spec.materials[(i + j * grid) % spec.materials.length].color),
			intensity: spec.lights.energy, range: spec.lights.range, falloffMode: pc.LIGHTFALLOFF_INVERSESQUARED, castShadows: false,
		});
		light.setPosition((i - (grid - 1) / 2) * spacing, spec.lights.height, (j - (grid - 1) / 2) * spacing);
		app.root.addChild(light);
	}
}

function makeMaterial(m) {
	const material = new pc.StandardMaterial();
	material.useMetalness = true;
	material.diffuse = new pc.Color(...m.color);
	material.metalness = m.metallic;
	material.gloss = 1 - m.roughness;
	material.update();
	return material;
}

function uniqueMaterial(i) {
	const color = new pc.Color();
	const h = (i * 0.6180339887) % 1 * 6;
	const channel = (n) => 0.9 * (1 - 0.6 * Math.max(0, Math.min(1, Math.min((n + h) % 6, 4 - (n + h) % 6))));
	color.set(channel(5), channel(3), channel(1));
	return makeMaterial({ color: [color.r, color.g, color.b], metallic: i % 2, roughness: 0.3 + 0.5 * ((i * 7) % 13) / 13 });
}

// In tiles, as in Godot, whose Mobile renderer lights a mesh with 8 omni lights at most.
const tiles = spec.floor_tiles;
const tileSize = spec.floor_size / tiles;
const floorMaterial = makeMaterial(spec.floor);
const plane = pc.Mesh.fromGeometry(device, new pc.PlaneGeometry({ halfExtents: new pc.Vec2(tileSize / 2, tileSize / 2), widthSegments: 1, lengthSegments: 1 }));
for (let j = 0; j < tiles; j++) {
	for (let i = 0; i < tiles; i++) {
		const tile = new pc.Entity();
		tile.addComponent('render', { meshInstances: [new pc.MeshInstance(plane, floorMaterial)], castShadows: false });
		tile.setPosition((i - (tiles - 1) / 2) * tileSize, 0, (j - (tiles - 1) / 2) * tileSize);
		app.root.addChild(tile);
	}
}

const meshes = [
	new pc.BoxGeometry(),
	new pc.SphereGeometry({ latitudeBands: 16, longitudeBands: 32 }),
	new pc.TorusGeometry({ tubeRadius: 0.125, ringRadius: 0.375, segments: 24, sides: 12 }),
].map((geometry) => pc.Mesh.fromGeometry(device, geometry));
const materials = spec.materials.map(makeMaterial);
const random = mulberry32(spec.seed);
const objects = [];
for (let i = 0; i < objectCount; i++) {
	const kind = Math.floor(random() * meshes.length);
	const x = (random() - 0.5) * spec.spread;
	const z = (random() - 0.5) * spec.spread;
	const size = 0.4 + random() * 0.8;
	const turn = random() * 2 * Math.PI;
	const material = Math.floor(random() * materials.length);
	const entity = new pc.Entity();
	entity.addComponent('render', { meshInstances: [new pc.MeshInstance(meshes[kind], unique ? uniqueMaterial(i) : materials[material])] });
	entity.setPosition(x, size * 0.5, z);
	entity.setEulerAngles(0, turn * 180 / Math.PI, 0);
	entity.setLocalScale(size, size, size);
	app.root.addChild(entity);
	objects.push({ entity, x, y: size * 0.5, z });
}

const nextRandom = random().toFixed(6); // Equal in both engines if all before it was.
let frame = 0;
function pose() {
	const angle = frame * spec.camera.degrees_per_frame * Math.PI / 180;
	camera.setPosition(Math.sin(angle) * spec.camera.radius, spec.camera.height, Math.cos(angle) * spec.camera.radius);
	camera.lookAt(0, spec.camera.target_height, 0);
	if (moving) {
		for (let i = 0; i < objects.length; i++) {
			const o = objects[i];
			o.entity.setPosition(o.x, o.y + spec.motion.height * (1 + Math.sin(frame * spec.motion.radians_per_frame + i)), o.z);
		}
	}
}
// Warm-up rounds repeat the same views. The round that counts goes on from there
// to views nothing has drawn before, as a moving camera does: with old ones,
// what an engine keeps from frame to frame would look better than it is.
let round = 0;
let counting = false;
let after = 0;
app.on('update', () => {
	if (board.result) {
		after += 1;
		if (after === 5) {
			board.finish();
		}
		return;
	}
	if (counting && frame === spec.frames + countedFrames) {
		board.end(countedFrames);
		return;
	}
	if (!counting && frame === spec.frames) {
		round += 1;
		if (board.settled()) {
			counting = true;
			board.begin({ engine: `PlayCanvas ${pc.version}`, objects: objectCount, random: nextRandom, warm_rounds: round, width: device.width, height: device.height });
		} else if (round === warmRounds) {
			throw new Error('The engine does not settle');
		} else {
			frame = 0;
		}
	}
	pose();
	frame += 1;
});
app.start();
