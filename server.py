from http.server import ThreadingHTTPServer,BaseHTTPRequestHandler
from pathlib import Path
import json
import gzip
import subprocess
import os
import time
import plistlib
import zlib
import struct
from urllib.parse import urlsplit,parse_qs
state={}
command={'key':'gray'}
browser_ready={}
def profile():
 def chunk(kind, data):
  return struct.pack('>I',len(data))+kind+data+struct.pack('>I',zlib.crc32(kind+data))
 rows=(b'\0'+b'\x68\x55\x73'*128)*128
 icon=b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>2I5B',128,128,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(rows))+chunk(b'IEND',b'')
 clip=dict(PayloadVersion=1,PayloadType='com.apple.webClip.managed',PayloadIdentifier='test.fixture.topclip.payload',PayloadUUID='67B01E2B-1FC5-4B31-A23D-6F893AB2C38A',Label='TopProbe',URL='http://127.0.0.1:8123/probe',FullScreen=True,IsRemovable=True,Precomposed=True,Icon=icon)
 return plistlib.dumps(dict(PayloadVersion=1,PayloadType='Configuration',PayloadIdentifier='test.fixture.topclip',PayloadUUID='29292BB0-EFD4-4E1F-9BB4-A51D18255ADA',PayloadDisplayName='TopProbe local fixture',PayloadContent=[clip]))
class Handler(BaseHTTPRequestHandler):
 def log_request(self,code='-',size='-'):
  if urlsplit(self.path).path not in ('/command','/state','/health'): super().log_request(code,size)
 def do_GET(self):
  url=urlsplit(self.path)
  if url.path in ('/before/','/after/'):
   variant=url.path.strip('/')
   html=gzip.decompress(Path('product/'+variant+'.html.gz').read_bytes()).decode()
   html=html.replace("connect-src 'none'","connect-src 'self'").replace('./manifest.webmanifest','/manifest.webmanifest').replace('</body>','<script src="/control.js"></script></body>')
   typ='text/html';body=html.encode()
  elif url.path=='/control.js':
   typ='application/javascript';body=Path('product/control.js').read_bytes()
  elif url.path in ('/assets/old-ui/icons/wechat/camera.svg','/assets/old-ui/icons/wechat/back_crop.svg'):
   typ='image/svg+xml';body=(Path('product')/url.path.rsplit('/',1)[1]).read_bytes()
  elif url.path=='/manifest.webmanifest':
   typ='application/manifest+json'; body=json.dumps({'id':'/probe','name':'TopProbe','short_name':'TopProbe','start_url':'/probe','scope':'/','display':'standalone','theme_color':'#07c160','background_color':'#07c160'}).encode()
  elif url.path=='/trace':
   sample={k:v[-1] for k,v in parse_qs(url.query).items()}
   if sample.get('standalone')=='true': state.clear();state.update(sample)
   if sample.get('standalone')=='false' and sample.get('key')=='gray': browser_ready['at']=time.time()
   typ='text/plain';body=b'ok';print('FIXTURE '+str(sample),flush=True)
  elif url.path=='/state':
   typ='application/json';body=json.dumps(state.copy()).encode()
  elif url.path=='/health':
   typ='text/plain';body=(b'ready' if browser_ready else b'starting')
  elif url.path=='/openprofile':
   subprocess.Popen(['xcrun','simctl','openurl',os.getenv('UDID','booted'),'http://127.0.0.1:8123/fixture.mobileconfig'])
   typ='text/plain';body=b'ok'
  elif url.path=='/fixture.mobileconfig':
   typ='application/x-apple-aspen-config';body=profile()
  elif url.path=='/command':
   value=parse_qs(url.query).get('set',[])
   if value: command['key']=value[0]
   typ='application/json';body=json.dumps(command.copy()).encode()
  elif url.path=='/reopen':
   browser_ready.clear()
   subprocess.Popen(['xcrun','simctl','openurl',os.getenv('UDID','booted'),'http://127.0.0.1:8123/probe'])
   typ='application/json';body=b'{}'
  elif url.path=='/favicon.ico':
   self.send_error(404);return
  else:
   typ='text/html';body=Path('fixture.html').read_bytes()
  self.send_response(200);self.send_header('Content-Type',typ);self.send_header('Cache-Control','no-store');self.end_headers();self.wfile.write(body)
ThreadingHTTPServer(('127.0.0.1',8123),Handler).serve_forever()
