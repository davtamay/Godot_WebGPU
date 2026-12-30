/**************************************************************************/
/*  export_plugin.cpp                                                     */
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

#include "export_plugin.h"

#include "engine_splitter.h"

#include "logo_svg.gen.h"
#include "run_icon_svg.gen.h"

#include "core/config/project_settings.h"
#include "core/crypto/crypto_core.h"
#include "core/io/compression.h"
#include "core/io/config_file.h"
#include "core/io/dir_access.h"
#include "core/io/file_access_pack.h"
#include "core/io/json.h"
#include "core/io/marshalls.h"
#include "core/io/resource_format_binary.h"
#include "core/io/resource_loader.h"
#include "core/io/resource_uid.h"
#include "core/io/zip_io.h"
#include "core/object/worker_thread_pool.h"
#include "core/os/os.h"
#include "core/version.h"
#include "editor/editor_string_names.h"
#include "editor/export/editor_export.h"
#include "editor/file_system/editor_paths.h"
#include "editor/import/resource_importer_texture_settings.h"
#include "editor/settings/editor_settings.h"
#include "editor/shader/shader_baker/shader_baker_export_plugin_platform_webgpu.h"

#ifdef BROTLI_ENABLED
#include <brotli/encode.h>
#endif

namespace {
// Overrides the "compression/mode" option of any preset, for quick test exports
// (misc/webgpu_scripts/preview-web.mjs).
static const char *ENV_COMPRESSION_MODE = "GODOT_WEB_COMPRESSION_MODE";
// Values of the "compression/mode" export option.
enum WebCompressionMode {
	COMPRESSION_DISABLED,
	COMPRESSION_GZIP,
	COMPRESSION_BROTLI,
};
} // namespace
#include "editor/themes/editor_scale.h"
#include "scene/resources/compressed_texture.h"
#include "scene/resources/image_texture.h"
#include "servers/display/display_server.h"
#include "servers/rendering/rendering_device.h"

#include "modules/modules_enabled.gen.h" // For mono.
#include "modules/svg/image_loader_svg.h"

Error EditorExportPlatformWeb::_extract_template(const String &p_template, const String &p_dir, const String &p_name, bool pwa) {
	Ref<FileAccess> io_fa;
	zlib_filefunc64_def io = zipio_create_io(&io_fa);
	unzFile pkg = unzOpen2_64(p_template.utf8().get_data(), &io);

	if (!pkg) {
		add_message(EXPORT_MESSAGE_ERROR, TTR("Prepare Templates"), vformat(TTR("Could not open template for export: \"%s\"."), p_template));
		return ERR_FILE_NOT_FOUND;
	}

	if (unzGoToFirstFile(pkg) != UNZ_OK) {
		add_message(EXPORT_MESSAGE_ERROR, TTR("Prepare Templates"), vformat(TTR("Invalid export template: \"%s\"."), p_template));
		unzClose(pkg);
		return ERR_FILE_CORRUPT;
	}

	do {
		//get filename
		unz_file_info64 info;
		char fname[16384];
		unzGetCurrentFileInfo64(pkg, &info, fname, 16384, nullptr, 0, nullptr, 0);

		String file = String::utf8(fname);

		// Skip folders.
		if (file.ends_with("/")) {
			continue;
		}

		// Skip service worker and offline page if not exporting pwa.
		if (!pwa && (file == "godot.service.worker.js" || file == "godot.offline.html")) {
			continue;
		}
		Vector<uint8_t> data;
		data.resize(info.uncompressed_size);

		//read
		unzOpenCurrentFile(pkg);
		unzReadCurrentFile(pkg, data.ptrw(), data.size());
		unzCloseCurrentFile(pkg);

		//write
		String dst = p_dir.path_join(file.replace("godot", p_name));
		Ref<FileAccess> f = FileAccess::open(dst, FileAccess::WRITE);
		if (f.is_null()) {
			add_message(EXPORT_MESSAGE_ERROR, TTR("Prepare Templates"), vformat(TTR("Could not write file: \"%s\"."), dst));
			unzClose(pkg);
			return ERR_FILE_CANT_WRITE;
		}
		f->store_buffer(data.ptr(), data.size());

	} while (unzGoToNextFile(pkg) == UNZ_OK);
	unzClose(pkg);
	return OK;
}

// Passed to the page with the file sizes (see _order_pack_for_start).
static constexpr const char *MAIN_PACK_START = "main pack start";
// The same for the version of the shader module the export contains, if any.
static constexpr const char *SHADER_MODULE_VERSION = "shader module version";

// Values of the option shader_baker/missing_shaders.
enum MissingShaders {
	MISSING_SHADERS_ERROR,
	MISSING_SHADERS_COMPILE,
};
static constexpr const char *MAIN_PACK_SCENE = "main pack scene";
static constexpr const char *MAIN_PACK_PARTS = "main pack parts";
static constexpr const char *XR_PACK_HASH = "xr pipeline sha256";

static String _adaptive_session_mode(const Ref<EditorExportPreset> &p_preset) {
	switch (int(p_preset->get("webgpu/adaptive_delivery"))) {
		case 1:
			return "vr";
		case 2:
			return "ar";
		case 3:
			return "either";
		default:
			return String();
	}
}

// Match the worker's bounded part layout. Keep the original PCK as a fallback.
// Reusing an existing content-addressed part also requires checking its bytes.
static Error _export_webgpu_parts(const String &p_path, Array &r_parts) {
	constexpr uint64_t part_size = 8 * 1024 * 1024;
	Ref<FileAccess> input = FileAccess::open(p_path, FileAccess::READ);
	ERR_FAIL_COND_V(input.is_null(), ERR_FILE_CANT_READ);
	const uint64_t size = input->get_length();
	if (size <= part_size || size > 256 * part_size) {
		return OK;
	}
	Vector<uint8_t> data;
	data.resize(part_size);
	for (uint64_t at = 0; at < size; at += part_size) {
		const uint64_t length = MIN(part_size, size - at);
		ERR_FAIL_COND_V(input->get_buffer(data.ptrw(), length) != length, ERR_FILE_CANT_READ);
		uint8_t digest[32];
		ERR_FAIL_COND_V(CryptoCore::sha256(data.ptr(), length, digest) != OK, FAILED);
		const String hash = String::hex_encode_buffer(digest, 32);
		const String target = p_path + "." + hash + ".pck";
		if (!FileAccess::exists(target) || FileAccess::get_sha256(target) != hash) {
			Ref<FileAccess> output = FileAccess::open(target, FileAccess::WRITE);
			ERR_FAIL_COND_V(output.is_null() || !output->store_buffer(data.ptr(), length), ERR_FILE_CANT_WRITE);
			output.unref();
			ERR_FAIL_COND_V(FileAccess::get_sha256(target) != hash, ERR_FILE_CANT_WRITE);
		}
		r_parts.push_back(hash);
	}
	return OK;
}

static uint64_t _align(uint64_t p_value, uint64_t p_alignment) {
	return (p_value + p_alignment - 1) / p_alignment * p_alignment;
}

struct ResourceBlocks {
	static constexpr uint32_t SIZE = 4 * 1024 * 1024;
	const uint8_t *data = nullptr;
	uint32_t size = 0;
	LocalVector<Vector<uint8_t>> blocks;

	void compress(uint32_t p_index, void *p_userdata) {
		const uint32_t from = p_index * SIZE;
		const uint32_t length = MIN(SIZE, size - from);
		Vector<uint8_t> &block = blocks[p_index];
		block.resize(Compression::get_max_compressed_buffer_size(length, Compression::MODE_ZSTD));
		block.resize(MAX(0, Compression::compress(block.ptrw(), data + from, length, Compression::MODE_ZSTD)));
	}
};

// A binary resource (without its mark) lists where in the file each resource it
// contains starts. Makes those places p_by bytes earlier; false when the file
// is not laid out as ResourceLoaderBinary::open() expects.
static bool _move_resource_offsets(Vector<uint8_t> &r_resource, uint64_t p_by) {
	constexpr uint32_t KNOWN_FORMAT = 6; // FORMAT_VERSION in resource_format_binary.cpp.
	uint8_t *data = r_resource.ptrw();
	const uint64_t size = r_resource.size();
	uint64_t at = 0;
	bool valid = true;
	auto skip = [&](uint64_t p_bytes) {
		valid = valid && p_bytes <= size - at;
		at += valid ? p_bytes : 0;
	};
	auto get_32 = [&]() -> uint32_t {
		const uint64_t from = at;
		skip(4);
		return valid ? decode_uint32(data + from) : 0;
	};
	if (get_32() != 0) {
		return false; // Big endian.
	}
	skip(4 + 4 + 4); // Size of a real, version.
	if (get_32() > KNOWN_FORMAT) {
		return false;
	}
	skip(get_32()); // Type.
	if (get_32() != 0 || get_32() != 0) {
		return false; // Import metadata, from old versions.
	}
	const uint32_t flags = get_32();
	skip(8); // UID.
	if (flags & ResourceFormatSaverBinaryInstance::FORMAT_FLAG_HAS_SCRIPT_CLASS) {
		skip(get_32());
	}
	skip(4 * ResourceFormatSaverBinaryInstance::RESERVED_FIELDS);
	for (uint32_t count = get_32(); valid && count > 0; count--) {
		skip(get_32()); // Names.
	}
	for (uint32_t count = get_32(); valid && count > 0; count--) {
		skip(get_32()); // Type and path of what it refers to.
		skip(get_32());
		if (flags & ResourceFormatSaverBinaryInstance::FORMAT_FLAG_UIDS) {
			skip(8);
		}
	}
	const uint32_t resources = get_32();
	for (uint32_t i = 0; valid && i < resources; i++) {
		skip(get_32()); // Path.
		const uint64_t from = at;
		skip(8);
		if (!valid) {
			break;
		}
		const uint64_t offset = decode_uint64(data + from);
		if (offset < p_by || offset - p_by >= size) {
			return false;
		}
		encode_uint64(offset - p_by, data + from);
	}
	return valid && resources > 0;
}

// Compressed resources are saved in blocks of 4 KB, each compressed by itself,
// which leaves them a third larger than they need to be. Returns the resource
// in large blocks, which any version reads, or nothing if that does not help.
static Vector<uint8_t> _compress_resource(const uint8_t *p_data, uint64_t p_size, bool p_compress_plain) {
	constexpr uint32_t HEADER_SIZE = 16;
	constexpr uint64_t WORTH_IT = 64 * 1024;
	if (p_size < WORTH_IT || p_size > UINT32_MAX) {
		return Vector<uint8_t>();
	}
	Vector<uint8_t> plain;
	if (memcmp(p_data, "RSCC", 4) == 0) {
		const Compression::Mode mode = (Compression::Mode)decode_uint32(p_data + 4);
		const uint32_t block_size = decode_uint32(p_data + 8);
		const uint32_t total = decode_uint32(p_data + 12);
		ERR_FAIL_COND_V(block_size == 0, Vector<uint8_t>());
		const uint32_t count = total / block_size + 1;
		uint64_t at = HEADER_SIZE + (uint64_t)count * 4;
		plain.resize(total);
		for (uint32_t i = 0; i < count; i++) {
			const uint32_t stored = decode_uint32(p_data + HEADER_SIZE + i * 4);
			const uint32_t length = i == count - 1 ? total % block_size : block_size;
			ERR_FAIL_COND_V(at + stored > p_size, Vector<uint8_t>());
			if (length > 0) {
				ERR_FAIL_COND_V(Compression::decompress(plain.ptrw() + (uint64_t)i * block_size, length, p_data + at, stored, mode) != length, Vector<uint8_t>());
			}
			at += stored;
		}
	} else if (p_compress_plain && memcmp(p_data, "RSRC", 4) == 0) {
		plain.resize(p_size - 4); // The compressed form leaves this mark out.
		memcpy(plain.ptrw(), p_data + 4, p_size - 4);
		if (!_move_resource_offsets(plain, 4)) {
			return Vector<uint8_t>();
		}
	} else {
		return Vector<uint8_t>();
	}

	ResourceBlocks blocks;
	blocks.data = plain.ptr();
	blocks.size = plain.size();
	blocks.blocks.resize(blocks.size / ResourceBlocks::SIZE + 1);
	// An export is a release step, so trade time for bytes (see _precompress_file).
	const int previous_level = Compression::zstd_level;
	Compression::zstd_level = 19;
	const WorkerThreadPool::GroupID group = WorkerThreadPool::get_singleton()->add_template_group_task(&blocks, &ResourceBlocks::compress, (void *)nullptr, blocks.blocks.size(), -1, true, "WebExportCompressResource");
	WorkerThreadPool::get_singleton()->wait_for_group_task_completion(group);
	Compression::zstd_level = previous_level;

	uint64_t stored = HEADER_SIZE + blocks.blocks.size() * 4 + 4;
	for (const Vector<uint8_t> &block : blocks.blocks) {
		ERR_FAIL_COND_V(block.is_empty(), Vector<uint8_t>());
		stored += block.size();
	}
	if (stored >= p_size) {
		return Vector<uint8_t>();
	}
	Vector<uint8_t> result;
	result.resize(stored);
	uint8_t *out = result.ptrw();
	memcpy(out, "RSCC", 4);
	encode_uint32(Compression::MODE_ZSTD, out + 4);
	encode_uint32(ResourceBlocks::SIZE, out + 8);
	encode_uint32(blocks.size, out + 12);
	uint64_t at = HEADER_SIZE + blocks.blocks.size() * 4;
	for (uint32_t i = 0; i < blocks.blocks.size(); i++) {
		encode_uint32(blocks.blocks[i].size(), out + HEADER_SIZE + i * 4);
		memcpy(out + at, blocks.blocks[i].ptr(), blocks.blocks[i].size());
		at += blocks.blocks[i].size();
	}
	memcpy(out + at, "RSCC", 4);
	return result;
}

// Takes the sizes above p_limit out of a texture for the graphics card, if it
// has any: r_large gets those, for CompressedTexture2D to add later.
static Vector<uint8_t> _split_texture(const uint8_t *p_data, uint64_t p_size, int p_limit, Vector<uint8_t> &r_large) {
	constexpr uint32_t IMAGE = CompressedTexture2D::IMAGE_OFFSET;
	constexpr uint32_t DATA = IMAGE + 16;
	if (p_limit <= 0 || p_size < DATA || memcmp(p_data, "GST2", 4) != 0 || decode_uint32(p_data + 4) > CompressedTexture2D::FORMAT_VERSION || decode_uint32(p_data + IMAGE) != CompressedTexture2D::DATA_FORMAT_IMAGE) {
		return Vector<uint8_t>();
	}
	const int width = decode_uint16(p_data + IMAGE + 4);
	const int height = decode_uint16(p_data + IMAGE + 6);
	const uint32_t mipmaps = decode_uint32(p_data + IMAGE + 8);
	const uint32_t format = decode_uint32(p_data + IMAGE + 12);
	switch (format) {
		// Skies: their light is worked out once, from what is there then.
		case Image::FORMAT_RF:
		case Image::FORMAT_RGF:
		case Image::FORMAT_RGBF:
		case Image::FORMAT_RGBAF:
		case Image::FORMAT_RH:
		case Image::FORMAT_RGH:
		case Image::FORMAT_RGBH:
		case Image::FORMAT_RGBAH:
		case Image::FORMAT_RGBE9995:
		case Image::FORMAT_BPTC_RGBF:
		case Image::FORMAT_BPTC_RGBFU:
		case Image::FORMAT_ASTC_4x4_HDR:
		case Image::FORMAT_ASTC_8x8_HDR:
		case Image::FORMAT_ASTC_6x6_HDR:
			return Vector<uint8_t>();
		default:
			break;
	}
	if (mipmaps == 0 || format >= Image::FORMAT_MAX || (uint64_t)Image::get_image_data_size(width, height, (Image::Format)format, true) != p_size - DATA) {
		return Vector<uint8_t>();
	}
	uint32_t levels = 0;
	// A texture's own size has to be whole blocks.
	while (MAX(width, height) >> levels > p_limit && ((width >> (levels + 1)) % 4) == 0 && ((height >> (levels + 1)) % 4) == 0 && (width >> (levels + 1)) > 0 && (height >> (levels + 1)) > 0) {
		levels++;
	}
	if (levels == 0) {
		return Vector<uint8_t>();
	}
	const uint64_t taken = Image::get_image_mipmap_offset(width, height, (Image::Format)format, levels);
	r_large.resize(8 + taken);
	encode_uint32(width, r_large.ptrw());
	encode_uint32(height, r_large.ptrw() + 4);
	memcpy(r_large.ptrw() + 8, p_data + DATA, taken);
	Vector<uint8_t> small;
	small.resize(p_size - taken);
	uint8_t *out = small.ptrw();
	memcpy(out, p_data, DATA);
	encode_uint32(levels, out + CompressedTexture2D::LARGE_SIZES_OFFSET);
	encode_uint16(width >> levels, out + IMAGE + 4);
	encode_uint16(height >> levels, out + IMAGE + 6);
	encode_uint32(mipmaps - levels, out + IMAGE + 8);
	memcpy(out + DATA, p_data + DATA + taken, p_size - DATA - taken);
	return small;
}

// Rewrites the pack in the order the game needs it: its directory, the files
// the engine reads before it loads the project (up to r_start), those of the
// main scene (up to r_scene), all others, and last the largest sizes of the
// textures. The loader starts the engine and the project when their part has
// arrived (see preloadStreamed in preloader.js). Both stay 0 when the pack was
// left as it is.
void EditorExportPlatformWeb::_order_pack_for_start(const Ref<EditorExportPreset> &p_preset, const String &p_path, bool p_streamed, uint64_t &r_start, uint64_t &r_scene) {
	constexpr uint64_t HEADER_SIZE = 24 + 8 + 8 + 64;
	constexpr uint64_t ALIGNMENT = 16;
	constexpr uint64_t SMALL_FILE = 16 * 1024;
	const Vector<uint8_t> src = FileAccess::get_file_as_bytes(p_path);
	const uint8_t *data = src.ptr();
	const uint64_t size = src.size();
	if (size < HEADER_SIZE || decode_uint32(data) != PACK_HEADER_MAGIC || decode_uint32(data + 4) != PACK_FORMAT_VERSION_V4 || decode_uint32(data + 20) != PACK_REL_FILEBASE) {
		return; // Includes an encrypted directory.
	}
	const uint64_t file_base = decode_uint64(data + 24);
	const uint64_t directory = decode_uint64(data + 32);
	ERR_FAIL_COND(file_base > directory || directory + 4 > size);

	struct PackedFile {
		String path;
		CharString name;
		uint64_t offset = 0;
		uint64_t size = 0;
		uint8_t md5[16] = {};
		uint32_t flags = 0;
		int64_t content = -1; // Index of what replaces it.
	};
	struct Content {
		Vector<uint8_t> bytes;
		int64_t large = -1; // Index of the file with the sizes taken out.
	};
	LocalVector<PackedFile> files;
	LocalVector<Content> contents;
	HashMap<String, uint32_t> indices;
	RBMap<uint64_t, uint64_t> ends; // By offset. As stored, which encryption makes larger than the size.
	uint64_t at = directory + 4;
	const uint32_t entry_count = decode_uint32(data + directory);
	for (uint32_t i = 0; i < entry_count; i++) {
		ERR_FAIL_COND(at + 4 > size);
		const uint32_t length = decode_uint32(data + at);
		at += 4;
		ERR_FAIL_COND(at + length + 36 > size);
		PackedFile file;
		file.path = String::utf8((const char *)data + at, strnlen((const char *)data + at, length));
		file.name = file.path.utf8();
		file.path = file.path.trim_prefix("res://");
		at += length;
		file.offset = decode_uint64(data + at);
		file.size = decode_uint64(data + at + 8);
		memcpy(file.md5, data + at + 16, 16);
		file.flags = decode_uint32(data + at + 32);
		at += 36;
		ERR_FAIL_COND(file_base + file.offset + file.size > directory);
		ends.insert(file.offset, 0);
		if (indices.has(file.path)) {
			// An export plugin added a file that was in the export already. The game reads the first one of a main pack.
			continue;
		}
		indices.insert(file.path, files.size());
		files.push_back(file);
	}
	ERR_FAIL_COND(at != size);
	for (RBMap<uint64_t, uint64_t>::Element *E = ends.front(); E; E = E->next()) {
		E->value() = E->next() ? E->next()->key() : directory - file_base;
	}

	const uint32_t count = files.size(); // Without the ones added below.
	const bool compress_plain = (int)p_preset->get_or_env("compression/mode", ENV_COMPRESSION_MODE) == COMPRESSION_DISABLED;
	const int first_texture_size = p_streamed ? (int)p_preset->get("textures/size_at_start") : 0;
	HashMap<uint64_t, int64_t> replaced; // By offset: files with the same content share it.
	for (uint32_t i = 0; i < count; i++) {
		if (files[i].flags != 0 || files[i].size == 0) {
			continue;
		}
		if (const int64_t *content = replaced.getptr(files[i].offset)) {
			files[i].content = *content;
			continue;
		}
		const uint8_t *bytes = data + file_base + files[i].offset;
		Content content;
		Vector<uint8_t> large;
		content.bytes = _split_texture(bytes, files[i].size, first_texture_size, large);
		if (content.bytes.is_empty()) {
			content.bytes = _compress_resource(bytes, files[i].size, compress_plain);
		} else {
			PackedFile file;
			file.path = files[i].path + CompressedTexture2D::LARGE_SIZES_SUFFIX;
			file.name = (String::utf8(files[i].name.get_data()) + CompressedTexture2D::LARGE_SIZES_SUFFIX).utf8();
			file.content = contents.size();
			content.large = files.size();
			files.push_back(file);
			Content sizes;
			sizes.bytes = large;
			contents.push_back(sizes);
		}
		if (!content.bytes.is_empty()) {
			files[i].content = contents.size();
			contents.push_back(content);
		}
		replaced.insert(files[i].offset, files[i].content);
	}

	LocalVector<uint32_t> order;
	HashSet<uint32_t> ordered;
	auto add_file = [&](const String &p_file) {
		const uint32_t *index = indices.getptr(p_file);
		if (index && !ordered.has(*index)) {
			ordered.insert(*index);
			order.push_back(*index);
		}
	};
	// With everything the resources refer to, and what scripts name in r_named.
	HashSet<String> seen;
	auto add_resources = [&](List<String> &p_resources, List<String> *r_named, List<String> *r_literal_dependencies = nullptr) {
		while (!p_resources.is_empty()) {
			String resource = p_resources.front()->get();
			p_resources.pop_front();
			if (r_literal_dependencies) {
				// Script strings are only guesses. Reject project escapes before probing files.
				resource = ResourceUID::ensure_path_nocheck(resource).simplify_path();
				if (!resource.begins_with("res://") || resource == "res://.." || resource.begins_with("res://../")) {
					continue;
				}
			} else {
				if (resource.contains("::")) {
					resource = resource.get_slice("::", 2); // uid::type::path
				}
				resource = ResourceUID::ensure_path(resource);
			}
			if (resource.is_empty() || seen.has(resource)) {
				continue;
			}
			// Keep pack-only entries and redirects below, even without a source file.
			// A missing guess must not suppress a later authored dependency.
			if (!r_literal_dependencies || FileAccess::exists(resource) || ResourceLoader::exists(resource)) {
				seen.insert(resource);
				ResourceLoader::get_dependencies(resource, r_literal_dependencies ? r_literal_dependencies : &p_resources);
			}
			if (r_named && resource.get_extension() == "gd") {
				const PackedStringArray parts = FileAccess::get_file_as_string(resource).split("\"");
				for (const String &part : parts) {
					if (part.begins_with("res://") || part.begins_with("uid://")) {
						r_named->push_back(part);
					}
				}
			}
			const String path = resource.trim_prefix("res://");
			add_file(path);
			for (const char *redirect : { ".import", ".remap" }) {
				const uint32_t *index = indices.getptr(path + redirect);
				if (!index) {
					continue;
				}
				add_file(path + redirect);
				Ref<ConfigFile> config;
				config.instantiate();
				if (config->parse(String::utf8((const char *)data + file_base + files[*index].offset, files[*index].size)) != OK || !config->has_section("remap")) {
					continue;
				}
				for (const String &key : config->get_section_keys("remap")) {
					if (key.begins_with("path")) {
						add_file(String(config->get_value("remap", key)).trim_prefix("res://"));
					}
				}
			}
		}
	};

	// What the engine reads by itself, and what the project settings make it
	// load: anything missing here is still found, but makes the start wait.
	for (const char *file : { "project.binary", ".godot/global_script_class_cache.cfg", ".godot/uid_cache.bin", ".godot/extension_list.cfg", "webgpu_pipelines.keys", ".godot/webgpu/shader_hashes" }) {
		add_file(file);
	}
	List<String> resources;
	for (const char *setting : { "application/boot_splash/image", "display/mouse_cursor/custom_image", "gui/theme/custom", "gui/theme/custom_font" }) {
		resources.push_back(get_project_setting(p_preset, setting));
	}
	for (const String &translation : PackedStringArray(get_project_setting(p_preset, "internationalization/locale/translations"))) {
		resources.push_back(translation);
	}
	add_resources(resources, nullptr);
	for (uint32_t i = 0; i < count; i++) {
		if (files[i].path.begins_with(".godot/shader_cache/")) {
			add_file(files[i].path);
		}
	}
	const uint32_t start_count = order.size();

	// The main scene. Again, whatever is missing is waited for when it is read.
	List<String> named;
	for (const KeyValue<StringName, ProjectSettings::AutoloadInfo> &autoload : ProjectSettings::get_singleton()->get_autoload_list()) {
		resources.push_back(autoload.value.path);
	}
	resources.push_back(get_project_setting(p_preset, "application/run/main_scene"));
	add_resources(resources, &named);
	for (uint32_t i = 0; i < count; i++) {
		if (files[i].size < SMALL_FILE) {
			add_file(files[i].path);
		}
	}
	const uint32_t scene_count = order.size();
	// Only direct script literals are heuristic. Follow their dependencies normally.
	add_resources(named, nullptr, &resources);
	add_resources(resources, nullptr);
	for (uint32_t i = 0; i < count; i++) {
		add_file(files[i].path);
	}
	for (uint32_t i = 0; i < count; i++) {
		const int64_t content = files[order[i]].content;
		if (content >= 0 && contents[content].large >= 0 && !ordered.has(contents[content].large)) {
			ordered.insert(contents[content].large);
			order.push_back(contents[content].large);
		}
	}
	ERR_FAIL_COND(order.size() != files.size());

	uint64_t directory_size = 4;
	uint64_t total = 0;
	for (const PackedFile &file : files) {
		directory_size += 4 + _align(file.name.length(), 4) + 36;
		total += ALIGNMENT + (file.content >= 0 ? contents[file.content].bytes.size() : ends[file.offset] - file.offset);
	}
	const uint64_t new_base = _align(HEADER_SIZE + directory_size, ALIGNMENT);
	Vector<uint8_t> dst;
	dst.resize(new_base + total);
	uint8_t *out = dst.ptrw();
	memset(out, 0, dst.size());

	uint64_t start_end = 0;
	uint64_t scene_end = 0;
	uint64_t end = new_base;
	HashMap<uint64_t, uint64_t> moved; // Unchanged files by offset, others by content.
	HashMap<int64_t, uint64_t> placed;
	for (uint32_t i = 0; i < order.size(); i++) {
		if (i == start_count) {
			start_end = end;
		}
		if (i == scene_count) {
			scene_end = end;
		}
		PackedFile &file = files[order[i]];
		const uint64_t *offset = file.content >= 0 ? placed.getptr(file.content) : moved.getptr(file.offset);
		if (!offset) {
			uint64_t stored = 0;
			if (file.content >= 0) {
				const Vector<uint8_t> &bytes = contents[file.content].bytes;
				stored = bytes.size();
				memcpy(out + end, bytes.ptr(), stored);
				offset = &placed.insert(file.content, end - new_base)->value;
			} else {
				stored = ends[file.offset] - file.offset;
				memcpy(out + end, data + file_base + file.offset, stored);
				offset = &moved.insert(file.offset, end - new_base)->value;
			}
			end = _align(end + stored, ALIGNMENT);
		}
		if (file.content >= 0) {
			file.size = contents[file.content].bytes.size();
		}
		file.offset = *offset;
	}
	for (PackedFile &file : files) {
		if (file.content < 0) {
			continue;
		}
		uint8_t *bytes = out + new_base + file.offset;
		if (contents[file.content].large >= 0) {
			// Where the rest of the texture ends, so the game knows when it is there.
			const PackedFile &large = files[contents[file.content].large];
			encode_uint64(new_base + large.offset + large.size, bytes + CompressedTexture2D::LARGE_SIZES_OFFSET + 4);
		}
		CryptoCore::md5(bytes, file.size, file.md5);
	}

	memcpy(out, data, HEADER_SIZE);
	encode_uint64(new_base, out + 24);
	encode_uint64(HEADER_SIZE, out + 32);
	uint8_t *entry = out + HEADER_SIZE;
	entry += encode_uint32(files.size(), entry);
	for (const PackedFile &file : files) {
		const uint32_t length = _align(file.name.length(), 4);
		entry += encode_uint32(length, entry);
		memcpy(entry, file.name.get_data(), file.name.length());
		entry += length;
		entry += encode_uint64(file.offset, entry);
		entry += encode_uint64(file.size, entry);
		memcpy(entry, file.md5, 16);
		entry += 16;
		entry += encode_uint32(file.flags, entry);
	}
	Ref<FileAccess> f = FileAccess::open(p_path, FileAccess::WRITE);
	ERR_FAIL_COND(f.is_null());
	f->store_buffer(out, end);
	if (p_streamed) {
		r_start = start_end;
		r_scene = scene_end > 0 ? scene_end : end;
	}
}

Error EditorExportPlatformWeb::_precompress_file(const String &p_path, int p_mode, uint64_t &r_raw, uint64_t &r_compressed) {
	Vector<uint8_t> src;
	{
		Ref<FileAccess> f = FileAccess::open(p_path, FileAccess::READ);
		if (f.is_null()) {
			return ERR_FILE_CANT_OPEN;
		}
		src.resize(f->get_length());
		if (src.size() > 0) {
			f->get_buffer(src.ptrw(), src.size());
		}
	}
	r_raw = src.size();

	Vector<uint8_t> dst;
	String extension;
	if (p_mode == COMPRESSION_GZIP) {
		extension = ".gz";
		// The export is a release step, so trade time for bytes; the level is a
		// global default that other callers rely on, hence the restore.
		const int previous_level = Compression::gzip_level;
		Compression::gzip_level = 9;
		const int64_t bound = Compression::get_max_compressed_buffer_size(src.size(), Compression::MODE_GZIP);
		dst.resize(bound);
		const int64_t written = Compression::compress(dst.ptrw(), src.ptr(), src.size(), Compression::MODE_GZIP);
		Compression::gzip_level = previous_level;
		if (written < 0) {
			return ERR_INVALID_DATA;
		}
		dst.resize(written);
	} else {
#ifdef BROTLI_ENABLED
		extension = ".br";
		size_t written = BrotliEncoderMaxCompressedSize(src.size());
		dst.resize(written);
		// The window stays at the default: a browser decoding Content-Encoding
		// br is not required to accept the large-window variant.
		const BROTLI_BOOL ok = BrotliEncoderCompress(BROTLI_MAX_QUALITY, BROTLI_DEFAULT_WINDOW, BROTLI_MODE_GENERIC,
				src.size(), src.ptr(), &written, dst.ptrw());
		if (!ok) {
			return ERR_INVALID_DATA;
		}
		dst.resize(written);
#else
		return ERR_UNAVAILABLE;
#endif
	}
	r_compressed = dst.size();
	return _write_or_error(dst.ptr(), dst.size(), p_path + extension);
}

Error EditorExportPlatformWeb::_write_or_error(const uint8_t *p_content, int p_size, String p_path) {
	Ref<FileAccess> f = FileAccess::open(p_path, FileAccess::WRITE);
	if (f.is_null()) {
		add_message(EXPORT_MESSAGE_ERROR, TTR("Export"), vformat(TTR("Could not write file: \"%s\"."), p_path));
		return ERR_FILE_CANT_WRITE;
	}
	f->store_buffer(p_content, p_size);
	return OK;
}

void EditorExportPlatformWeb::_replace_strings(const HashMap<String, String> &p_replaces, Vector<uint8_t> &r_template) {
	String str_template = String::utf8(reinterpret_cast<const char *>(r_template.ptr()), r_template.size());
	String out;
	Vector<String> lines = str_template.split("\n");
	for (int i = 0; i < lines.size(); i++) {
		String current_line = lines[i];
		for (const KeyValue<String, String> &E : p_replaces) {
			current_line = current_line.replace(E.key, E.value);
		}
		out += current_line + "\n";
	}
	CharString cs = out.utf8();
	r_template.resize(cs.length());
	for (int i = 0; i < cs.length(); i++) {
		r_template.write[i] = cs[i];
	}
}

// Leaves the export as it is, with a message, whenever the engine cannot be split.
void EditorExportPlatformWeb::_split_engine(const Ref<EditorExportPreset> &p_preset, const String &p_base_path, Dictionary &r_file_sizes) {
	const String engine = p_base_path + ".wasm";
	const String recorder = p_base_path + ".recorder.wasm";
	const String rest = p_base_path + ".rest.wasm";
	for (const String &stale : { recorder, rest, rest + ".gz", rest + ".br" }) {
		if (FileAccess::exists(stale)) {
			DirAccess::remove_absolute(stale);
		}
	}
	if (get_project_setting(p_preset, "rendering/rendering_device/driver.web") != "webgpu" || (bool)p_preset->get("variant/thread_support") || (bool)p_preset->get("variant/extensions_support")) {
		add_message(EXPORT_MESSAGE_WARNING, TTR("Fast Start"), TTR("Fast Start needs the WebGPU driver and an engine without thread and extension support. The engine was exported in one piece."));
		return;
	}
	if (!WebEngineSplitter::has_tools()) {
		add_message(EXPORT_MESSAGE_WARNING, TTR("Fast Start"), TTR("Fast Start needs wasm-split and wasm-dis. Copy them from upstream/bin of an Emscripten SDK next to the editor, or name their folder in GODOT_WEBGPU_TRIM_TOOLS. The engine was exported in one piece."));
		return;
	}
	const uint64_t size = FileAccess::get_size(engine);
	const Vector<String> recordings = WebEngineSplitter::find_recordings("res://");
	String problem = TTR("There is no recording of this game yet.");
	if (!recordings.is_empty()) {
		problem = String();
		if (WebEngineSplitter::split(engine, rest, recordings, problem) == OK) {
			r_file_sizes[engine.get_file()] = (uint64_t)FileAccess::get_size(engine);
			r_file_sizes[rest.get_file()] = (uint64_t)FileAccess::get_size(rest);
			add_message(EXPORT_MESSAGE_INFO, TTR("Fast Start"), vformat(TTR("The game starts with %s of the engine's %s."), String::humanize_size(FileAccess::get_size(engine)), String::humanize_size(size)));
			return;
		}
		if (FileAccess::exists(rest)) {
			DirAccess::remove_absolute(rest);
		}
	}
	String error;
	if (WebEngineSplitter::instrument(engine, recorder, error) != OK) {
		add_message(EXPORT_MESSAGE_WARNING, TTR("Fast Start"), problem + " " + error);
		return;
	}
	add_message(EXPORT_MESSAGE_WARNING, TTR("Fast Start"), problem + " " + vformat(TTR("Open this export with ?recordengine at the end of the address, play the first minute, press \"Save engine recording\", put the file into the project folder and export again. Delete %s before you publish."), recorder.get_file()));
}

void EditorExportPlatformWeb::_fix_html(Vector<uint8_t> &p_html, const Ref<EditorExportPreset> &p_preset, const String &p_name, bool p_debug, BitField<EditorExportPlatform::DebugFlags> p_flags, const Vector<SharedObject> p_shared_objects, const Dictionary &p_file_sizes) {
	// Engine.js config
	Dictionary config;
	Array libs;
	for (int i = 0; i < p_shared_objects.size(); i++) {
		libs.push_back(p_shared_objects[i].path.get_file());
	}
	Vector<String> flags = gen_export_flags(p_flags & (~DEBUG_FLAG_DUMB_CLIENT));
	Array args;
	for (int i = 0; i < flags.size(); i++) {
		args.push_back(flags[i]);
	}
	config["canvasResizePolicy"] = p_preset->get("html/canvas_resize_policy");
	config["experimentalVK"] = p_preset->get("html/experimental_virtual_keyboard");
	config["focusCanvas"] = p_preset->get("html/focus_canvas_on_start");
	config["fullscreenOnFirstInteraction"] = p_preset->get("html/fullscreen_on_first_interaction");
	config["gdextensionLibs"] = libs;
	config["executable"] = p_name;
	config["args"] = args;
	Dictionary file_sizes = p_file_sizes.duplicate();
	config["mainPackStart"] = file_sizes.get(MAIN_PACK_START, 0);
	config["mainPackScene"] = file_sizes.get(MAIN_PACK_SCENE, 0);
	file_sizes.erase(MAIN_PACK_START);
	const String shader_module_version = file_sizes.get(SHADER_MODULE_VERSION, String());
	file_sizes.erase(SHADER_MODULE_VERSION);
	file_sizes.erase(MAIN_PACK_SCENE);
	if (file_sizes.has(MAIN_PACK_PARTS)) {
		config["mainPackParts"] = file_sizes[MAIN_PACK_PARTS];
		config["webgpuStreamParts"] = true;
		file_sizes.erase(MAIN_PACK_PARTS);
	}
	if (file_sizes.has(XR_PACK_HASH)) {
		config["xrPipelinePack"] = p_name + ".xr.pipelines.pack";
		config["xrPipelinePackSHA256"] = file_sizes[XR_PACK_HASH];
		file_sizes.erase(XR_PACK_HASH);
	}
	config["fileSizes"] = file_sizes;
	{
		// Tells the loader that precompressed copies exist, so it can ask
		// for them rather than depending on the host to negotiate.
		const int mode = p_preset->get_or_env("compression/mode", ENV_COMPRESSION_MODE);
		if (mode == COMPRESSION_GZIP) {
			config["compression"] = "gzip";
		} else if (mode == COMPRESSION_BROTLI) {
			config["compression"] = "brotli";
		}
		if (!shader_module_version.is_empty()) {
			// Fetched by the engine when a shader is missing (see
			// library_godot_webgpu.js), so it is in no list of downloads.
			Dictionary shader_module;
			shader_module["script"] = p_name + ".shader_module.js";
			shader_module["wasm"] = p_name + ".shader_module.wasm";
			shader_module["version"] = shader_module_version;
			shader_module["gzip"] = mode == COMPRESSION_GZIP;
			config["shaderModule"] = shader_module;
		}
	}
	if (p_file_sizes.has(p_name + ".pipelines.pack")) {
		// Compiled by the loader during the download (see export_project).
		config["pipelinePack"] = p_name + ".pipelines.pack";
	}
	if (p_file_sizes.has(p_name + ".rest.wasm")) {
		// Joins the engine while it starts (see _split_engine).
		config["engineRest"] = p_name + ".rest.wasm";
	}
	config["ensureCrossOriginIsolationHeaders"] = (bool)p_preset->get("progressive_web_app/ensure_cross_origin_isolation_headers");

	if (get_project_setting(p_preset, "rendering/rendering_device/driver.web") == "webgpu") {
		// The loader must pre-initialize the (async-only) WebGPU device
		// before the engine starts.
		config["experimentalWebGPU"] = true;
		const String mode = _adaptive_session_mode(p_preset);
		if (!mode.is_empty()) {
			config["webgpuAdaptive"] = mode;
			if ((bool)p_preset->get("webgpu/adaptive_foveation")) {
				config["webgpuAdaptiveFoveation"] = true;
			}
		}
		if (!mode.is_empty() || !(bool)p_preset->get("webxr/uses_webxr")) {
			if (p_preset->get("webgpu/initial_texture_upload")) {
				config["webgpuInitialUpload"] = true;
			}
			if (p_preset->get("webgpu/prepare_device")) {
				config["webgpuPrepareDevice"] = true;
			}
		}
		if (!mode.is_empty() || (bool)p_preset->get("webxr/uses_webxr")) {
			// Immersive sessions decide the driver at boot (a canvas is
			// locked to its first context type); see initWebGPUDevice.
			config["requiresWebXR"] = true;
		}
	}

	config["godotPoolSize"] = p_preset->get("threads/godot_pool_size");
	config["emscriptenPoolSize"] = p_preset->get("threads/emscripten_pool_size");

	String head_include;
	if (p_preset->get("html/export_icon")) {
		head_include += "<link id=\"-gd-engine-icon\" rel=\"icon\" type=\"image/png\" href=\"" + p_name + ".icon.png\" />\n";
		head_include += "<link rel=\"apple-touch-icon\" href=\"" + p_name + ".apple-touch-icon.png\"/>\n";
	}
	if (p_preset->get("progressive_web_app/enabled")) {
		head_include += "<link rel=\"manifest\" href=\"" + p_name + ".manifest.json\">\n";
		config["serviceWorker"] = p_name + ".service.worker.js";
		// Background Fetch has a fixed URL list. Do not fetch the whole PCK
		// and flat pipelines alongside resources selected at runtime.
		config["backgroundDownload"] = !config.has("webgpuAdaptive") && (bool)p_preset->get("progressive_web_app/background_download");
	}

	// Replaces HTML string
	const String str_config = Variant(config).to_json_string();
	const String custom_head_include = p_preset->get("html/head_include");
	HashMap<String, String> replaces;
	replaces["$GODOT_URL"] = p_name + ".js";
	replaces["$GODOT_PROJECT_NAME"] = get_project_setting(p_preset, "application/config/name");
	replaces["$GODOT_HEAD_INCLUDE"] = head_include + custom_head_include;
	replaces["$GODOT_CONFIG"] = str_config;
	replaces["$GODOT_SPLASH_COLOR"] = "#" + Color(get_project_setting(p_preset, "application/boot_splash/bg_color")).to_html(false);

	Vector<String> godot_splash_classes;
	godot_splash_classes.push_back("show-image--" + String(get_project_setting(p_preset, "application/boot_splash/show_image")));
	RSE::SplashStretchMode boot_splash_stretch_mode = get_project_setting(p_preset, "application/boot_splash/stretch_mode");
	godot_splash_classes.push_back("fullsize--" + String(((boot_splash_stretch_mode != RSE::SplashStretchMode::SPLASH_STRETCH_MODE_DISABLED) ? "true" : "false")));
	godot_splash_classes.push_back("use-filter--" + String(get_project_setting(p_preset, "application/boot_splash/use_filter")));
	replaces["$GODOT_SPLASH_CLASSES"] = String(" ").join(godot_splash_classes);
	replaces["$GODOT_SPLASH"] = p_name + ".png";

	if (p_preset->get("variant/thread_support")) {
		replaces["$GODOT_THREADS_ENABLED"] = "true";
	} else {
		replaces["$GODOT_THREADS_ENABLED"] = "false";
	}

	_replace_strings(replaces, p_html);
}

Error EditorExportPlatformWeb::_add_manifest_icon(const Ref<EditorExportPreset> &p_preset, const String &p_path, const String &p_icon, int p_size, Array &r_arr) {
	const String name = p_path.get_file().get_basename();
	const String icon_name = vformat("%s.%dx%d.png", name, p_size, p_size);
	const String icon_dest = p_path.get_base_dir().path_join(icon_name);

	Ref<Image> icon;
	if (!p_icon.is_empty()) {
		Error err = OK;
		icon = _load_icon_or_splash_image(p_icon, &err);
		if (err != OK || icon.is_null() || icon->is_empty()) {
			add_message(EXPORT_MESSAGE_ERROR, TTR("Icon Creation"), vformat(TTR("Could not read file: \"%s\"."), p_icon));
			return err;
		}
		if (icon->get_width() != p_size || icon->get_height() != p_size) {
			icon->resize(p_size, p_size);
		}
	} else {
		icon = _get_project_icon(p_preset);
		icon->resize(p_size, p_size);
	}
	const Error err = icon->save_png(icon_dest);
	if (err != OK) {
		add_message(EXPORT_MESSAGE_ERROR, TTR("Icon Creation"), vformat(TTR("Could not write file: \"%s\"."), icon_dest));
		return err;
	}
	Dictionary icon_dict;
	icon_dict["sizes"] = vformat("%dx%d", p_size, p_size);
	icon_dict["type"] = "image/png";
	icon_dict["src"] = icon_name;
	r_arr.push_back(icon_dict);
	return err;
}

Error EditorExportPlatformWeb::_build_pwa(const Ref<EditorExportPreset> &p_preset, const String p_path, const Vector<SharedObject> &p_shared_objects, bool p_has_pipeline_pack) {
	String proj_name = get_project_setting(p_preset, "application/config/name");
	if (proj_name.is_empty()) {
		proj_name = "Godot Game";
	}

	// Service worker
	const String dir = p_path.get_base_dir();
	const String name = p_path.get_file().get_basename();
	bool extensions = (bool)p_preset->get("variant/extensions_support");
	bool ensure_crossorigin_isolation_headers = (bool)p_preset->get("progressive_web_app/ensure_cross_origin_isolation_headers");
	HashMap<String, String> replaces;
	replaces["___GODOT_VERSION___"] = String::num_int64(OS::get_singleton()->get_unix_time()) + "|" + String::num_int64(OS::get_singleton()->get_ticks_usec());
	replaces["___GODOT_NAME___"] = proj_name.substr(0, 16);
	replaces["___GODOT_OFFLINE_PAGE___"] = name + ".offline.html";
	replaces["___GODOT_ENSURE_CROSSORIGIN_ISOLATION_HEADERS___"] = ensure_crossorigin_isolation_headers ? "true" : "false";

	// Files cached during worker install.
	Array cache_files = {
		name + ".html",
		name + ".js",
		name + ".png",
		name + ".offline.html"
	};
	if (p_preset->get("html/export_icon")) {
		cache_files.push_back(name + ".icon.png");
		cache_files.push_back(name + ".apple-touch-icon.png");
	}

	cache_files.push_back(name + ".audio.worklet.js");
	cache_files.push_back(name + ".audio.position.worklet.js");
	replaces["___GODOT_CACHE___"] = Variant(cache_files).to_json_string();

	// Heavy files that are cached on demand. With Gzip compression the loader
	// asks for the .gz copies (see config["compression"]), so those are the
	// requests the worker must cache.
	const String heavy_suffix = (int)p_preset->get_or_env("compression/mode", ENV_COMPRESSION_MODE) == COMPRESSION_GZIP ? ".gz" : "";
	Array opt_cache_files = {
		name + ".wasm" + heavy_suffix,
		name + ".pck" + heavy_suffix
	};
	if (p_has_pipeline_pack) {
		opt_cache_files.push_back(name + ".pipelines.pack" + heavy_suffix);
	}
	if (!_adaptive_session_mode(p_preset).is_empty() && FileAccess::exists(dir.path_join(name + ".xr.pipelines.pack"))) {
		opt_cache_files.push_back(name + ".xr.pipelines.pack" + heavy_suffix);
	}
	if (FileAccess::exists(dir.path_join(name + ".rest.wasm"))) {
		opt_cache_files.push_back(name + ".rest.wasm" + heavy_suffix);
	}
	if (extensions) {
		opt_cache_files.push_back(name + ".side.wasm");
		for (int i = 0; i < p_shared_objects.size(); i++) {
			opt_cache_files.push_back(p_shared_objects[i].path.get_file());
		}
	}
	replaces["___GODOT_OPT_CACHE___"] = Variant(opt_cache_files).to_json_string();

	// Large files a first visit hands to Background Fetch, as the loader
	// requests them, with the bytes each puts on the wire so the page can show
	// the browser's progress: the .gz copy itself with Gzip, the .br sibling a
	// host would serve with Brotli, the original otherwise.
	Dictionary background;
	Array background_files;
	if (p_preset->get("progressive_web_app/background_download")) {
		const int compression = p_preset->get_or_env("compression/mode", ENV_COMPRESSION_MODE);
		Vector<String> heavy = { name + ".wasm", name + ".pck" };
		if (p_has_pipeline_pack) {
			heavy.push_back(name + ".pipelines.pack");
		}
		for (const String &file : heavy) {
			const String original = dir.path_join(file);
			if (!FileAccess::exists(original)) {
				continue;
			}
			String requested = file;
			String on_wire = original;
			if (compression == COMPRESSION_GZIP) {
				requested += ".gz";
				on_wire += ".gz";
			} else if (compression == COMPRESSION_BROTLI && FileAccess::exists(original + ".br")) {
				on_wire += ".br";
			}
			Dictionary entry;
			entry["file"] = requested;
			entry["bytes"] = FileAccess::get_size(original);
			entry["wire"] = FileAccess::get_size(on_wire);
			background_files.push_back(entry);
		}
	}
	background["files"] = background_files;
	background["title"] = proj_name;
	background["icon"] = p_preset->get("html/export_icon") ? String(name + ".icon.png") : String(name + ".png");
	replaces["___GODOT_BACKGROUND___"] = Variant(background).to_json_string();

	const String sw_path = dir.path_join(name + ".service.worker.js");
	Vector<uint8_t> sw;
	{
		Ref<FileAccess> f = FileAccess::open(sw_path, FileAccess::READ);
		if (f.is_null()) {
			add_message(EXPORT_MESSAGE_ERROR, TTR("PWA"), vformat(TTR("Could not read file: \"%s\"."), sw_path));
			return ERR_FILE_CANT_READ;
		}
		sw.resize(f->get_length());
		f->get_buffer(sw.ptrw(), sw.size());
	}
	_replace_strings(replaces, sw);
	Error err = _write_or_error(sw.ptr(), sw.size(), dir.path_join(name + ".service.worker.js"));
	if (err != OK) {
		// Message is supplied by the subroutine method.
		return err;
	}

	// Custom offline page
	const String offline_page = p_preset->get("progressive_web_app/offline_page");
	if (!offline_page.is_empty()) {
		Ref<DirAccess> da = DirAccess::create(DirAccess::ACCESS_FILESYSTEM);
		const String offline_dest = dir.path_join(name + ".offline.html");
		err = da->copy(ProjectSettings::get_singleton()->globalize_path(offline_page), offline_dest);
		if (err != OK) {
			add_message(EXPORT_MESSAGE_ERROR, TTR("PWA"), vformat(TTR("Could not read file: \"%s\"."), offline_dest));
			return err;
		}
	}

	// Manifest
	const char *modes[4] = { "fullscreen", "standalone", "minimal-ui", "browser" };
	const char *orientations[3] = { "any", "landscape", "portrait" };
	const int display = CLAMP(int(p_preset->get("progressive_web_app/display")), 0, 4);
	const int orientation = CLAMP(int(p_preset->get("progressive_web_app/orientation")), 0, 3);

	Dictionary manifest;
	manifest["name"] = proj_name;
	manifest["start_url"] = "./" + name + ".html";
	manifest["display"] = String::utf8(modes[display]);
	manifest["orientation"] = String::utf8(orientations[orientation]);
	manifest["background_color"] = "#" + p_preset->get("progressive_web_app/background_color").operator Color().to_html(false);

	Array icons_arr;
	const String icon144_path = p_preset->get("progressive_web_app/icon_144x144");
	err = _add_manifest_icon(p_preset, p_path, icon144_path, 144, icons_arr);
	if (err != OK) {
		// Message is supplied by the subroutine method.
		return err;
	}
	const String icon180_path = p_preset->get("progressive_web_app/icon_180x180");
	err = _add_manifest_icon(p_preset, p_path, icon180_path, 180, icons_arr);
	if (err != OK) {
		// Message is supplied by the subroutine method.
		return err;
	}
	const String icon512_path = p_preset->get("progressive_web_app/icon_512x512");
	err = _add_manifest_icon(p_preset, p_path, icon512_path, 512, icons_arr);
	if (err != OK) {
		// Message is supplied by the subroutine method.
		return err;
	}
	manifest["icons"] = icons_arr;

	CharString cs = Variant(manifest).to_json_string().utf8();
	err = _write_or_error((const uint8_t *)cs.get_data(), cs.length(), dir.path_join(name + ".manifest.json"));
	if (err != OK) {
		// Message is supplied by the subroutine method.
		return err;
	}

	return OK;
}

void EditorExportPlatformWeb::get_preset_features(const Ref<EditorExportPreset> &p_preset, List<String> *r_features) const {
	if (p_preset->get("vram_texture_compression/for_desktop")) {
		r_features->push_back("s3tc");
		r_features->push_back("bptc");
	}
	if (p_preset->get("vram_texture_compression/for_mobile")) {
		r_features->push_back("etc2");
		r_features->push_back("astc");
	}
	if (p_preset->get("shader_baker/enabled")) {
		r_features->push_back("shader_baker");
	}
	if (p_preset->get("variant/thread_support").operator bool()) {
		r_features->push_back("threads");
	} else {
		r_features->push_back("nothreads");
	}
	if (p_preset->get("variant/extensions_support").operator bool()) {
		r_features->push_back("web_extensions");
	} else {
		r_features->push_back("web_noextensions");
	}
	r_features->push_back("wasm32");
}

void EditorExportPlatformWeb::get_export_options(List<ExportOption> *r_options) const {
	r_options->push_back(ExportOption(PropertyInfo(Variant::STRING, "custom_template/debug", PROPERTY_HINT_GLOBAL_FILE, "*.zip"), ""));
	r_options->push_back(ExportOption(PropertyInfo(Variant::STRING, "custom_template/release", PROPERTY_HINT_GLOBAL_FILE, "*.zip"), ""));

	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "variant/extensions_support"), false)); // GDExtension support.
	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "variant/thread_support"), false, true)); // Thread support (i.e. run with or without COEP/COOP headers).
	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "vram_texture_compression/for_desktop"), true)); // S3TC
	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "vram_texture_compression/for_mobile"), false)); // ETC or ETC2, depending on renderer
	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "shader_baker/enabled"), false)); // Bake shaders (required by the WebGPU driver).
	r_options->push_back(ExportOption(PropertyInfo(Variant::INT, "shader_baker/missing_shaders", PROPERTY_HINT_ENUM, "Report an Error,Compile in the Browser"), MISSING_SHADERS_COMPILE)); // WebGPU only.
	r_options->push_back(ExportOption(PropertyInfo(Variant::INT, "webgpu/adaptive_delivery", PROPERTY_HINT_ENUM, "Disabled,Flat + Immersive VR,Flat + Immersive AR,Flat + VR or AR"), 0));
	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "webgpu/adaptive_foveation"), false));
	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "webgpu/prepare_device"), false));
	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "webgpu/initial_texture_upload"), false));
	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "webgpu/stream_pack_parts"), false));
	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "webxr/uses_webxr"), false)); // Keep a WebXR-capable driver on browsers where WebGPU cannot render immersive sessions.

	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "fast_start/enabled"), false)); // Start with the part of the engine a recorded run used.
	r_options->push_back(ExportOption(PropertyInfo(Variant::INT, "compression/mode", PROPERTY_HINT_ENUM, "Disabled,Gzip,Brotli"), 0));
	r_options->push_back(ExportOption(PropertyInfo(Variant::INT, "textures/size_at_start", PROPERTY_HINT_ENUM, "Full Size:0,256:256,512:512,1024:1024"), 512));
	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "html/export_icon"), true));
	r_options->push_back(ExportOption(PropertyInfo(Variant::STRING, "html/custom_html_shell", PROPERTY_HINT_FILE, "*.html"), ""));
	r_options->push_back(ExportOption(PropertyInfo(Variant::STRING, "html/head_include", PROPERTY_HINT_MULTILINE_TEXT, "monospace,no_wrap"), ""));
	r_options->push_back(ExportOption(PropertyInfo(Variant::INT, "html/canvas_resize_policy", PROPERTY_HINT_ENUM, "None,Project,Adaptive"), 2));
	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "html/focus_canvas_on_start"), true));
	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "html/fullscreen_on_first_interaction"), false));
	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "html/experimental_virtual_keyboard"), false));
	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "progressive_web_app/enabled"), false));
	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "progressive_web_app/ensure_cross_origin_isolation_headers"), true));
	r_options->push_back(ExportOption(PropertyInfo(Variant::BOOL, "progressive_web_app/background_download"), true));
	r_options->push_back(ExportOption(PropertyInfo(Variant::STRING, "progressive_web_app/offline_page", PROPERTY_HINT_FILE, "*.html"), ""));
	r_options->push_back(ExportOption(PropertyInfo(Variant::INT, "progressive_web_app/display", PROPERTY_HINT_ENUM, "Fullscreen,Standalone,Minimal UI,Browser"), 1));
	r_options->push_back(ExportOption(PropertyInfo(Variant::INT, "progressive_web_app/orientation", PROPERTY_HINT_ENUM, "Any,Landscape,Portrait"), 0));
	r_options->push_back(ExportOption(PropertyInfo(Variant::STRING, "progressive_web_app/icon_144x144", PROPERTY_HINT_FILE, "*.png,*.webp,*.svg"), ""));
	r_options->push_back(ExportOption(PropertyInfo(Variant::STRING, "progressive_web_app/icon_180x180", PROPERTY_HINT_FILE, "*.png,*.webp,*.svg"), ""));
	r_options->push_back(ExportOption(PropertyInfo(Variant::STRING, "progressive_web_app/icon_512x512", PROPERTY_HINT_FILE, "*.png,*.webp,*.svg"), ""));
	r_options->push_back(ExportOption(PropertyInfo(Variant::COLOR, "progressive_web_app/background_color", PROPERTY_HINT_COLOR_NO_ALPHA), Color()));

	r_options->push_back(ExportOption(PropertyInfo(Variant::INT, "threads/emscripten_pool_size"), 8));
	r_options->push_back(ExportOption(PropertyInfo(Variant::INT, "threads/godot_pool_size"), 4));
}

bool EditorExportPlatformWeb::get_export_option_visibility(const EditorExportPreset *p_preset, const String &p_option) const {
	bool advanced_options_enabled = p_preset->are_advanced_options_enabled();
	if (p_option == "custom_template/debug" || p_option == "custom_template/release") {
		return advanced_options_enabled;
	}

	if (p_option == "webxr/uses_webxr" && int(p_preset->get("webgpu/adaptive_delivery")) != 0) {
		return false; // Adaptive delivery implies an XR-capable project.
	}

	if (p_option == "threads/godot_pool_size" || p_option == "threads/emscripten_pool_size") {
		return p_preset->get("variant/thread_support").operator bool();
	}

	return true;
}

String EditorExportPlatformWeb::get_name() const {
	return "Web";
}

String EditorExportPlatformWeb::get_os_name() const {
	return "Web";
}

Ref<Texture2D> EditorExportPlatformWeb::get_logo() const {
	return logo;
}

bool EditorExportPlatformWeb::has_valid_export_configuration(const Ref<EditorExportPreset> &p_preset, String &r_error, bool &r_missing_templates, bool p_debug) const {
#ifdef MODULE_MONO_ENABLED
	// Don't check for additional errors, as this particular error cannot be resolved.
	r_error += TTR("Exporting to Web is currently not supported in Godot 4 when using C#/.NET. Use Godot 3 to target Web with C#/Mono instead.") + "\n";
	r_error += TTR("If this project does not use C#, use a non-C# editor build to export the project.") + "\n";
	return false;
#else

	String err;
	bool valid = false;
	bool extensions = (bool)p_preset->get("variant/extensions_support");
	bool thread_support = (bool)p_preset->get("variant/thread_support");

	// Look for export templates (first official, and if defined custom templates).
	bool dvalid = exists_export_template(_get_template_name(extensions, thread_support, true), &err);
	bool rvalid = exists_export_template(_get_template_name(extensions, thread_support, false), &err);

	if (p_preset->get("custom_template/debug") != "") {
		dvalid = FileAccess::exists(p_preset->get("custom_template/debug"));
		if (!dvalid) {
			err += TTR("Custom debug template not found.") + "\n";
		}
	}
	if (p_preset->get("custom_template/release") != "") {
		rvalid = FileAccess::exists(p_preset->get("custom_template/release"));
		if (!rvalid) {
			err += TTR("Custom release template not found.") + "\n";
		}
	}

	valid = dvalid || rvalid;
	r_missing_templates = !valid;

	if (!err.is_empty()) {
		r_error = err;
	}

	return valid;
#endif // !MODULE_MONO_ENABLED
}

bool EditorExportPlatformWeb::has_valid_project_configuration(const Ref<EditorExportPreset> &p_preset, String &r_error) const {
	String err;
	bool valid = true;

	// Validate the project configuration.

	if (p_preset->get("vram_texture_compression/for_mobile")) {
		if (!ResourceImporterTextureSettings::should_import_etc2_astc()) {
			if (EditorNode::is_cmdline_mode()) {
				err += TTR("ETC2/ASTC texture compression is required for Web export. In the Project Settings, search for 'ETC2' in the search field, or enable 'Advanced Settings', and go to Rendering > Textures > VRAM Compression to enable 'Import ETC2 ASTC'.") + "\n";
			}
			valid = false;
		}
	}

	if (!err.is_empty()) {
		r_error = err;
	}

	return valid;
}

List<String> EditorExportPlatformWeb::get_binary_extensions(const Ref<EditorExportPreset> &p_preset) const {
	List<String> list;
	list.push_back("html");
	return list;
}

Error EditorExportPlatformWeb::export_project(const Ref<EditorExportPreset> &p_preset, bool p_debug, const String &p_path, BitField<EditorExportPlatform::DebugFlags> p_flags, bool p_notify) {
	ExportNotifier notifier(*this, p_preset, p_debug, p_path, p_flags, p_notify);

	const String custom_debug = p_preset->get("custom_template/debug");
	const String custom_release = p_preset->get("custom_template/release");
	const String custom_html = p_preset->get("html/custom_html_shell");
	const bool export_icon = p_preset->get("html/export_icon");
	const bool pwa = p_preset->get("progressive_web_app/enabled");

	const String base_dir = p_path.get_base_dir();
	const String base_path = p_path.get_basename();
	const String base_name = p_path.get_file().get_basename();

	if (!DirAccess::exists(base_dir)) {
		add_message(EXPORT_MESSAGE_ERROR, TTR("Export"), vformat(TTR("Target folder does not exist or is inaccessible: \"%s\""), base_dir));
		return ERR_FILE_BAD_PATH;
	}

	// Find the correct template
	String template_path = p_debug ? custom_debug : custom_release;
	template_path = template_path.strip_edges();
	if (template_path.is_empty()) {
		bool extensions = (bool)p_preset->get("variant/extensions_support");
		bool thread_support = (bool)p_preset->get("variant/thread_support");
		template_path = find_export_template(_get_template_name(extensions, thread_support, p_debug));
	}

	if (!template_path.is_empty() && !FileAccess::exists(template_path)) {
		add_message(EXPORT_MESSAGE_ERROR, TTR("Prepare Templates"), vformat(TTR("Template file not found: \"%s\"."), template_path));
		return ERR_FILE_NOT_FOUND;
	}

	// Export pck and shared objects
	Vector<SharedObject> shared_objects;
	String pck_path = base_path + ".pck";
	Error error = save_pack(p_preset, p_debug, pck_path, &shared_objects);
	if (error != OK) {
		add_message(EXPORT_MESSAGE_ERROR, TTR("Export"), vformat(TTR("Could not write file: \"%s\"."), pck_path));
		return error;
	}

	{
		Ref<DirAccess> da = DirAccess::create(DirAccess::ACCESS_FILESYSTEM);
		for (int i = 0; i < shared_objects.size(); i++) {
			String dst = base_dir.path_join(shared_objects[i].path.get_file());
			error = da->copy(shared_objects[i].path, dst);
			if (error != OK) {
				add_message(EXPORT_MESSAGE_ERROR, TTR("Export"), vformat(TTR("Could not write file: \"%s\"."), shared_objects[i].path.get_file()));
				return error;
			}
		}
	}

	// Extract templates.
	error = _extract_template(template_path, base_dir, base_name, pwa);
	if (error) {
		// Message is supplied by the subroutine method.
		return error;
	}

	// Parse generated file sizes (pck and wasm, to help show a meaningful loading bar).
	Dictionary file_sizes;
	if (get_project_setting(p_preset, "rendering/rendering_device/driver.web") == "webgpu") {
		uint64_t start = 0;
		uint64_t scene = 0;
		_order_pack_for_start(p_preset, pck_path, (bool)p_preset->get("variant/thread_support") && shared_objects.is_empty(), start, scene);
		file_sizes[MAIN_PACK_START] = start;
		file_sizes[MAIN_PACK_SCENE] = scene;
		if ((bool)p_preset->get("webgpu/stream_pack_parts") && (!(bool)p_preset->get("webxr/uses_webxr") || !_adaptive_session_mode(p_preset).is_empty())) {
			Array parts;
			if (start > 0 && start < FileAccess::get_size(pck_path) && int(p_preset->get_or_env("compression/mode", ENV_COMPRESSION_MODE)) == COMPRESSION_DISABLED) {
				error = _export_webgpu_parts(pck_path, parts);
				if (error != OK) {
					add_message(EXPORT_MESSAGE_ERROR, TTR("WebGPU"), TTR("Could not write verified pack parts."));
					return error;
				}
			}
			if (!parts.is_empty()) {
				file_sizes[MAIN_PACK_PARTS] = parts;
			} else {
				add_message(EXPORT_MESSAGE_WARNING, TTR("WebGPU"), TTR("Verified pack parts need an uncompressed, streamable threaded pack larger than 8 MiB and no larger than 2 GiB. Using the original pack."));
			}
		}
	}
	Ref<FileAccess> f = FileAccess::open(pck_path, FileAccess::READ);
	if (f.is_valid()) {
		file_sizes[pck_path.get_file()] = (uint64_t)f->get_length();
	}
	f = FileAccess::open(base_path + ".wasm", FileAccess::READ);
	if (f.is_valid()) {
		file_sizes[base_name + ".wasm"] = (uint64_t)f->get_length();
	}

	// A WebGPU export ships the project's pipeline pack (recorded with
	// ?recordpipelines, see pipeline_pack.js) next to the game, so the
	// loader can compile it while the rest downloads. A pack from another
	// engine build would compile shaders this one doesn't use, so it is left
	// out then.
	for (const bool xr : { false, true }) {
		if (get_project_setting(p_preset, "rendering/rendering_device/driver.web") != "webgpu" || (xr && _adaptive_session_mode(p_preset).is_empty())) {
			continue;
		}
		const String pipeline_pack = xr ? "res://webgpu_xr_pipelines.pack" : "res://webgpu_pipelines.pack";
		const String suffix = xr ? ".xr.pipelines.pack" : ".pipelines.pack";
		if (!FileAccess::exists(pipeline_pack)) {
			continue;
		}
		Ref<FileAccess> pack = FileAccess::open(pipeline_pack, FileAccess::READ);
		const Dictionary header = pack.is_valid() ? Dictionary(JSON::parse_string(pack->get_line())) : Dictionary();
		if (String(header.get("engine", "")) != String(GODOT_VERSION_HASH)) {
			add_message(EXPORT_MESSAGE_WARNING, TTR("Export"), vformat(TTR("%s was recorded with another engine build, so it was not exported. Record it again with ?recordpipelines."), pipeline_pack));
		} else {
			const String pack_path = base_path + suffix;
			String report;
			error = OK;
			if (ShaderBakerExportPluginPlatformWebGPU::trim_pipeline_pack(pipeline_pack, pack_path, report)) {
				print_line(report);
			} else {
				if (!report.is_empty()) {
					add_message(EXPORT_MESSAGE_INFO, TTR("WebGPU"), report);
				}
				Ref<DirAccess> da = DirAccess::create(DirAccess::ACCESS_FILESYSTEM);
				error = da->copy(ProjectSettings::get_singleton()->globalize_path(pipeline_pack), pack_path);
			}
			if (error != OK) {
				add_message(EXPORT_MESSAGE_ERROR, TTR("Export"), vformat(TTR("Could not write file: \"%s\"."), pack_path.get_file()));
				return error;
			}
			file_sizes[base_name + suffix] = (uint64_t)FileAccess::get_size(pack_path);
			if (xr) {
				const String digest = FileAccess::get_sha256(pack_path);
				ERR_FAIL_COND_V(digest.length() != 64, ERR_FILE_CANT_READ);
				file_sizes[XR_PACK_HASH] = digest;
			}
		}
	}

	// The shader baker does nothing without a RenderingDevice, for example after the editor fell back to OpenGL.
	if (p_preset->get("shader_baker/enabled") && RenderingDevice::get_singleton() == nullptr && get_project_setting(p_preset, "rendering/rendering_device/driver.web") == "webgpu" && get_project_setting(p_preset, "rendering/renderer/rendering_method.web") != "gl_compatibility") {
		const String consequence = TTR("Shaders were not baked, so the exported game will not display correctly.") + " ";
		if (DisplayServer::get_singleton()->get_name() == "headless") {
			add_message(EXPORT_MESSAGE_WARNING, TTR("Shader Baker"), consequence + TTR("Baking needs a renderer. Export again without --headless."));
		} else {
			add_message(EXPORT_MESSAGE_WARNING, TTR("Shader Baker"), consequence + vformat(TTR("Baking needs an editor that runs the Mobile or Forward+ renderer, but this one runs \"%s\" with the driver \"%s\". Select Mobile or Forward+ at the top right of the editor. If it is selected already, the editor could not use Vulkan, Direct3D 12 or Metal: update the graphics driver. Then export again."), OS::get_singleton()->get_current_rendering_method(), OS::get_singleton()->get_current_rendering_driver_name()));
		}
	}

	for (const char *extension : { ".js", ".wasm" }) {
		// From an earlier export with other settings.
		const String stale = base_path + ".shader_module" + extension;
		for (const String &file : { stale, stale + ".gz", stale + ".br" }) {
			if (FileAccess::exists(file)) {
				DirAccess::remove_absolute(file);
			}
		}
	}
	// Without baking, all shaders are missing, the ones needed for a first picture too.
	if (p_preset->get("shader_baker/enabled") && int(p_preset->get("shader_baker/missing_shaders")) == MISSING_SHADERS_COMPILE && get_project_setting(p_preset, "rendering/rendering_device/driver.web") == "webgpu") {
		String version;
		String problem;
		const String module = ShaderBakerExportPluginPlatformWebGPU::find_shader_module(version, problem);
		if (module.is_empty()) {
			add_message(EXPORT_MESSAGE_WARNING, TTR("Export"), problem + " " + TTR("Shaders that are missing from this export will not be compiled in the browser. To export without this warning, set Shader Baker > Missing Shaders to Report an Error."));
		} else {
			Ref<DirAccess> da = DirAccess::create(DirAccess::ACCESS_FILESYSTEM);
			for (const char *extension : { ".js", ".wasm" }) {
				const String target = base_path + ".shader_module" + extension;
				error = da->copy(module.get_basename() + extension, target);
				if (error != OK) {
					add_message(EXPORT_MESSAGE_ERROR, TTR("Export"), vformat(TTR("Could not write file: \"%s\"."), target.get_file()));
					return error;
				}
			}
			file_sizes[SHADER_MODULE_VERSION] = version;
		}
	}

	if (p_preset->get("fast_start/enabled")) {
		_split_engine(p_preset, base_path, file_sizes);
	}

	// Read the HTML shell file (custom or from template).
	const String html_path = custom_html.is_empty() ? base_path + ".html" : custom_html;
	Vector<uint8_t> html;
	f = FileAccess::open(html_path, FileAccess::READ);
	if (f.is_null()) {
		add_message(EXPORT_MESSAGE_ERROR, TTR("Export"), vformat(TTR("Could not read HTML shell: \"%s\"."), html_path));
		return ERR_FILE_CANT_READ;
	}
	html.resize(f->get_length());
	f->get_buffer(html.ptrw(), html.size());
	f.unref(); // close file.

	// Generate HTML file with replaced strings.
	_fix_html(html, p_preset, base_name, p_debug, p_flags, shared_objects, file_sizes);
	Error err = _write_or_error(html.ptr(), html.size(), p_path);
	if (err != OK) {
		// Message is supplied by the subroutine method.
		return err;
	}
	html.resize(0);

	// Export splash (why?)
	Ref<Image> splash = _get_project_splash(p_preset);
	const String splash_png_path = base_path + ".png";
	if (splash->save_png(splash_png_path) != OK) {
		add_message(EXPORT_MESSAGE_ERROR, TTR("Export"), vformat(TTR("Could not write file: \"%s\"."), splash_png_path));
		return ERR_FILE_CANT_WRITE;
	}

	// Save a favicon that can be accessed without waiting for the project to finish loading.
	// This way, the favicon can be displayed immediately when loading the page.
	if (export_icon) {
		Ref<Image> favicon = _get_project_icon(p_preset);
		const String favicon_png_path = base_path + ".icon.png";
		if (favicon->save_png(favicon_png_path) != OK) {
			add_message(EXPORT_MESSAGE_ERROR, TTR("Export"), vformat(TTR("Could not write file: \"%s\"."), favicon_png_path));
			return ERR_FILE_CANT_WRITE;
		}
		favicon->resize(180, 180);
		const String apple_icon_png_path = base_path + ".apple-touch-icon.png";
		if (favicon->save_png(apple_icon_png_path) != OK) {
			add_message(EXPORT_MESSAGE_ERROR, TTR("Export"), vformat(TTR("Could not write file: \"%s\"."), apple_icon_png_path));
			return ERR_FILE_CANT_WRITE;
		}
	}

	// Precompress the payloads a browser downloads. The originals stay in
	// place, so a host that serves them as-is keeps working; a host that can
	// serve the sibling (nginx brotli_static, or any rule that maps the
	// extension to Content-Encoding) hands over far less. Compressing here
	// rather than at request time is what buys the maximum ratio: a server
	// compressing on the fly has to pick a fast setting.
	const int compression_mode = p_preset->get_or_env("compression/mode", ENV_COMPRESSION_MODE);
	if (compression_mode != COMPRESSION_DISABLED) {
		Vector<String> compress_paths;
		compress_paths.push_back(pck_path);
		compress_paths.push_back(base_path + ".wasm");
		compress_paths.push_back(base_path + ".js");
		compress_paths.push_back(base_path + ".audio.worklet.js");
		compress_paths.push_back(base_path + ".audio.position.worklet.js");
		compress_paths.push_back(base_path + ".pipelines.pack");
		if (file_sizes.has(XR_PACK_HASH)) {
			compress_paths.push_back(base_path + ".xr.pipelines.pack");
		}
		compress_paths.push_back(base_path + ".rest.wasm");
		compress_paths.push_back(base_path + ".shader_module.js");
		compress_paths.push_back(base_path + ".shader_module.wasm");
		uint64_t total_raw = 0;
		uint64_t total_compressed = 0;
		for (const String &path : compress_paths) {
			if (!FileAccess::exists(path)) {
				continue;
			}
			uint64_t raw = 0;
			uint64_t compressed = 0;
			const Error compress_err = _precompress_file(path, compression_mode, raw, compressed);
			if (compress_err == ERR_UNAVAILABLE) {
				add_message(EXPORT_MESSAGE_ERROR, TTR("Export"), TTR("This editor was built without Brotli support, so it cannot compress the export. Rebuild with `brotli=yes`, or choose Gzip."));
				return compress_err;
			}
			if (compress_err != OK) {
				add_message(EXPORT_MESSAGE_ERROR, TTR("Export"), vformat(TTR("Could not compress file: \"%s\"."), path.get_file()));
				return compress_err;
			}
			total_raw += raw;
			total_compressed += compressed;
		}
		if (total_raw > 0) {
			add_message(EXPORT_MESSAGE_INFO, TTR("Export"),
					vformat(TTR("Wrote %s of precompressed files alongside %s of originals. Serve the compressed copies with a matching Content-Encoding header."),
							String::humanize_size(total_compressed), String::humanize_size(total_raw)));
		}
	}

	// Generate the PWA worker and manifest, after compression: the worker
	// records the size of the copies a background download will fetch.
	if (pwa) {
		err = _build_pwa(p_preset, p_path, shared_objects, file_sizes.has(base_name + ".pipelines.pack"));
		if (err != OK) {
			// Message is supplied by the subroutine method.
			return err;
		}
	}

	return OK;
}

bool EditorExportPlatformWeb::poll_export() {
	Ref<EditorExportPreset> preset = EditorExport::get_singleton()->get_runnable_preset_for_platform(this);

	RemoteDebugState prev_remote_debug_state = remote_debug_state;
	remote_debug_state = REMOTE_DEBUG_STATE_UNAVAILABLE;

	if (preset.is_valid()) {
		const bool debug = true;
		// Throwaway variables to pass to validation functions.
		String err;
		bool missing_templates;

		bool valid = has_valid_export_configuration(preset, err, missing_templates, debug) &&
				has_valid_project_configuration(preset, err);

		if (valid) {
			if (server->is_listening()) {
				remote_debug_state = REMOTE_DEBUG_STATE_SERVING;
			} else {
				remote_debug_state = REMOTE_DEBUG_STATE_AVAILABLE;
			}
		}
	}

	if (remote_debug_state != REMOTE_DEBUG_STATE_SERVING && server->is_listening()) {
		server->stop();
	}

	return remote_debug_state != prev_remote_debug_state;
}

Ref<Texture2D> EditorExportPlatformWeb::get_option_icon(int p_index) const {
	Ref<Texture2D> play_icon = EditorExportPlatform::get_option_icon(p_index);

	switch (remote_debug_state) {
		case REMOTE_DEBUG_STATE_UNAVAILABLE: {
			return nullptr;
		} break;

		case REMOTE_DEBUG_STATE_AVAILABLE: {
			switch (p_index) {
				case 0:
				case 1:
					return play_icon;
				default:
					ERR_FAIL_V(nullptr);
			}
		} break;

		case REMOTE_DEBUG_STATE_SERVING: {
			switch (p_index) {
				case 0:
					return play_icon;
				case 1:
					return restart_icon;
				case 2:
					return stop_icon;
				default:
					ERR_FAIL_V(nullptr);
			}
		} break;
	}

	return nullptr;
}

int EditorExportPlatformWeb::get_options_count() const {
	switch (remote_debug_state) {
		case REMOTE_DEBUG_STATE_UNAVAILABLE: {
			return 0;
		} break;

		case REMOTE_DEBUG_STATE_AVAILABLE: {
			return 2;
		} break;

		case REMOTE_DEBUG_STATE_SERVING: {
			return 3;
		} break;
	}

	return 0;
}

String EditorExportPlatformWeb::get_option_label(int p_index) const {
	String run_in_browser = TTR("Run in Browser");
	String start_http_server = TTR("Start HTTP Server");
	String reexport_project = TTR("Re-export Project");
	String stop_http_server = TTR("Stop HTTP Server");

	switch (remote_debug_state) {
		case REMOTE_DEBUG_STATE_UNAVAILABLE:
			return "";

		case REMOTE_DEBUG_STATE_AVAILABLE: {
			switch (p_index) {
				case 0:
					return run_in_browser;
				case 1:
					return start_http_server;
				default:
					ERR_FAIL_V("");
			}
		} break;

		case REMOTE_DEBUG_STATE_SERVING: {
			switch (p_index) {
				case 0:
					return run_in_browser;
				case 1:
					return reexport_project;
				case 2:
					return stop_http_server;
				default:
					ERR_FAIL_V("");
			}
		} break;
	}

	return "";
}

String EditorExportPlatformWeb::get_option_tooltip(int p_index) const {
	String run_in_browser = TTR("Run exported HTML in the system's default browser.");
	String start_http_server = TTR("Start the HTTP server.");
	String reexport_project = TTR("Export project again to account for updates.");
	String stop_http_server = TTR("Stop the HTTP server.");

	switch (remote_debug_state) {
		case REMOTE_DEBUG_STATE_UNAVAILABLE:
			return "";

		case REMOTE_DEBUG_STATE_AVAILABLE: {
			switch (p_index) {
				case 0:
					return run_in_browser;
				case 1:
					return start_http_server;
				default:
					ERR_FAIL_V("");
			}
		} break;

		case REMOTE_DEBUG_STATE_SERVING: {
			switch (p_index) {
				case 0:
					return run_in_browser;
				case 1:
					return reexport_project;
				case 2:
					return stop_http_server;
				default:
					ERR_FAIL_V("");
			}
		} break;
	}

	return "";
}

Error EditorExportPlatformWeb::run(const Ref<EditorExportPreset> &p_preset, int p_option, BitField<EditorExportPlatform::DebugFlags> p_debug_flags) {
	const uint16_t bind_port = EDITOR_GET("export/web/http_port");
	// Resolve host if needed.
	const String bind_host = EDITOR_GET("export/web/http_host");
	const bool use_tls = EDITOR_GET("export/web/use_tls");

	switch (remote_debug_state) {
		case REMOTE_DEBUG_STATE_UNAVAILABLE: {
			return FAILED;
		} break;

		case REMOTE_DEBUG_STATE_AVAILABLE: {
			switch (p_option) {
				// Run in Browser.
				case 0: {
					RETURN_IF_ERROR(_export_project(p_preset, p_debug_flags));
					RETURN_IF_ERROR(_start_server(bind_host, bind_port, use_tls));
					return _launch_browser(bind_host, bind_port, use_tls);
				} break;

				// Start HTTP Server.
				case 1: {
					RETURN_IF_ERROR(_export_project(p_preset, p_debug_flags));
					return _start_server(bind_host, bind_port, use_tls);
				} break;

				default: {
					ERR_FAIL_V_MSG(FAILED, vformat(R"(Invalid option "%s" for the current state.)", p_option));
				}
			}
		} break;

		case REMOTE_DEBUG_STATE_SERVING: {
			switch (p_option) {
				// Run in Browser.
				case 0: {
					RETURN_IF_ERROR(_export_project(p_preset, p_debug_flags));
					return _launch_browser(bind_host, bind_port, use_tls);
				} break;

				// Re-export Project.
				case 1: {
					return _export_project(p_preset, p_debug_flags);
				} break;

				// Stop HTTP Server.
				case 2: {
					return _stop_server();
				} break;

				default: {
					ERR_FAIL_V_MSG(FAILED, vformat(R"(Invalid option "%s" for the current state.)", p_option));
				}
			}
		} break;
	}

	return FAILED;
}

Error EditorExportPlatformWeb::_export_project(const Ref<EditorExportPreset> &p_preset, int p_debug_flags) {
	const String dest = EditorPaths::get_singleton()->get_temp_dir().path_join("web");
	Ref<DirAccess> da = DirAccess::create(DirAccess::ACCESS_FILESYSTEM);
	if (!da->dir_exists(dest)) {
		Error err = da->make_dir_recursive(dest);
		if (err != OK) {
			add_message(EXPORT_MESSAGE_ERROR, TTR("Run"), vformat(TTR("Could not create HTTP server directory: %s."), dest));
			return err;
		}
	}

	const String basepath = dest.path_join("tmp_js_export");
	Error err = export_project(p_preset, true, basepath + ".html", p_debug_flags);
	if (err != OK) {
		// Export generates several files, clean them up on failure.
		DirAccess::remove_file_or_error(basepath + ".html");
		DirAccess::remove_file_or_error(basepath + ".offline.html");
		DirAccess::remove_file_or_error(basepath + ".js");
		DirAccess::remove_file_or_error(basepath + ".audio.worklet.js");
		DirAccess::remove_file_or_error(basepath + ".audio.position.worklet.js");
		DirAccess::remove_file_or_error(basepath + ".service.worker.js");
		DirAccess::remove_file_or_error(basepath + ".pck");
		DirAccess::remove_file_or_error(basepath + ".png");
		DirAccess::remove_file_or_error(basepath + ".side.wasm");
		DirAccess::remove_file_or_error(basepath + ".wasm");
		DirAccess::remove_file_or_error(basepath + ".icon.png");
		DirAccess::remove_file_or_error(basepath + ".apple-touch-icon.png");
	}
	return err;
}

Error EditorExportPlatformWeb::_launch_browser(const String &p_bind_host, const uint16_t p_bind_port, const bool p_use_tls) {
	OS::get_singleton()->shell_open(String((p_use_tls ? "https://" : "http://") + p_bind_host + ":" + itos(p_bind_port) + "/tmp_js_export.html"));
	// FIXME: Find out how to clean up export files after running the successfully
	// exported game. Might not be trivial.
	return OK;
}

Error EditorExportPlatformWeb::_start_server(const String &p_bind_host, const uint16_t p_bind_port, const bool p_use_tls) {
	IPAddress bind_ip;
	if (p_bind_host.is_valid_ip_address()) {
		bind_ip = p_bind_host;
	} else {
		bind_ip = IP::get_singleton()->resolve_hostname(p_bind_host);
	}
	ERR_FAIL_COND_V_MSG(!bind_ip.is_valid(), ERR_INVALID_PARAMETER, "Invalid editor setting 'export/web/http_host': '" + p_bind_host + "'. Try using '127.0.0.1'.");

	const String tls_key = EDITOR_GET("export/web/tls_key");
	const String tls_cert = EDITOR_GET("export/web/tls_certificate");

	// Restart server.
	server->stop();
	Error err = server->listen(p_bind_port, bind_ip, p_use_tls, tls_key, tls_cert);
	if (err != OK) {
		add_message(EXPORT_MESSAGE_ERROR, TTR("Run"), vformat(TTR("Error starting HTTP server: %d."), err));
	}
	return err;
}

Error EditorExportPlatformWeb::_stop_server() {
	server->stop();
	return OK;
}

Ref<Texture2D> EditorExportPlatformWeb::get_run_icon() const {
	return run_icon;
}

String EditorExportPlatformWeb::get_debug_protocol() const {
#ifdef WEB_ENABLED
	return "messageport://";
#else
	return "ws://";
#endif
}

void EditorExportPlatformWeb::initialize() {
	if (EditorNode::get_singleton()) {
		server.instantiate();

		Ref<Image> img = memnew(Image);
		const bool upsample = !Math::is_equal_approx(Math::round(EDSCALE), EDSCALE);

		ImageLoaderSVG::create_image_from_string(img, _web_logo_svg, EDSCALE, upsample, HashMap<Color, Color>());
		logo = ImageTexture::create_from_image(img);

		ImageLoaderSVG::create_image_from_string(img, _web_run_icon_svg, EDSCALE, upsample, HashMap<Color, Color>());
		run_icon = ImageTexture::create_from_image(img);

		Ref<Theme> theme = EditorNode::get_singleton()->get_editor_theme();
		if (theme.is_valid()) {
			stop_icon = theme->get_icon(SNAME("Stop"), EditorStringName(EditorIcons));
			restart_icon = theme->get_icon(SNAME("Reload"), EditorStringName(EditorIcons));
		} else {
			stop_icon.instantiate();
			restart_icon.instantiate();
		}
	}
}

EditorExportPlatformWeb::~EditorExportPlatformWeb() {
}
