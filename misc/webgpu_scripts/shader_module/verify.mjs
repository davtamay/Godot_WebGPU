// Compare the module with the exporter, for every shader variant of an export.
//
//   node verify.mjs <build_dir> <corpus_dir> [shard/shards] [output_dir]
//
// The corpus holds what one export compiled: corpus.json lists the variants,
// and each stage has its GLSL, glslang's SPIR-V and the WGSL Tint wrote. The module
// has to reproduce the SPIR-V byte for byte. Tint does not fix the order of
// the functions it writes (two exports differ the same way), so the WGSL has
// to be equal after canonical(), which follows the declarations from the entry
// point and renames identifiers by first use. Exits 1 otherwise, and when there
// is nothing to compare.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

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
const tally = { variants: 0, stages: 0, bindings: 0, layout_equal: 0, spirv_equal: 0, wgsl_equal: 0, wgsl_reordered: 0, failed: 0, crashed: 0 };
const problems = [];
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
for (const entry of entries) {
	tally.variants++;
	const name = `${entry.shader}:${entry.variant}`;
	let status;
	try {
		module._shader_module_begin();
		for (const { stage, glsl } of entry.stages) {
			const source = module.stringToNewUTF8(readFileSync(path.resolve(corpus, glsl), 'utf8'));
			module._shader_module_add_stage(stage, source);
			module._free(source);
		}
		status = module._shader_module_compile();
	} catch (error) {
		tally.crashed++;
		problems.push(`${name}: ${error}`);
		module = await factory({ wasmBinary, printErr: () => {} });
		continue;
	}
	const read = (pointer, size) => Buffer.from(module.HEAPU8.subarray(pointer, pointer + size));
	if (status !== 0) {
		tally.failed++;
		problems.push(`${name}: status ${status} ${read(module._shader_module_log(), Math.min(300, module._shader_module_log_size()))}`);
		continue;
	}
	entry.stages.forEach((stage, i) => {
		tally.stages++;
		const spirv = read(module._shader_module_spirv(i), module._shader_module_spirv_size(i));
		const wgsl = read(module._shader_module_wgsl(i), module._shader_module_wgsl_size(i));
		if (output) {
			mkdirSync(output, { recursive: true });
			writeFileSync(path.join(output, path.basename(stage.wgsl)), wgsl);
		}
		const sameSpirv = sha256(spirv) === stage.spirv_sha256;
		const sameWgsl = sha256(wgsl) === stage.wgsl_sha256;
		tally.spirv_equal += sameSpirv;
		const reference = readFileSync(path.resolve(corpus, stage.wgsl), 'utf8');
		const rows = layout(wgsl.toString());
		const sameLayout = rows.join('\n') === layout(reference).join('\n');
		tally.bindings += rows.length;
		tally.layout_equal += sameLayout;
		const reordered = !sameWgsl && canonical(wgsl.toString()) === canonical(reference);
		tally.wgsl_equal += sameWgsl;
		tally.wgsl_reordered += reordered;
		if (!sameSpirv || !sameLayout || (!sameWgsl && !reordered)) {
			problems.push(`${name} stage ${stage.stage}: ${sameSpirv ? '' : 'SPIR-V '}${sameLayout ? '' : 'bindings '}${sameWgsl || reordered ? '' : 'WGSL '}differs`);
		}
	});
}
if (!tally.stages) {
	problems.push('No stages to compare: the corpus is empty.');
}
console.log(JSON.stringify(tally));
for (const problem of problems.slice(0, 10)) {
	console.log(problem);
}
process.exit(problems.length ? 1 : 0);
