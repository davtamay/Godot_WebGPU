// g++ -std=c++17 -I. misc/webgpu_scripts/frame_lab/driver/dependency-test.cpp
#include "drivers/webgpu/bundle_dependencies_webgpu.h"
#include <cassert>
#include <cstdio>

int main() {
	using D = BundleDependenciesWebGPU;
	D d;
	D::Filter f;
	static_assert(sizeof(f) == 4096);
	static_assert(sizeof(d) == 2048);
	const D::Kind kinds[] = { D::GROUP, D::BUFFER, D::TEXTURE };
	for (auto kind : kinds) {
		f.add(D::key(kind, 0x1234));
	}
	uint64_t epoch = 0;
	for (auto kind : kinds) {
		// Unrelated churn followed by address reuse. The old entry must
		// still fail after a later unrelated retirement at a different ID.
		d.retire(++epoch, kind, 0x4321);
		assert(d.compatible(&f, epoch - 1, epoch));
		d.retire(++epoch, kind, 0x1234);
		assert(!d.compatible(&f, epoch - 1, epoch));
		const uint64_t replacement = epoch;
		d.retire(++epoch, kind, 0x4321);
		assert(!d.compatible(&f, replacement - 1, epoch));
		assert(d.compatible(&f, replacement, epoch));
	}
	const uint64_t start = epoch;
	for (unsigned i = 0; i < D::HISTORY; ++i) {
		d.retire(++epoch, D::TEXTURE, 0x4321);
	}
	assert(d.compatible(&f, start, epoch));
	d.retire(++epoch, D::GROUP, 0x4321);
	assert(!d.compatible(&f, start, epoch));
	assert(!d.compatible(nullptr, epoch - 1, epoch));
	assert(!d.compatible(&f, epoch + 1, epoch));
	++epoch; // Unknown ownership / shader / borrowed image.
	d.retire(++epoch, D::BUFFER, 0x4321);
	assert(!d.compatible(&f, epoch - 2, epoch));
	for (unsigned id = 1; id < 100000; ++id) {
		f.add(D::key(D::GROUP, id));
	}
	for (unsigned id = 1; id < 100000; ++id) {
		d.retire(++epoch, D::GROUP, id);
		assert(!d.compatible(&f, epoch - 1, epoch));
	}
	puts("PASS: buffer, texture, group, recycle, revalidation, history, gaps and saturation");
}
