from pathlib import Path
import json
import os
import subprocess
import threading
import time

order = ['entry']
for version in ['before','after']:
    order += [version+'-'+action for action in ['load','open','collapse','top','back']]
for version in ['before','after']:
    order += [version+'-'+action for action in ['photoLoad','photoOpen','photoCollapse','photoTop','photoBack']]
lock = threading.Lock()
root = Path('evidence')
def filename(key, extension):
    return root / f'{order.index(key):02}-system-{key}.{extension}'
def pending():
    return next((k for k in order if not filename(k,'json').exists()),'complete')
def capture(data):
    key = data['key']
    if key not in order or data.get('standalone')!='true' or data.get('display')!='true':
        raise ValueError('Expected this installed Safari Web App')
    with lock:
        if filename(key,'json').exists() or key!=pending():
            return pending()
        time.sleep(0.7)
        path = filename(key,'png')
        for attempt in range(2):
            try:
                subprocess.run(['xcrun','simctl','io',os.environ['UDID'],'screenshot',str(path)],check=True,timeout=150)
                break
            except (subprocess.SubprocessError,OSError):
                if attempt: raise
        filename(key,'json').write_text(json.dumps(data,indent=2))
        if key==order[-1]: (root/'native-complete').write_text('captured')
        print('Captured '+key+'; next '+pending(),flush=True)
        return pending()
