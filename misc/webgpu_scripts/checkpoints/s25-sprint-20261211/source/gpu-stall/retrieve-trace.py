import gzip, json, subprocess, sys, time
from pathlib import Path
root=Path(sys.argv[1])
report=json.loads((root/'report.json').read_text())
name=report['runs'][0]['trace']
config=report['config']['device']
remote=f"adb -s '{config['serial']}' exec-out gzip -1 -c /data/misc/perfetto-traces/{name}"
compressed=root/(name+'.gz')
started=time.monotonic()
with compressed.open('wb') as out:
    proc=subprocess.Popen([config['ssh'],'-F',config['ssh_config'],config['host'],remote],stdout=out,stderr=subprocess.PIPE)
    while proc.poll() is None:
        time.sleep(10)
        print(json.dumps({'stage':'download','seconds':round(time.monotonic()-started),'bytes':compressed.stat().st_size}),flush=True)
        if time.monotonic()-started>600:
            proc.kill();raise TimeoutError('Trace transfer exceeded 10 minutes')
    stderr=proc.stderr.read().decode(errors='replace')
    if proc.returncode:raise RuntimeError(stderr)
with gzip.open(compressed,'rb') as src,(root/name).open('wb') as dst:
    while data:=src.read(1024*1024):dst.write(data)
print(json.dumps({'stage':'complete','trace':str(root/name),'bytes':(root/name).stat().st_size}),flush=True)
