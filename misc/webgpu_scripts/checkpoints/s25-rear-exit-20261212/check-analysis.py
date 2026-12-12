"""Two known 70 ms intervals with identical game samples and different causes."""
from copy import deepcopy
from math import isclose
from analyze import runs

columns = ['us','px','pz','horizontal_speed','content_blocked']
rows = [[1000*t,5,-94.9,7.5,False] for t in [101,117,187,204]]
game = {'rows':rows,'columns':columns,'marked_us':210000,'tier':'high','profile':'Stress 4x',
        'renderer':'webgpu','engine':'58abe1ba3dde203c63107b024b653b51865aa628',
        'fidelity':{'ssil':True,'spot_shadows':True,'msaa':4},'browser':{'visibility':'visible','visibility_events':[]}}
control = {'game':game,'id':'test','role':'control','anchor_ms':[210,210], 'backing_px':[822,1502],'user_marks_ms':[]}
for submit_stall in [False, True]:
    trace = dict(deepcopy(control), role='trace', loss=[0,0,0,False],track_queue=False,
                 other_api=[],long_tasks=[],user_marks_ms=[190])
    calls = [(100,104),(116,183 if submit_stall else 120),(186,190),(203,207)]
    trace['raf'] = [{'start':a-.1,'end':b+.1, 'submit':[], 'acquire':[]} for a,b in calls]
    if submit_stall:
        trace['raf'][1]['submit'] = [{'start':118,'end':182}]
    trace['engine_calls_ms'] = calls
    result = runs({'version':1,'id':'test','control':control,'trace':trace})['trace']
    gap, = result['attribution']['rear_at_speed']['over_50_ms']
    split = gap['ms_by_boundary']
    assert gap['clock_match'] and gap['ms'] == 70 and isclose(sum(split.values()),70)
    assert result['unambiguous_game_clock_matches'] == [4,4]
    assert result['optional_player_mark_attribution'][0]['largest_preceding_interval'] == gap
    assert (split['queue_submit_in_godot'] == 64) if submit_stall else isclose(split['outside_observed_raf'],65.8)
print('Verified callback-gap and queue-submission attribution.')
