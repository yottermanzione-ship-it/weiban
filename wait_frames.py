"""Keep the already-open Web.app foreground after XCTest has finished interacting with SpringBoard."""
from pathlib import Path
import json
import time
import frames

base=Path('evidence')
started=time.monotonic()
last=None
while time.monotonic()-started<1050:
    rows=sorted(base.glob('*-system-*.json'))
    progress=(bool((base/'native-icon-tapped').exists()),len(rows),frames.pending())
    if progress!=last:
        print('Home Screen action, saved frames, next state:',progress,flush=True)
        last=progress
    if (base/'native-complete').exists():
        installed=json.loads((base/'saved-fixture.json').read_text())
        assert installed['fullScreen']=='True',installed
        assert len(rows)==len(frames.order)
        for row in rows:
            state=json.loads(row.read_text())
            assert state.get('standalone')=='true' and state.get('display')=='true',row
        print('Verified installed Safari Web Clip and every native screenshot.',flush=True)
        break
    time.sleep(3)
else:
    raise SystemExit('Capture stalled at '+frames.pending())
