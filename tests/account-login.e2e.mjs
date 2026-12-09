import { spawn } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';

const port=await new Promise((resolve,reject)=>{
  const probe=createNetServer();
  probe.once('error',reject);
  probe.listen(0,'127.0.0.1',()=>{
    const address=probe.address();
    if(!address||typeof address==='string')return reject(new Error('Could not allocate test port'));
    probe.close(error=>error?reject(error):resolve(address.port));
  });
});
const root=new URL('..',import.meta.url).pathname;
const child=spawn('bun',['run','server.ts'],{
  cwd:root,
  env:{...process.env,HOST:'127.0.0.1',PORT:String(port),CODEX_WEBUI_USERNAME:'lxb',CODEX_WEBUI_LOGIN_PASSWORD:'adminLxb11.'},
  stdio:['ignore','pipe','pipe'],
});
let stderr='';
child.stdout.resume();
child.stderr.on('data',chunk=>{stderr+=chunk});
const base=`http://127.0.0.1:${port}`;
const login=(username,password)=>fetch(`${base}/api/auth/login`,{
  method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username,password}),
});
try{
  let ready=false;
  for(let i=0;i<100;i++){
    if(child.exitCode!==null)throw new Error(`Server exited: ${stderr}`);
    try{if((await fetch(`${base}/api/auth/status`)).ok){ready=true;break}}catch{}
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  if(!ready)throw new Error(`Server did not start: ${stderr}`);
  const status=await fetch(`${base}/api/auth/status`).then(response=>response.json());
  const denied=await fetch(`${base}/api/health`);
  const wrongUser=await login('wrong','adminLxb11.');
  const wrongPassword=await login('lxb','wrong');
  const missingUsername=await fetch(`${base}/api/auth/login`,{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:'adminLxb11.'}),
  });
  const success=await login('lxb','adminLxb11.');
  const cookie=success.headers.get('set-cookie');
  const authenticated=await fetch(`${base}/api/health`,{headers:{cookie:cookie?.split(';')[0]||''}});
  const bearerOnly=await fetch(`${base}/api/health`,{headers:{authorization:'Bearer adminLxb11.'}});
  if(status.authenticated||status.setupRequired||!status.passwordRequired||denied.status!==401||wrongUser.status!==401||wrongPassword.status!==401||missingUsername.status!==401||success.status!==200||!cookie?.includes('HttpOnly')||!cookie?.includes('SameSite=Strict')||authenticated.status!==200||bearerOnly.status!==401){
    throw new Error(JSON.stringify({status,denied:denied.status,wrongUser:wrongUser.status,wrongPassword:wrongPassword.status,missingUsername:missingUsername.status,success:success.status,cookie:!!cookie,authenticated:authenticated.status,bearerOnly:bearerOnly.status}));
  }
  console.log('Account login HTTP checks passed');
}finally{
  child.kill('SIGTERM');
  await new Promise(resolve=>{if(child.exitCode!==null)return resolve();child.once('exit',resolve)});
}
