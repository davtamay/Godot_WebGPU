#!/usr/bin/env python3
"""Execute InstanceSlots against a model of the renderer's instance lists.

Every element of every fill must find its own record at the index it was given,
within the size that was asked for, in a buffer that was only written where the
class said so. What did not change must stay in place and not be written.
"""
from pathlib import Path
import os
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]

local_vector = r'''
#pragma once
#include <cassert>
#include <cstdint>
#include <cstring>
#include <vector>
template <typename T>
struct LocalVector {
    std::vector<T> data;
    uint32_t size() const { return uint32_t(data.size()); }
    bool is_empty() const { return data.empty(); }
    void push_back(T p_value) { data.push_back(p_value); }
    void resize(uint32_t p_size) { data.resize(p_size); }
    void clear() { data.clear(); }
    T &operator[](uint32_t p_index) { return data.at(p_index); }
    const T &operator[](uint32_t p_index) const { return data.at(p_index); }
    auto begin() { return data.begin(); }
    auto end() { return data.end(); }
};
'''

fixture = r'''
#include "servers/rendering/renderer_rd/instance_slots.h"
#include <cstdio>
#include <algorithm>
#include <map>
#include <memory>
#include <random>
struct Record {
    uint64_t object, value, lights;
};
struct Surface {
    uint32_t slot = InstanceSlots::NO_SLOT;
    uint64_t object = 0;
};
struct Pass {
    Surface *surface;
    uint64_t value, lights;
};
struct Element {
    Surface *surface;
    Record record;
    uint32_t index;
};
struct List {
    static constexpr uint32_t BUFFERS = 2;
    InstanceSlots slots;
    std::vector<Record> mapped[BUFFERS], uploaded[BUFFERS];
    std::vector<Element> elements;
    uint32_t current = 0, restarts = 0, writes = 0, light_writes = 0;

    // As _fill_instance_data does it, the start over in a larger buffer included.
    void append(uint64_t p_frame, const std::vector<Pass> &p_elements, bool p_first, uint32_t p_buffer = 0) {
        if (p_first) {
            elements.clear();
            current = p_buffer;
        }
        size_t offset = elements.size();
        for (const Pass &pass : p_elements) {
            elements.push_back({ pass.surface, { pass.surface->object, pass.value, pass.lights }, 0 });
        }
        if (offset == 0) {
            slots.begin_fill(p_frame);
        }
        if (p_elements.empty()) {
            return;
        }
        for (size_t i = offset; i < elements.size(); i++) {
            slots.reserve(elements[i].surface->slot);
        }
        if (mapped[current].size() < slots.get_required_count()) {
            for (uint32_t i = 0; i < BUFFERS; i++) {
                mapped[i].assign(slots.get_required_count(), Record{ 0, 0, 0 });
                uploaded[i] = mapped[i];
            }
            slots.forget_contents();
            if (offset != 0) {
                restarts++;
                offset = 0;
                slots.begin_fill(p_frame);
                for (Element &element : elements) {
                    slots.reserve(element.surface->slot);
                }
                assert(slots.get_required_count() <= mapped[current].size());
            }
        }
        slots.set_buffer(current);
        for (size_t i = offset; i < elements.size(); i++) {
            Element &element = elements[i];
            InstanceSlots::Inputs inputs;
            // Any of them has to count.
            const uint32_t field = element.record.value % 5;
            (field == 0 ? inputs.transform_version : inputs.lights_state) = 0;
            if (field == 0) inputs.transform_version = element.record.value;
            if (field == 1) inputs.flags = uint32_t(element.record.value);
            if (field == 2) inputs.gi_offset = uint32_t(element.record.value);
            if (field == 3) inputs.layer_mask = uint32_t(element.record.value);
            if (field == 4) inputs.material_feedback_index = uint32_t(element.record.value);
            (element.record.lights % 2 ? inputs.lights_version : inputs.lights_state) = element.record.lights;
            element.index = element.surface->slot;
            const InstanceSlots::Claim claim = slots.claim(element.index, inputs);
            if (claim == InstanceSlots::CLAIM_WRITE) {
                mapped[current].at(element.index) = element.record;
                writes++;
            } else if (claim == InstanceSlots::CLAIM_WRITE_LIGHTS) {
                mapped[current].at(element.index).lights = element.record.lights;
                light_writes++;
            }
        }
        assert(slots.get_count() <= mapped[current].size());
    }
    void check() {
        uint32_t last_end = 0;
        slots.for_each_written_span([&](uint32_t p_first, uint32_t p_count) {
            assert(p_count > 0 && p_first >= last_end);
            last_end = p_first + p_count;
            assert(last_end <= mapped[current].size());
            std::copy_n(mapped[current].begin() + p_first, p_count, uploaded[current].begin() + p_first);
        });
        for (const Element &element : elements) {
            assert(element.index < slots.get_count());
            const Record &record = uploaded[current].at(element.index);
            assert(record.object == element.record.object && record.value == element.record.value && record.lights == element.record.lights);
        }
    }
};

int main() {
    std::mt19937 random(11);
    {
        // A new order moves nothing, and a surface that leaves gives way.
        List list;
        std::vector<std::unique_ptr<Surface>> surfaces;
        std::vector<Pass> order;
        for (uint32_t i = 0; i < 4096; i++) {
            surfaces.push_back(std::make_unique<Surface>());
            surfaces.back()->object = i + 1;
            order.push_back({ surfaces.back().get(), 5, 2 });
        }
        list.append(1, order, true);
        list.check();
        assert(list.writes == 4096);
        std::shuffle(order.begin(), order.end(), random);
        list.append(2, order, true);
        list.check();
        assert(list.writes == 4096 && list.light_writes == 0);
        list.slots.for_each_written_span([](uint32_t, uint32_t) { assert(false); });
        // Passes that need the same record share it.
        list.append(2, order, false);
        list.check();
        assert(list.slots.get_count() == 4096);
        // Only what changes is written, and of the record only the lights.
        list.append(3, order, true);
        list.writes = list.light_writes = 0; // It has grown.
        order[7].lights = 3;
        order[9].value = 6;
        list.append(3, order, true);
        list.check();
        assert(list.writes == 1 && list.light_writes == 1);
        // Another buffer does not have any of it yet.
        list.append(3, order, true, 1);
        list.check();
        assert(list.writes == 1 + 4096);
        // Others, long after: they take the place of the ones no longer drawn.
        std::vector<std::unique_ptr<Surface>> others;
        order.clear();
        for (uint32_t i = 0; i < 4096; i++) {
            others.push_back(std::make_unique<Surface>());
            others.back()->object = 5000 + i;
            order.push_back({ others.back().get(), 5, 2 });
        }
        list.append(100, order, true);
        list.check();
        assert(list.slots.get_count() == 4096);
        assert(surfaces[0]->slot == InstanceSlots::NO_SLOT);
    }
    uint32_t restarts = 0;
    for (uint32_t round = 0; round < 40; round++) {
        List list;
        std::vector<std::unique_ptr<Surface>> surfaces;
        uint64_t next_object = 1, frame = 1;
        const uint32_t most = round % 4 == 0 ? 6000 : 60;
        for (uint32_t step = 0; step < 60; step++) {
            frame += random() % 20 == 0 ? 100 : 1;
            for (uint32_t i = random() % most; i > 0 && surfaces.size() < most; i--) {
                surfaces.push_back(std::make_unique<Surface>());
                surfaces.back()->object = next_object++;
            }
            for (uint32_t i = random() % (surfaces.size() / 4 + 1); i > 0; i--) {
                const uint32_t which = random() % surfaces.size();
                list.slots.release(surfaces[which]->slot);
                surfaces.erase(surfaces.begin() + which);
            }
            for (uint32_t passes = 1 + random() % 5, pass = 0; pass < passes; pass++) {
                std::vector<Pass> order;
                for (const std::unique_ptr<Surface> &surface : surfaces) {
                    if (random() % 3 != 0) {
                        // Now and then a pass needs another value than the one before.
                        order.push_back({ surface.get(), random() % 10 == 0 ? pass : 7, step / 8 + (random() % 20 == 0 ? pass : 0) });
                    }
                }
                std::shuffle(order.begin(), order.end(), random);
                list.append(frame, order, pass == 0, step % List::BUFFERS);
            }
            list.check();
            std::map<uint32_t, uint64_t> owners;
            for (const std::unique_ptr<Surface> &surface : surfaces) {
                if (surface->slot != InstanceSlots::NO_SLOT) {
                    assert(owners.emplace(surface->slot, surface->object).second);
                }
            }
        }
        restarts += list.restarts;
    }
    assert(restarts > 0);
    puts("Instance slots: every element finds its record, what does not change stays in place");
}
'''
with tempfile.TemporaryDirectory() as directory:
    path = Path(directory) / 'test.cpp'
    path.write_text(fixture)
    stand_in = Path(directory) / 'core/templates/local_vector.h'
    stand_in.parent.mkdir(parents=True)
    stand_in.write_text(local_vector)
    executable = Path(directory) / 'test'
    subprocess.run([os.environ.get('CXX', 'g++'), '-std=c++17', '-O1', '-Wall', '-Wextra', '-Werror', '-I', directory, '-I', str(ROOT), str(path), '-o', str(executable)], check=True)
    subprocess.run([str(executable)], check=True)
