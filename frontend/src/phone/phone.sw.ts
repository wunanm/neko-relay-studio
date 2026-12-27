// No device proof, task data or mutation ever enters Cache Storage.
type Extendable = { waitUntil: (result: Promise<unknown>) => void }
type SW = {
  location: Location
  clients: { claim: () => Promise<void> }
  addEventListener: ((kind: 'install' | 'activate', fn: (event: Extendable) => void) => void) &
    ((
      kind: 'fetch',
      fn: (event: { request: Request; respondWith: (value: Promise<Response>) => void }) => void
    ) => void)
}
const worker = self as unknown as SW
const version = 'neko-shell-v7-contrast'
const shell = [
  '/',
  '/phone.css',
  '/phone.js',
  '/phoneChat.js',
  '/phoneStream.js',
  '/phoneTask.js',
  '/phone.svg',
  '/phone.webmanifest',
]
worker.addEventListener('install', (event) =>
  event.waitUntil(caches.open(version).then((cache) => cache.addAll(shell)))
)
worker.addEventListener('activate', (event) =>
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys())
        if (key.startsWith('neko-shell-') && key !== version) await caches.delete(key)
      await worker.clients.claim()
    })()
  )
)
worker.addEventListener('fetch', (event) => {
  const r = event.request,
    url = new URL(r.url)
  if (
    r.method !== 'GET' ||
    url.origin !== worker.location.origin ||
    url.search ||
    !shell.includes(url.pathname)
  )
    return
  event.respondWith(
    fetch(r).catch(async () => (await (await caches.open(version)).match(url.pathname)) ?? Response.error())
  )
})
