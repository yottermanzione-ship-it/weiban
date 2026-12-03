// This script runs only against the locally served synthetic data on the simulator.
const variant = location.pathname.split('/')[1];
let current='';
async function drive(){
    if (!window.edgeProbe || !(navigator.standalone || matchMedia('(display-mode: standalone)').matches)) return;
    const {key} = await (await fetch('/command')).json();
    if (!key.startsWith(variant+'-')) {
        if (key==='after-load' && variant==='before') location.replace('/after/');
        return;
    }
    if (current===key) return;
    current=key;
    const [,action]=key.split('-');
    const actions={open:'open',collapse:'collapse',top:'top',back:'back',selectPhoto:'photo',photoOpen:'open',photoCollapse:'collapse',photoTop:'top',photoBack:'back'};
    if(actions[action]) window.edgeProbe.act(actions[action]);
    await new Promise(resolve=>setTimeout(resolve,500));
    const state=window.edgeProbe.state();
    const elm=document.createElement('i');
    elm.style.cssText='position:absolute;height:env(safe-area-inset-top,0px);visibility:hidden;';
    document.body.append(elm);state.safe=elm.offsetHeight;elm.remove();
    await fetch('/trace?'+new URLSearchParams({...state,key,standalone:!!navigator.standalone}));
}
setInterval(()=>drive().catch(console.error),180);
