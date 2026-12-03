from pathlib import Path
import json
import subprocess
import sys
import time
from urllib.request import urlopen

def get(s):
    with urlopen('http://localhost:8123/'+s,timeout=3) as r:
        return json.load(r)
keys = ['gray','app','clip','white','clipBack','sentinel','solid','clipWhite','root']
for variant in ['before','after']:
    keys.extend(variant+'-'+action for action in ['load','open','collapse','top','back','selectPhoto','photoOpen','photoCollapse','photoTop','photoBack'])
evidence=Path('evidence')
for i,k in enumerate(keys):
    deadline=time.monotonic()+(1100 if i==0 else 15)
    if i: get('command?set='+k)
    while time.monotonic()<deadline:
        try:
            state=get('state')
            if state.get('key')==k and state.get('standalone')=='true': break
        except OSError: pass
        time.sleep(0.2)
    else:
        sys.exit('No installed-mode sample for '+k)
    time.sleep(0.7)
    dest=evidence/f'{i:02d}-system-{k}.png'
    subprocess.run(['xcrun','simctl','io',sys.argv[1],'screenshot',str(dest)],check=True)
    (dest.with_suffix('.json')).write_text(json.dumps(state,indent=2))
Path('evidence/native-complete').write_text('captured')
print('Native Home Screen capture complete',flush=True)
