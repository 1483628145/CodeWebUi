import { codexInterfaceMark } from './codex-brand.js';
import { createDomI18n, createI18n } from './i18n.js';

const $=selector=>document.querySelector(selector);
const i18n=globalThis.__codexWebuiI18n||createI18n();
globalThis.__codexWebuiI18n=i18n;
globalThis.__codexWebuiDomI18n=globalThis.__codexWebuiDomI18n||createDomI18n(i18n);
const t=message=>i18n.t(message);

async function loadApp(){
  for(const href of ['/vendor/katex/katex.min.css','/vendor/xterm/xterm.css']){
    if(document.querySelector(`link[href="${href}"]`))continue;
    const link=document.createElement('link');link.rel='stylesheet';link.href=href;document.head.append(link);
  }
  await import('/app.bundle.js');
}

async function start(){
  let status;
  try{
    const response=await fetch('/api/auth/status',{cache:'no-store'});
    if(!response.ok)throw new Error(`Authentication status failed (${response.status})`);
    status=await response.json();
  }catch(reason){console.error('[codex-webui] authentication status failed',reason);return}
  if(status.authenticated){await loadApp();return}
  const gate=$('#passwordGate'),app=$('#app'),usernameInput=$('#usernameInput'),input=$('#passwordInput'),form=$('#passwordLoginForm'),button=$('#passwordLoginButton'),error=$('#passwordError');
  $('#passwordCodexMark').innerHTML=codexInterfaceMark('password-codex-mark');
  gate.setAttribute('aria-label',t('Codex WebUI login'));
  gate.hidden=false;app.setAttribute('aria-hidden','true');app.inert=true;requestAnimationFrame(()=>usernameInput.focus());
  form.onsubmit=async event=>{
    event.preventDefault();error.hidden=true;
    button.disabled=true;button.textContent=t('Logging in…');
    try{
      const response=await fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:usernameInput.value,password:input.value})});
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(response.status===401?t('Incorrect username or password'):data.error||t('Unable to log in'));
      gate.hidden=true;app.removeAttribute('aria-hidden');app.inert=false;usernameInput.value='';input.value='';
      await loadApp();
    }catch(reason){error.textContent=reason instanceof Error?reason.message:String(reason);error.hidden=false;input.select()}
    finally{button.disabled=false;button.textContent=t('Log in')}
  };
}

start().catch(error=>console.error('[codex-webui] authentication bootstrap failed',error));
