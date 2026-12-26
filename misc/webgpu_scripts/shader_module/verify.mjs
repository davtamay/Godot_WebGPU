// Compare the module with the exporter, stage by stage.
//
//   node verify.mjs <build_dir> <corpus_dir> [shard/shards] [output_dir]
//
// The corpus holds what one export compiled: <name>.json lists the stages,
// and each has its GLSL, glslang's SPIR-V and the WGSL Tint wrote. The module
// has to reproduce the SPIR-V byte for byte. Tint does not fix the order of
// the functions it writes (two exports differ the same way), so the WGSL has
// to be equal after canonical(), which follows the declarations from the entry
// point and renames identifiers by first use. The exporter also numbers what a
// vertex stage passes to its fragment stage without gaps, for which it needs both;
// at run time the engine does that afterwards. So those numbers are compared by
// their order. Exits 1 otherwise.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

// What the engine passes at run time (LANGUAGE_VERSION in runtime_shaders_webgpu.cpp).
const CLIENT_VERSION = (1 << 22) | (1 << 12);

const [build, corpus, shardText = '0/1', output] = process.argv.slice(2);
const [shard, shards] = shardText.split('/').map(Number);
const factory = createRequire(import.meta.url)(path.resolve(build, 'godot_shader_module.js'));
const wasmBinary = readFileSync(path.join(build, 'godot_shader_module.wasm'));
const entries = JSON.parse(readFileSync(path.join(corpus, 'corpus.json'), 'utf8')).filter((_, i) => i % shards === shard);

// Top-level declarations by name, each a list of tokens.
function declarations(wgsl) {
	const tokens = wgsl.replace(/\/\/[^\n]*/g, '').match(/[A-Za-z_]\w*|0x[\da-fA-F.p+-]+[iufh]?|[\d.]+(?:e[+-]?\d+)?[iufh]?|\S/g);
	const found = new Map();
	let entry = null;
	let start = 0;
	let depth = 0;
	for (let i = 0; i < tokens.length; i++) {
		if (tokens[i] === '{' || tokens[i] === '(') {
			depth++;
		} else if (tokens[i] === '}' || tokens[i] === ')') {
			depth--;
		}
		if (depth || (tokens[i] !== ';' && tokens[i] !== '}')) {
			continue;
		}
		const body = tokens.slice(start, i + 1);
		start = i + 1;
		let at = body.findIndex((t) => ['fn', 'struct', 'var', 'const', 'override', 'alias'].includes(t));
		if (at < 0) {
			found.set(`directive ${body.join(' ')}`, body);
			continue;
		}
		at++;
		if (body[at] === '<') {
			at = body.indexOf('>', at) + 1;
		}
		found.set(body[at], body);
		if (body[0] === '@' && ['vertex', 'fragment', 'compute'].includes(body[1])) {
			entry = body[at];
		}
	}
	return { found, entry };
}

function canonical(wgsl) {
	const { found, entry } = declarations(wgsl);
	const renamed = new Set(found.keys());
	for (const body of found.values()) {
		body.forEach((token, i) => {
			if (/^[A-Za-z_]/.test(token) && (body[i + 1] === ':' || ['var', 'let', 'const'].includes(body[i - 1]))) {
				renamed.add(token);
			}
		});
	}
	const names = new Map();
	const order = [entry];
	const visited = new Set(order);
	const out = [];
	for (let i = 0; i < order.length; i++) {
		for (const token of found.get(order[i])) {
			if (found.has(token) && !visited.has(token)) {
				visited.add(token);
				order.push(token);
			}
			if (renamed.has(token) && !names.has(token)) {
				names.set(token, `n${names.size}`);
			}
			out.push(names.get(token) ?? token);
		}
	}
	// Whatever the entry point does not reach has to match as well.
	const rest = [...found.keys()].filter((name) => !visited.has(name)).sort();
	return `${out.join(' ')}\n${rest.join('\n')}`;
}

// The locations between the two stages, replaced by their rank.
function rankLocations(wgsl) {
	const result = wgsl.match(/@vertex[^{]*->\s*(\w+)\s*\{/);
	const part = wgsl.includes('@vertex') ? result && new RegExp(`struct ${result[1]} \\{[^}]*\\}`) : /@fragment[^{]*?(?=->|\{)/;
	return part ? wgsl.replace(part, (declared) => {
		const numbers = [...declared.matchAll(/@location\((\d+)/g)].map((match) => Number(match[1])).sort((a, b) => a - b);
		return declared.replace(/@location\((\d+)/g, (_, number) => `@location(${numbers.indexOf(Number(number))}`);
	}) : wgsl;
}

// Everything the engine binds by number: resources with their address space and
// type (structs spelled out), and the ids of pipeline constants.
function layout(wgsl) {
	const { found } = declarations(wgsl);
	const spell = (token, depth = 0) => {
		const body = found.get(token);
		if (depth > 8 || !body || body[0] !== 'struct') {
			return token;
		}
		return body.slice(2).map((t, i, all) => (all[i + 1] === ':' ? '' : spell(t, depth + 1))).join(' ');
	};
	const rows = [];
	for (const body of found.values()) {
		if (body[0] === '@' && ['group', 'binding', 'id'].includes(body[1])) {
			const colon = body.indexOf(':');
			rows.push(`${body.slice(0, colon - 1).join(' ')} : ${body.slice(colon + 1).map((t) => spell(t)).join(' ')}`);
		}
	}
	return rows.sort();
}

let module = await factory({ wasmBinary, printErr: () => {} });
const tally = { stages: 0, bindings: 0, layout_equal: 0, spirv_equal: 0, wgsl_equal: 0, wgsl_reordered: 0, failed: 0, crashed: 0 };
const problems = [];
for (const entry of entries) {
	tally.stages++;
	const glsl = readFileSync(path.resolve(corpus, entry.glsl), 'utf8');
	let status;
	try {
		const source = module.stringToNewUTF8(glsl);
		status = module._shader_module_compile(entry.stage, source, CLIENT_VERSION, entry.spirv_version);
		module._free(source);
	} catch (error) {
		tally.crashed++;
		problems.push(`${entry.shader}:${entry.variant} stage ${entry.stage}: ${error}`);
		module = await factory({ wasmBinary, printErr: () => {} });
		continue;
	}
	const read = (pointer, size) => Buffer.from(module.HEAPU8.subarray(pointer, pointer + size));
	const spirv = read(module._shader_module_spirv(), module._shader_module_spirv_size());
	const wgsl = read(module._shader_module_wgsl(), module._shader_module_wgsl_size());
	if (status !== 0) {
		tally.failed++;
		problems.push(`${entry.shader}:${entry.variant} stage ${entry.stage}: status ${status} ${read(module._shader_module_log(), Math.min(300, module._shader_module_log_size()))}`);
		continue;
	}
	if (output) {
		mkdirSync(output, { recursive: true });
		writeFileSync(path.join(output, path.basename(entry.wgsl)), wgsl);
	}
	const sameSpirv = createHash('sha256').update(spirv).digest('hex') === entry.spirv_sha256;
	const text = rankLocations(wgsl.toString());
	const reference = rankLocations(readFileSync(path.resolve(corpus, entry.wgsl), 'utf8'));
	const sameWgsl = text === reference;
	tally.spirv_equal += sameSpirv;
	const rows = layout(text);
	const sameLayout = rows.join('\n') === layout(reference).join('\n');
	tally.bindings += rows.length;
	tally.layout_equal += sameLayout;
	const reordered = !sameWgsl && canonical(text) === canonical(reference);
	tally.wgsl_equal += sameWgsl;
	tally.wgsl_reordered += reordered;
	if (!sameSpirv || !sameLayout || (!sameWgsl && !reordered)) {
		problems.push(`${entry.shader}:${entry.variant} stage ${entry.stage}: ${sameSpirv ? '' : 'SPIR-V '}${sameLayout ? '' : 'bindings '}${sameWgsl || reordered ? '' : 'WGSL '}differs`);
	}
}
console.log(JSON.stringify(tally));
for (const problem of problems.slice(0, 10)) {
	console.log(problem);
}
process.exit(problems.length ? 1 : 0);
