"""Compile the real ETC row kernel with a mock pool. Run from a compiler shell."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import sys

root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path(__file__).resolve().parents[2]
pool = (root / "core/object/worker_thread_pool.cpp").read_text(encoding="utf-8")
etc = (root / "modules/etcpak/image_decompress_etcpak.cpp").read_text(encoding="utf-8")
header = (root / "modules/etcpak/image_decompress_etcpak.h").read_text(encoding="utf-8")
library = root / "thirdparty/etcpak"


def between(text, begin, end):
    start = text.index(begin)
    return text[start:text.index(end, start)]


admission = between(pool, "if (p_func == _idle_group_dispatch)", "\n#endif")
assert pool.index("MutexLock<BinaryMutex> lock(task_mutex);", pool.index("WorkerThreadPool::_add_group_task(")) < pool.index(admission) < pool.index("_post_tasks(tasks_posted,")
assert "parked_workers++;" in pool and "parked_workers--;" in pool
assert etc.index("Thread::is_main_thread()") < etc.index('find("--parallel-etc-rows")') < etc.index("try_run_idle_group(")
assert "mipmap_w >= 512 && mipmap_h >= 512 && !(mipmap_w % 4) && !(mipmap_h % 4)" in etc
program = r"""
#include <algorithm>
#include <array>
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <thread>
#include <vector>
#include "DecodeRGB.hpp"

#define WEBGPU_ENABLED
#define WEB_ENABLED
#define THREADS_ENABLED
#define MIN std::min

struct Thread {
    static bool main;
    static bool is_main_thread() { return main; }
};
bool Thread::main = true;
struct Queue {
    bool busy = false;
    bool first() { return busy; }
} task_queue, low_priority_task_queue;
int runlevel = 0;
constexpr int RUNLEVEL_NORMAL = 0;

struct WorkerThreadPool {
    enum { INVALID_TASK_ID = -1 };
    static WorkerThreadPool *singleton;
    static WorkerThreadPool *get_singleton() { return singleton; }
    std::array<std::thread, 4> threads;
    int wakes = 0, joins = 0;
    void _notify_threads(void *, unsigned int, int) { ++wakes; }
    int add_native_group_task(void (*p_func)(void *, uint32_t), void *data, int count, int p_tasks, bool high, const char *);
    void wait_for_group_task_completion(int) {
        for (auto &t : threads) if (t.joinable()) t.join();
        ++joins;
    }
};
WorkerThreadPool *WorkerThreadPool::singleton;
""" + between(pool, "static int parked_workers", "\n#endif") + r"""
int WorkerThreadPool::add_native_group_task(void (*p_func)(void *, uint32_t), void *data, int count, int p_tasks, bool high, const char *) {
    assert(high);
""" + admission + r"""
    assert(p_tasks >= 2 && p_tasks <= 4);
    for (int j=0; j<p_tasks; ++j) {
        threads[j] = std::thread([=] {
            for (int i=j; i<count; i+=p_tasks) p_func(data, count-1-i);
        });
    }
    return 1;
}
""" + between(header, "enum EtcpakFormat", "void _decompress_etc") + between(etc, "#define ETCPAK_R_BLOCK_SIZE", "void _decompress_etc(Image") + r"""
int main() {
    WorkerThreadPool pool;
    auto declined = [] {
        assert(!try_run_idle_group(_decompress_rows, nullptr, 16, 8));
    };
    declined();
    WorkerThreadPool::singleton = &pool;
    declined();
    parked_workers=1; declined();
    parked_workers=4;
    Thread::main=false; declined(); Thread::main=true;
    runlevel=1; declined(); runlevel=0;
    task_queue.busy=true; declined(); task_queue.busy=false;
    low_priority_task_queue.busy=true; declined(); low_priority_task_queue.busy=false;
    assert(pool.wakes==0 && pool.joins==0);
    for (int workers : {2,3,4}) {
        parked_workers=workers;
        for (auto format : {Etcpak_RG,Etcpak_RGB}) {
            for (int h : {512,516,616,1024,2048}) {
                int w=1024;
                std::vector<uint8_t> src(w*h/(format==Etcpak_RGB?2:1));
                for (size_t i=0;i<src.size();++i) src[i]=uint8_t(i*79u+15u);
                std::vector<uint8_t> serial(w*h*4,0), parallel(w*h*4,1);
                decompress_image(format,src.data(),serial.data(),w,h);
                ETCRowJob job{format,src.data(),parallel.data(),w,h,16};
                assert(try_run_idle_group(_decompress_rows,&job,16,8));
                assert(serial==parallel);
            }
        }
    }
    assert(pool.wakes==30 && pool.joins==30);
    puts("PASS: admission fallbacks and 30 threaded ETC mip comparisons");
}
"""
with tempfile.TemporaryDirectory() as tmp:
    source = Path(tmp) / "rows.cpp"
    source.write_text(program, encoding="utf-8")
    files = [source, library / "DecodeRGB.cpp", library / "Tables.cpp"]
    if os.name == "nt" and shutil.which("cl"):
        cmd = ["cl", "/nologo", "/std:c++17", "/O2", "/EHsc", "/I" + str(library), *files]
    else:
        cmd = [os.environ.get("CXX", "c++"), "-O2", "-std=c++17", "-pthread", "-I", library, *files, "-o", "rows"]
    subprocess.run(cmd, cwd=tmp, check=True)
    subprocess.run([Path(tmp) / ("rows.exe" if os.name == "nt" else "rows")], cwd=tmp, check=True, timeout=30)
