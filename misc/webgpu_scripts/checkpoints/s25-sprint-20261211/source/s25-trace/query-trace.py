import json
import sys
from pathlib import Path
sys.path.insert(0,'C:/Users/davta/work/s25-shadow-merge-20261210/python-tools')
from perfetto.trace_processor import TraceProcessor

trace=Path(sys.argv[1])
queries=json.loads(Path(sys.argv[2]).read_text(encoding='utf-8'))
result={}
with TraceProcessor(trace=str(trace)) as tp:
    for name,sql in queries.items():
        try:
            result[name]=[vars(row) for row in tp.query(sql)]
        except Exception as error:
            result[name]={'error':str(error)}
out=Path(sys.argv[3])
out.write_text(json.dumps(result,indent=2),encoding='utf-8')
print(json.dumps(result))
