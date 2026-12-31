"""Offline index ordering for opaque and alpha-tested triangle lists.

Reorder only within a single surface/material. Do not opt in for blended
materials, primitive-index-dependent shaders or order-dependent depth ties.
The vertex streams, each oriented triangle and draw counts stay intact.
"""
from collections import Counter, defaultdict
import numpy as np


def fetch_cost(indices, width):
    """Unique indices per fixed triangle window, a locality proxy."""
    return sum(len(set(indices[i:i+width].flat)) for i in range(0, len(indices), width))


def order_cards(indices):
    if (indices.ndim != 2 or indices.shape[1] != 3 or not len(indices)
            or indices.dtype.kind not in "iu" or indices.min() < 0):
        raise ValueError("Expected nonnegative indexed triangles")
    # Keep the source order as the deterministic tie breaker. Never change
    # triangle rotation, even when an alternative first index fits better.
    faces = [tuple(map(int, t)) for t in indices]
    graph = defaultdict(set)
    for i, face in enumerate(faces):
        for v in face:
            graph[v].add(i)
    remaining = set(range(len(faces)))
    order = []
    frontier = set()
    cache = []
    while remaining:
        def rank(i):
            ids = faces[i]
            hits = sum(v in cache for v in ids)
            closed = sum(len(graph[v]) == 1 for v in ids)
            pending = sum(len(graph[v]) for v in ids)
            return (-hits, -closed, pending, i)
        k = min(frontier, key=rank) if frontier else min(remaining)
        remaining.remove(k)
        order.append(k)
        for v in faces[k]:
            if v in cache:
                cache.remove(v)
            cache.append(v)
            graph[v].discard(k)
            frontier.update(graph[v])
        del cache[:-16]
        frontier.discard(k)
    attempts = [indices, indices[order], indices[np.argsort(indices.min(axis=1), kind='stable')]]
    def score(t):
        return tuple(fetch_cost(t, w) for w in (16, 32, 64, 128))
    base = score(indices)
    candidates = [t for t in attempts if all(a <= b for a, b in zip(score(t), base))]
    result = min(candidates, key=lambda t: sum(score(t)))
    if Counter(map(tuple, result)) != Counter(map(tuple, indices)):
        raise ValueError('Triangle permutation failed')
    return result.copy()
