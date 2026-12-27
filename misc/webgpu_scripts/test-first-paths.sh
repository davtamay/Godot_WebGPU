#!/usr/bin/env bash
# Many threads ask an editor for the folders of the system at the same moment, before anything
# else did: what the threads of an export do. Each start of the editor is one attempt.
#   test-first-paths.sh <editor> [attempts]
set -euo pipefail
EDITOR_PATH=$1
ATTEMPTS=${2:-40}
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
touch "$WORK/project.godot"
cat > "$WORK/paths.gd" <<'GD'
extends SceneTree

var ready: int = 0
var go: bool = false
var lock: Mutex = Mutex.new()

func ask() -> Array:
	lock.lock()
	ready += 1
	lock.unlock()
	while not go:
		pass
	return [OS.get_temp_dir(), OS.get_cache_dir()]

func _init() -> void:
	var threads: Array[Thread] = []
	for i in maxi(4, OS.get_processor_count()):
		threads.push_back(Thread.new())
		threads[i].start(ask)
	while ready < threads.size():
		OS.delay_msec(1)
	go = true
	var answers: Dictionary = {}
	for thread in threads:
		answers[thread.wait_to_finish()] = true
	print("ANSWERS %d %s" % [answers.size(), answers.keys()])
	quit()
GD
failed=0
for ((i = 1; i <= ATTEMPTS; i++)); do
	log=$(timeout 60 "$EDITOR_PATH" --headless --path "$WORK" --script paths.gd 2>&1) || log+=$'\nexit code not 0'
	if ! grep -q '^ANSWERS 1 ' <<< "$log" || grep -qE 'CowData|exit code not 0' <<< "$log"; then
		failed=$((failed + 1))
		if [ "$failed" = 1 ]; then echo "$log"; fi
	fi
done
echo "$failed of $ATTEMPTS attempts failed"
[ "$failed" = 0 ]
