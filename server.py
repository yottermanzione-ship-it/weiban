from http.server import ThreadingHTTPServer,BaseHTTPRequestHandler
from pathlib import Path
import json
import subprocess
import os
from urllib.parse import urlsplit,parse_qs
state={}
command={'key':'gray'}
class Handler(BaseHTTPRequestHandler):
 def do_GET(self):
  url=urlsplit(self.path)
  if url.path=='/manifest.webmanifest':
   typ='application/manifest+json'; body=json.dumps({'id':'/probe','name':'TopProbe','short_name':'TopProbe','start_url':'/probe','scope':'/','display':'standalone','theme_color':'#07c160','background_color':'#07c160'}).encode()
  elif url.path=='/trace':
   sample={k:v[-1] for k,v in parse_qs(url.query).items()}
   if sample.get('standalone')=='true': state.clear();state.update(sample)
   typ='text/plain';body=b'ok';print('FIXTURE '+str(sample),flush=True)
  elif url.path=='/state':
   typ='application/json';body=json.dumps(state.copy()).encode()
  elif url.path=='/command':
   value=parse_qs(url.query).get('set',[])
   if value: command['key']=value[0]
   typ='application/json';body=json.dumps(command.copy()).encode()
  elif url.path=='/reopen':
   subprocess.Popen(['xcrun','simctl','openurl',os.getenv('UDID','booted'),'http://localhost:8123/probe'])
   typ='application/json';body=b'{}'
  elif url.path=='/favicon.ico':
   self.send_error(404);return
  else:
   typ='text/html';body=Path('fixture.html').read_bytes()
  self.send_response(200);self.send_header('Content-Type',typ);self.send_header('Cache-Control','no-store');self.end_headers();self.wfile.write(body)
ThreadingHTTPServer(('127.0.0.1',8123),Handler).serve_forever()
