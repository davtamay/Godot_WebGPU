extends SceneTree

const Budget = preload("refinement_budget.gd")
class Lease extends RefCounted:
	var allowed := true
	func refine() -> bool:
		return allowed

func _initialize() -> void:
	for period in [33333, 16667, 13889, 11111, 8333]:
		var b := Budget.new()
		var a := Lease.new()
		var other := Lease.new()
		var t := 0
		b.observe(t, period, 1000)
		assert(not b.request(a, 100))
		for n in 240:
			t += period
			b.observe(t, period, 1000, period)
			assert(not b.request(a, 100))
		for fault in ["hot", "paused", "target", "late", "duplicate", "memory", "none"]:
			for n in 80:
				t += period
				b.observe(t, period, 1000)
			assert(not b.request(a, 1001))
			assert(not b.request(a, -1))
			assert(not b.request(a, 10, false))
			a.allowed = false
			assert(not b.request(a, 500))
			a.allowed = true
			if fault != "none":
				if fault != "duplicate":
					t += period * (2 if fault == "late" else 1)
				b.observe(t, period + (1 if fault == "target" else 0), 0 if fault == "memory" else 1000, -1, fault == "paused", fault == "hot")
				assert(not b.request(a, 100))
		assert(b.request(a, 900))
		assert(not b.request(other, 1))
		b.settle(other, "closed")
		b.settle(a, "loading")
		assert(b.reserved_bytes() == 900)
		b.observe(t+period, period, 1000)
		assert(not b.request(other, 1))
		b.settle(a, "bound")
		assert(b.reserved_bytes() == 0 and not b.request(a, 10))
		for n in 82:
			t += period
			b.observe(t, period, 1000)
		assert(b.request(other, 123))
		other = null
		assert(b.reserved_bytes() == 0)
		assert(b.admitted == 2)
	print("PASS optional material budget at 30/60/72/90/120 Hz, pressure, memory, recovery and lifetime")
	quit()
