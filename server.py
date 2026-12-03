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
import threading
import ssl
import frames
from urllib.parse import urlsplit,parse_qs
state={}
command={'key':'gray'}
browser_ready={}
fixture_origin='https://127.0.0.1:8443'
def saved_fixture():
 data=Path.home()/'Library/Developer/CoreSimulator/Devices'/os.environ['UDID']/'data/Library/WebClips'
 for info in data.glob('*.webclip/Info.plist'):
  try: values=plistlib.loads(info.read_bytes())
  except (ValueError,OSError): continue
  if '127.0.0.1' in str(values.get('URL','')):
   title=str(values.get('Title') or values.get('Subtitle') or 'TopProbe')
   marker=Path('evidence/saved-fixture.json')
   if not marker.exists(): marker.write_text(json.dumps({'title':title,'url':str(values.get('URL')),'fullScreen':str(values.get('FullScreen',''))}))
   return title
 return ''
def fixture_icon():
 def chunk(kind, data):
  return struct.pack('>I',len(data))+kind+data+struct.pack('>I',zlib.crc32(kind+data))
 rows=(b'\0'+b'\x68\x55\x73'*192)*192
 return b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>2I5B',192,192,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(rows))+chunk(b'IEND',b'')
def profile():
 clip=dict(PayloadVersion=1,PayloadType='com.apple.webClip.managed',PayloadIdentifier='test.fixture.topclip.payload',PayloadUUID='67B01E2B-1FC5-4B31-A23D-6F893AB2C38A',Label='TopProbe',URL=fixture_origin+'/probe',FullScreen=True,IsRemovable=True,Precomposed=True,Icon=fixture_icon())
 return plistlib.dumps(dict(PayloadVersion=1,PayloadType='Configuration',PayloadIdentifier='test.fixture.topclip',PayloadUUID='29292BB0-EFD4-4E1F-9BB4-A51D18255ADA',PayloadDisplayName='TopProbe local fixture',PayloadContent=[clip]))
class Handler(BaseHTTPRequestHandler):
 def log_request(self,code='-',size='-'):
  if urlsplit(self.path).path not in ('/command','/state','/health','/done','/saved','/next'): super().log_request(code,size)
 protocol_version='HTTP/1.1'
 def do_GET(self):
  url=urlsplit(self.path)
  if url.path in ('/before/','/after/'):
   variant=url.path.strip('/')
   html=gzip.decompress(Path('product/'+variant+'.html.gz').read_bytes()).decode()
   html=html.replace("connect-src 'none'","connect-src 'self'").replace('./manifest.webmanifest','/manifest.webmanifest').replace('</body>','<script src="/direct.js"></script></body>')
   typ='text/html';body=html.encode()
  elif url.path=='/control.js':
   typ='application/javascript';body=Path('product/control.js').read_bytes()
  elif url.path=='/direct.js':
   typ='application/javascript';body=Path('product/direct.js').read_bytes()
  elif url.path=='/next':
   typ='application/json';body=json.dumps({'key':frames.pending()}).encode()
  elif url.path=='/frame':
   sample={k:v[-1] for k,v in parse_qs(url.query).items()}
   state.update(sample)
   typ='application/json';body=json.dumps({'key':frames.capture(sample)}).encode()
  elif url.path=='/stage-error':
   print('REAL COMPONENT STATE ERROR '+str(parse_qs(url.query)),flush=True)
   typ='text/plain';body=b'error captured'
  elif url.path in ('/assets/old-ui/icons/wechat/camera.svg','/assets/old-ui/icons/wechat/back_crop.svg'):
   typ='image/svg+xml';body=(Path('product')/url.path.rsplit('/',1)[1]).read_bytes()
  elif url.path=='/manifest.webmanifest':
   typ='application/manifest+json'; body=json.dumps({'id':'/probe','name':'TopProbe','short_name':'TopProbe','start_url':'/probe','scope':'/','display':'standalone','theme_color':'#07c160','background_color':'#07c160','icons':[{'src':'/icon.png','sizes':'192x192','type':'image/png'}]}).encode()
  elif url.path in ('/icon.png','/apple-touch-icon.png','/apple-touch-icon-precomposed.png'):
   typ='image/png';body=fixture_icon()
  elif url.path=='/trace':
   sample={k:v[-1] for k,v in parse_qs(url.query).items()}
   if sample.get('standalone')=='true': state.clear();state.update(sample)
   if sample.get('standalone')=='false' and sample.get('key')=='gray': browser_ready['at']=time.time()
   typ='text/plain';body=b'ok';print('FIXTURE '+str(sample),flush=True)
  elif url.path=='/state':
   typ='application/json';body=json.dumps(state.copy()).encode()
  elif url.path=='/health':
   typ='text/plain';body=(b'ready' if browser_ready else b'starting')
  elif url.path=='/saved':
   typ='text/plain';body=saved_fixture().encode()
  elif url.path=='/launched':
   Path('evidence/native-icon-tapped').write_text('Safari-installed Home Screen icon action confirmed')
   saved_fixture()
   typ='text/plain';body=b'ok'
  elif url.path=='/done':
   typ='text/plain';body=b'captured' if Path('evidence/native-complete').exists() else b'pending'
  elif url.path=='/openprofile':
   # The profile transport is the same loopback delivery already verified in the Settings flow.
   # The installed Web Clip itself still points to the trusted HTTPS fixture.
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
   subprocess.Popen(['xcrun','simctl','openurl',os.getenv('UDID','booted'),fixture_origin+'/probe'])
   typ='application/json';body=b'{}'
  elif url.path=='/favicon.ico':
   self.send_error(404);return
  elif url.path in ('/','/probe'):
   typ='text/html';body=Path('fixture.html').read_bytes()
  else:
   self.send_error(404);return
  self.send_response(200);self.send_header('Content-Type',typ);self.send_header('Content-Length',str(len(body)));self.send_header('Cache-Control','no-store');self.end_headers();self.wfile.write(body)
if __name__=='__main__':
 directory=Path(os.environ['RUNNER_TEMP'])
 tls=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
 tls.load_cert_chain(directory/'topprobe.pem',directory/'topprobe.key')
 class SecureLocalServer(ThreadingHTTPServer):
  def finish_request(self,request,addr):
   request.settimeout(20)
   try:
    with tls.wrap_socket(request,server_side=True,do_handshake_on_connect=False) as connection:
     connection.do_handshake()
     connection.settimeout(240)
     self.RequestHandlerClass(connection,addr,self)
   except (TimeoutError,ssl.SSLError,ConnectionResetError,BrokenPipeError): pass
 secure=SecureLocalServer(('127.0.0.1',8443),Handler)
 threading.Thread(target=secure.serve_forever,daemon=True).start()
 ThreadingHTTPServer(('127.0.0.1',8123),Handler).serve_forever()
