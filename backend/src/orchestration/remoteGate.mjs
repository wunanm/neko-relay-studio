import {sameSecret} from '../runtimeSafety.mjs';
import {tcpPort} from '../tcpPort.mjs';
import {createServer} from 'node:https';
import {randomBytes,randomInt} from 'node:crypto';
import {networkInterfaces} from 'node:os';
import {readFile} from 'node:fs/promises';
const cache=new Map();

const minute=60000;
const secret=()=>randomBytes(32).toString('base64url');
const pin=()=>String(randomInt(100000,1000000));
const assets=new Map([['/',['phone.html','text/html']],['/phone.css',['phone.css','text/css']],
  ['/phone.webmanifest',['phone.webmanifest','application/manifest+json']],
  ['/phone.svg',['phone.svg','image/svg+xml']],['/phone.sw.js',['phone.sw.js','text/javascript']],
  ['/phone.js',['phone.js','text/javascript']]]);
const headers={
  'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
  'Content-Security-Policy':"default-src 'none'; manifest-src 'self'; worker-src 'self'; img-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Cross-Origin-Resource-Policy':'same-origin'
};
export function deny(status,message){throw Object.assign(Error(message),{remoteStatus:status})}

function localAddresses(){
  return Object.entries(networkInterfaces()).flatMap(([name,list])=>list.flatMap(({family,address,internal})=>{
    const [a,b]=address.split('.').map(Number);
    return family==='IPv4'&&!internal&&(a===10||a===192&&b===168||a===172&&b>=16&&b<=31||a===100&&b>=64&&b<=127)
      ? [{name,address}] : [];
  }));
}

async function readJson(req){
  if(req.headers['content-type']!=='application/json')deny(415,'仅支持 JSON');
  const parts=[];
  let size=0;
  for await(const buf of req){
    if((size+=buf.length)>16384)deny(413,'请求太长');
    parts.push(buf);
  }
  try{
    const data=JSON.parse(Buffer.concat(parts).toString('utf8'));
    if(data&&typeof data==='object'&&!Array.isArray(data))return data;
  }catch{}
  deny(400,'无效请求');
}

// This listener never forwards a URL, request body or credentials to the desktop HTTP server.
export function remoteGate({tls,addresses=localAddresses,now=Date.now,describe,perform,members}){
  let active,starting=false,closed=false,cooldown=0;
  const attempts=new Map();
  function stop(){
    const link=active;
    active=null;
    if(!link)return;
    clearInterval(link.timer);
    link.devices.clear();
    link.server.close();
    link.server.closeAllConnections();
    for(const socket of link.sockets)socket.destroy();
  }
  function expire(){
    if(!active)return;
    if(now()>=active.until)return stop();
    for(const d of active.devices.values())if(now()>=d.until)active.devices.delete(d.id);
    if(now()>=active.pinUntil)active.code=null;
  }
  function issue(){
    if(now()<cooldown)deny(429,'请等待冷却结束');
    if(active.devices.size>=4)deny(409,'最多同时连接四台设备');
    active.code=pin();
    active.pinUntil=Math.min(active.until,now()+3*minute);
  }
  function join(link,req,res,input){
    const ip=req.socket.remoteAddress;
    for(const [key,value] of attempts)if(value.until<=now())attempts.delete(key);
    if(!attempts.has(ip)&&attempts.size>=256)deny(429,'配对请求过多');
    const bucket=attempts.get(ip)??{count:0,until:now()+minute};
    if(bucket.count>=5)deny(429,'此设备已暂停配对 60 秒');
    if(!link.code)deny(410,'配对码已用过或过期，请在电脑上重新生成');
    if(!sameSecret(input.code,link.code)){
      attempts.set(ip,bucket);
      if(++bucket.count>=5){
        // Rate-limit this source only. Other devices may still use the displayed PIN.
        bucket.until=now()+minute;
        cooldown=bucket.until;
        deny(429,'请在此设备上等待 60 秒');
      }
      deny(403,'配对码不正确');
    }
    attempts.delete(ip);
    cooldown=0;
    link.code=null;
    const id=randomBytes(8).toString('hex'), proof=secret();
    const device={id,proof,cookie:secret(),check:pin(),ip:req.socket.remoteAddress,
      until:Math.min(link.until,now()+2*minute),ids:[link.task],requests:new Map()};
    link.devices.set(id,device);
    res.setHeader('Set-Cookie',link.cookie+'='+id+'.'+device.cookie+'; Path=/; Max-Age='+Math.ceil((link.until-now())/1000)+'; Secure; HttpOnly; SameSite=Strict');
    return {check:device.check,proof};
  }
  async function serve(link,req,res){
    function send(status,body,type='application/json'){
      res.writeHead(status,{...headers,'Content-Type':type+'; charset=utf-8'});
      res.end(type==='application/json'?JSON.stringify(body):body);
    }
    try{
      expire();
      if(link!==active||req.headers.host!==link.host)deny(403,'地址无效');
      if(req.method==='GET'&&assets.has(req.url)){
        const [name,type]=assets.get(req.url);
        if(!cache.has(name))cache.set(name,await readFile(new URL('./'+name,import.meta.url)));
        return send(200,cache.get(name),type);
      }
      if(req.method!=='POST'||!['/pair','/sync','/approve','/request','/amend','/leave'].includes(req.url))deny(404,'没有此操作');
      if(req.headers.origin!==link.url)deny(403,'请从配对页面访问');
      const input=await readJson(req);
      expire();
      if(link!==active)deny(401,'共享已结束');
      if(req.url==='/pair')return send(200,join(link,req,res,input));
      // Cookies are host-wide. Require a tab-bound proof as well, even on a shared IP.
      const token=(req.headers.cookie||'').split(/;\s*/).find(v=>v.startsWith(link.cookie+'='))?.split('=')[1];
      const [id,key]=(token||'').split('.');
      const d=link.devices.get(id);
      function check(){
        expire();
        if(!d||link!==active||!link.devices.has(id)||d.ip!==req.socket.remoteAddress||!sameSecret(key,d.cookie)||!sameSecret(req.headers['x-neko-device'],d.proof))
          deny(401,'访问已撤销或到期，请重新配对');
      }
      check();
      if(req.url==='/leave'){
        link.devices.delete(id);
        return send(200,{left:true});
      }
      if(!d.rights){
        if(req.url!=='/sync')deny(403,'请先在桌面确认配对');
        return send(200,{check:d.check});
      }
      if(d.busy)deny(409,'正在处理上一项操作');
      d.busy=true;
      try{
        const result=await perform(d,req.url,input,check);
        check();
        send(200,result);
      }finally{d.busy=false}
    }catch(err){
      send(err.remoteStatus||500,{error:err.remoteStatus?err.message:'暂时无法完成，请在电脑上查看任务'});
    }
  }
  async function start({address,task,hours}){
    if(closed||active||starting)throw Error('已有共享会话');
    if(!addresses().some(a=>a.address===address)||![1,4,8].includes(hours))throw Error('请选择局域网网卡和有效期');
    if(now()<cooldown)throw Error('请等待冷却结束');
    const {title}=await describe(task);
    if(closed||active||starting)throw Error('无法启动共享');
    starting=true;
    try{
      const {key,cert,fingerprint}=await tls(address);
      if(closed)return;
      const link={task,title,fingerprint,until:now()+hours*60*minute,devices:new Map(),
        cookie:'__Host-neko-'+randomBytes(6).toString('hex'),sockets:new Set()};
      const server=link.server=createServer({key,cert,minVersion:'TLSv1.2',requestTimeout:15000,headersTimeout:10000},
        (req,res)=>void serve(link,req,res));
      server.maxConnections=32;
      server.setTimeout(20000,socket=>socket.destroy());
      server.on('connection',s=>{link.sockets.add(s);s.on('close',()=>link.sockets.delete(s))});
      await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,address,()=>ok(undefined))});
      if(closed){server.close();return}
      link.host=address+':'+tcpPort(server);
      link.url='https://'+link.host;
      active=link;
      issue();
      link.timer=setInterval(expire,1000);
      link.timer.unref();
    }finally{starting=false}
  }
  async function desktop(input){
    expire();
    const {action,id}=input;
    if(action==='start')await start(input);
    else if(action==='stop')stop();
    else if(action!=='status'){
      if(!active)throw Error('共享已结束');
      if(action==='renew')issue();
      else if(action==='revoke')active.devices.delete(id);
      else if(action==='allow'){
        const link=active,d=link.devices.get(id);
        if(!d||active!==link||!link.devices.has(id)||d.rights||!sameSecret(input.check,d.check))throw Error('配对请求已失效');
        if(input.member&&!members().some(a=>a.id===input.member))throw Error('请选择可用的文字成员');
        d.rights={approve:input.approve===true,write:input.approve===true&&input.write===true,amend:input.amend===true,member:input.member||null};
        d.until=link.until;
        delete d.check;
      }else throw Error('未知配对操作');
    }
    const link=active;
    if(!link)return {addresses:addresses(),cooldown};
    const {task,title,until,url,code,pinUntil,fingerprint}=link;
    return {task,title,until,url,code,pinUntil,fingerprint,cooldown,members:members(),
      devices:[...link.devices.values()].map(({id,check,ip,until,rights})=>({id,check,ip,until,rights}))};
  }
  return {desktop,close(){closed=true;stop()},changed(id){
    if(active)for(const device of active.devices.values())if(device.ids.includes(id))device.last=null;
  }};
}
