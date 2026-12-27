#!/usr/bin/env python3
"""Execute InstanceSlots against a model of the renderer's instance lists.

Every element of every fill must find its own record at the index it was given,
within the size that was asked for. What does not change must stay in place.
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
    uint64_t object, value;
};
struct Surface {
    uint32_t slot = InstanceSlots::NO_SLOT;
    uint64_t object = 0, value = 0;
};
struct Element {
    Surface *surface;
    Record record;
    uint32_t index;
};
struct List {
    InstanceSlots slots;
    std::vector<Record> buffer;
    std::vector<Element> elements;
    uint32_t restarts = 0;

    // As _fill_instance_data does it, the start over in a larger buffer included.
    void append(uint64_t p_frame, const std::vector<std::pair<Surface *, uint64_t>> &p_elements, bool p_first) {
        if (p_first) {
            elements.clear();
        }
        size_t offset = elements.size();
        for (const auto &[surface, value] : p_elements) {
            elements.push_back({ surface, { surface->object, value }, 0 });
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
        if (buffer.size() < slots.get_required_count()) {
            buffer.assign(slots.get_required_count(), Record{ 0, 0 });
            if (offset != 0) {
                restarts++;
                offset = 0;
                slots.begin_fill(p_frame);
                for (Element &element : elements) {
                    slots.reserve(element.surface->slot);
                }
                assert(slots.get_required_count() <= buffer.size());
            }
        }
        for (size_t i = offset; i < elements.size(); i++) {
            elements[i].index = slots.write(elements[i].surface->slot, elements[i].record, buffer.data());
        }
        assert(slots.get_count() <= buffer.size());
    }
    void check() const {
        for (const Element &element : elements) {
            assert(element.index < slots.get_count());
            const Record &record = buffer.at(element.index);
            assert(record.object == element.record.object && record.value == element.record.value);
        }
    }
};

int main() {
    std::mt19937 random(11);
    {
        // A new order moves nothing, and a surface that leaves gives way.
        List list;
        std::vector<std::unique_ptr<Surface>> surfaces;
        std::vector<std::pair<Surface *, uint64_t>> order;
        for (uint32_t i = 0; i < 4096; i++) {
            surfaces.push_back(std::make_unique<Surface>());
            surfaces.back()->object = i + 1;
            order.push_back({ surfaces.back().get(), 5 });
        }
        list.append(1, order, true);
        const std::vector<Record> before = list.buffer;
        std::shuffle(order.begin(), order.end(), random);
        list.append(2, order, true);
        list.check();
        assert(memcmp(before.data(), list.buffer.data(), before.size() * sizeof(Record)) == 0);
        // Passes that need the same record share it.
        list.append(2, order, false);
        list.check();
        assert(list.slots.get_count() == 4096);
        // Others, long after: they take the place of the ones no longer drawn.
        std::vector<std::unique_ptr<Surface>> others;
        order.clear();
        for (uint32_t i = 0; i < 4096; i++) {
            others.push_back(std::make_unique<Surface>());
            others.back()->object = 5000 + i;
            order.push_back({ others.back().get(), 5 });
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
                std::vector<std::pair<Surface *, uint64_t>> order;
                for (const std::unique_ptr<Surface> &surface : surfaces) {
                    if (random() % 3 != 0) {
                        // Now and then a pass needs another value than the one before.
                        order.push_back({ surface.get(), random() % 10 == 0 ? pass : 7 });
                    }
                }
                std::shuffle(order.begin(), order.end(), random);
                list.append(frame, order, list.elements.empty() || pass == 0);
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
