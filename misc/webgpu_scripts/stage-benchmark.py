#!/usr/bin/env python3
"""Stage a validated native export with a separate, reusable phone observer."""
import argparse
import hashlib
import html
import json
from pathlib import Path
import shutil

PAGE = '''<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>__TITLE__</title><link rel="icon" href="native/game.icon.png"><style>html,body,iframe{margin:0;width:100%;height:100%;border:0;overflow:hidden;background:#051219}</style></head><body><iframe id="game" allow="autoplay; fullscreen" allowfullscreen></iframe><script>
const config=__CONFIG__;
const frame=document.getElementById('game');
let stopCurrent=()=>{};
frame.onload=()=>{
 stopCurrent();
 const c=frame.contentWindow;
 const base=()=>({engine:config.engine,page:c.location.pathname,user_agent:c.navigator.userAgent});
 const emit=(kind,data)=>console.log('BENCHMARK_'+kind+' '+JSON.stringify({...base(),...data}));
 for(const level of ['log','warn','error']){
  const original=c.console[level].bind(c.console);
  c.console[level]=(...args)=>{original(...args);const text=args.map(String).join(' ');if(level==='error'||config.prefixes.some(p=>text.startsWith(p)))emit('EVENT',{level,text,t:c.performance.now()});};
 }
 c.addEventListener('error',e=>emit('ERROR',{message:e.message}));
 c.addEventListener('unhandledrejection',e=>emit('ERROR',{message:String(e.reason)}));
 let reported=false,failed=false,lastFrame=0,gaps=[],batchStart=0;
 if(c.GPUCanvasContext){
  const original=c.GPUCanvasContext.prototype.getCurrentTexture;
  c.GPUCanvasContext.prototype.getCurrentTexture=function(...args){
   const texture=original.apply(this,args),t=c.performance.now();
   if(reported&&!failed&&!c.document.hidden){if(lastFrame)gaps.push(t-lastFrame);lastFrame=t;if(!batchStart)batchStart=t;}
   return texture;
  };
 }
 c.document.addEventListener('visibilitychange',()=>{lastFrame=0;gaps=[];batchStart=0;});
 const frameTimer=setInterval(()=>{
  if(!gaps.length)return;
  const values=gaps;gaps=[];const start=batchStart;batchStart=c.performance.now();values.sort((a,b)=>a-b);
  const q=p=>values[Math.floor((values.length-1)*p)];
  emit('FRAMES',{start_ms:start,end_ms:batchStart,samples:values.length,p50_ms:q(.5),p95_ms:q(.95),p99_ms:q(.99),max_ms:values.at(-1),over_50_ms:values.filter(v=>v>50).length,scope:'frame acquisition intervals; includes observer overhead; not GPU execution time'});
 },10000);
 const pipelines=()=>{const rows=c.__godotWebGPUPipelineTimings||[];for(let start=0;start<rows.length;start+=32)emit('PIPELINES',{start,total:rows.length,rows:rows.slice(start,start+32)});};
 const started=performance.now();
 const timer=setInterval(()=>{
  if(c.__godotWebGPUStartup?.error){failed=true;reported=true;window.__benchmarkError=c.__godotWebGPUStartup;emit('LOAD_ERROR',{startup:c.__godotWebGPUStartup});pipelines();clearInterval(timer);return;}
  const ready=c.__godotWebGPUCompilesPending===0&&(c.__godotWebGPUPackPending===undefined||c.__godotWebGPUPackPending===0)&&c.document.querySelector('canvas')&&!c.document.getElementById('status')&&!c.document.getElementById('godot-webgpu-preparing');
  if(ready){
   reported=true;
   const resources=c.performance.getEntriesByType('resource').filter(r=>/\\.(wasm|pck|pack)(?:\\.gz)?(?:$|\\?)/.test(r.name)).map(r=>({name:r.name.split('/').pop(),start:r.startTime,end:r.responseEnd,encoded:r.encodedBodySize,decoded:r.decodedBodySize,transfer:r.transferSize,worker_start:r.workerStart}));
   window.__benchmarkReady={ready_ms:c.performance.now(),startup:c.__godotWebGPUStartup,pack_stats:c.__godotWebGPUPackStats,resources,worker_controlled:!!c.navigator.serviceWorker.controller,isolated:c.crossOriginIsolated};
   emit('LOAD',window.__benchmarkReady);pipelines();clearInterval(timer);
  }else if(performance.now()-started>180000){failed=true;emit('LOAD_TIMEOUT',{startup:c.__godotWebGPUStartup});clearInterval(timer);}
 },100);
 c.navigator.serviceWorker?.ready.then(reg=>emit('CACHE_READY',{scope:reg.scope,t:c.performance.now()}));
 stopCurrent=()=>{clearInterval(timer);clearInterval(frameTimer);};
};
window.addEventListener('pagehide',()=>stopCurrent(),{once:true});
frame.src='native/game.html'+config.query;
</script></body></html>'''


def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('workflow', type=Path)
    parser.add_argument('benchmark_report', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--title', default='Engine benchmark')
    parser.add_argument('--query', default='')
    parser.add_argument('--forward-prefix', action='append', default=[])
    parser.add_argument('--content-export', type=Path, help='Partitioned export; requires its adjacent partition report')
    args = parser.parse_args()
    workflow = args.workflow.resolve(strict=True)
    source = workflow / 'export'
    report = json.loads((workflow / 'report.json').read_text(encoding='utf-8'))
    partitioned = args.content_export is not None
    if partitioned:
        source = args.content_export.resolve(strict=True)
        partition = json.loads((source.parent / (source.name + '-partition.json')).read_text())
        if (Path(partition['native_workflow']).resolve() != workflow or
                partition['native_export_sha256'] != report['export_sha256'] or
                partition['engine'] != report['engine'] or not partition['resource_bytes_preserved']):
            raise ValueError('Partition provenance does not match the native workflow')
        report['export_sha256'] = partition['export_sha256']
    benchmark = json.loads(args.benchmark_report.read_text(encoding='utf-8'))
    if report.get('status') != 'passed' or not report.get('source_unchanged') or not benchmark.get('passed'):
        raise ValueError('Both native startup workflow and gameplay benchmark must pass')
    if Path(benchmark['source']).resolve() != source.resolve():
        raise ValueError('Gameplay benchmark must validate this exact local export')
    if benchmark.get('export_sha256') != report['export_sha256']:
        raise ValueError('Gameplay benchmark must validate these exact export bytes')
    for name, expected in report['export_sha256'].items():
        if Path(name).is_absolute() or '\\' in name or any(p in ('', '.', '..') for p in name.split('/')) or digest(source / name) != expected:
            raise ValueError('Export changed after validation: ' + name)
    output = args.output.resolve()
    if output.exists() or output.is_relative_to(workflow):
        raise ValueError('Choose a new output directory outside the workflow')
    query = args.query
    if query and not query.startswith('?'):
        query = '?' + query
    config = {'engine': report['engine'], 'query': query, 'prefixes': args.forward_prefix}
    serialized = json.dumps(config).replace('<', '\\u003c').replace('>', '\\u003e').replace('&', '\\u0026')
    output.mkdir(parents=True)
    native = output / 'native'
    native.mkdir()
    for name in report['export_sha256']:
        (native / name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source / name, native / name)
    actual = {p.relative_to(native).as_posix(): digest(p) for p in native.rglob('*') if p.is_file()}
    if actual != report['export_sha256']:
        raise ValueError('Staged bytes differ from validated export')
    page = PAGE.replace('__TITLE__', html.escape(args.title)).replace('__CONFIG__', serialized)
    if partitioned:
        # The observer has its own narrow worker; the child keeps its native
        # app worker and the content store keeps its verified object cache.
        page = page.replace('</body>', '<script>navigator.serviceWorker.register("observer.worker.js").catch(e=>console.error("Observer cache:",e));</script></body>')
        worker = '''const CACHE = 'godot-observer-' + self.registration.scope;
self.addEventListener('install', event => event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(['index.html','native/game.icon.png']))));
self.addEventListener('fetch', event => {
 const url = new URL(event.request.url), scope = new URL(self.registration.scope);
 const file = url.pathname === scope.pathname + 'index.html' ? 'index.html' : url.pathname === scope.pathname + 'native/game.icon.png' ? 'native/game.icon.png' : null;
 if (url.origin === scope.origin && file) {
  event.respondWith(caches.open(CACHE).then(async cache => (await cache.match(file)) || fetch(event.request)));
 }
});
'''
        (output / 'observer.worker.js').write_text(worker, encoding='utf-8')
    (output / 'index.html').write_text(page, encoding='utf-8')
    manifest = {'engine': report['engine'], 'workflow': str(workflow), 'benchmark_report': str(args.benchmark_report.resolve()),
                'native_files_unmodified': not partitioned, 'resource_bytes_preserved': partitioned,
                'sha256': actual, 'observer': 'Separate parent page; startup, bounded pipeline chunks, selected console events and frame acquisition intervals. Content exports also cache the observer page for offline restart.', 'query': query}
    (output / 'benchmark-manifest.json').write_text(json.dumps(manifest, indent=2), encoding='utf-8')
    print(output / 'index.html')


if __name__ == '__main__':
    main()
