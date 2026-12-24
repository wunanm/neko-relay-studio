// No device proof, task data or mutation ever enters Cache Storage.
const worker=/** @type {ServiceWorkerGlobalScope & typeof self} */ (self);
const version='neko-shell-v3';
const shell=['/','/phone.css','/phone.js','/phone.svg','/phone.webmanifest'];
worker.addEventListener('install',event=>event.waitUntil(caches.open(version).then(cache=>cache.addAll(shell))));
worker.addEventListener('activate',event=>event.waitUntil((async()=>{
  for(const key of await caches.keys())if(key.startsWith('neko-shell-')&&key!==version)await caches.delete(key);
  await worker.clients.claim();
})()));
worker.addEventListener('fetch',event=>{
  const r=event.request,url=new URL(r.url);
  if(r.method!=='GET'||url.origin!==worker.location.origin||url.search||!shell.includes(url.pathname))return;
  event.respondWith(fetch(r).catch(async()=> (await caches.open(version)).match(url.pathname)));
});
