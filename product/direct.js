(async function verifyNativeFrame() {
  if(!navigator.standalone || !matchMedia('(display-mode: standalone)').matches)return;
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  async function get(path) {
    for(;;) {
      try {
        const r=await fetch(path,{cache:'no-store'});
        if(r.ok)return (await r.json()).key;
      }catch{}
      await delay(800);
    }
  }
  const variant = location.pathname.split('/')[1];
  let next = await get('/next');
  const frame = async (key,extra) => {
    const mark=document.createElement('i');
    mark.style.cssText='position:absolute;height:env(safe-area-inset-top,0px);visibility:hidden';
    document.body.append(mark);const safe=mark.offsetHeight;mark.remove();
    const report={...extra,key,standalone:!!navigator.standalone,display:matchMedia('(display-mode: standalone)').matches,safe,
                  viewport:[innerWidth,innerHeight],screen:[screen.width,screen.height]};
    return get('/frame?'+new URLSearchParams(report));
  };
  if(variant==='probe'){
    if(next==='entry'){
      await delay(550);
      next=await frame('entry',{root:getComputedStyle(document.documentElement).backgroundColor});
    }
    if(next!=='complete')location.replace('/'+next.split('-')[0]+'/');
    return;
  }
  while (next!=='complete') {
    const [version,kind] = next.split('-');
    if(version!==variant){location.replace('/'+version+'/');return}
    while(!window.edgeProbe)await delay(40);
    const action={open:'open',collapse:'collapse',top:'top',back:'back',photoLoad:'photo',photoOpen:'open',
                  photoCollapse:'collapse',photoTop:'top',photoBack:'back'}[kind];
    if(action)window.edgeProbe.act(action);
    const expected={load:'discover',open:'cover',collapse:'solid',top:'cover',back:'discover',photoLoad:'discover',
                    photoOpen:'cover',photoCollapse:'solid',photoTop:'cover',photoBack:'discover'}[kind];
    // RouteMotion and collapse sizing happen in the real component. Wait for their observable state.
    for(let i=0;i<150&&window.edgeProbe.state().header!==expected;i++)await delay(100);
    await delay(550);
    const data=window.edgeProbe.state();
    if(data.header!==expected){await fetch('/stage-error?'+new URLSearchParams({next,actual:data.header,expected}));return}
    next=await frame(next,data);
  }
})();
