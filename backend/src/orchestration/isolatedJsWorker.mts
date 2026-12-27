import { required } from '../required.mts'
// The host sends only compiled source, export names and JSON arguments.
// Expected values never enter the guest. No host APIs or module loader are exposed.
import { parentPort, workerData } from 'node:worker_threads'
import { createRequire } from 'node:module'

const requireBackend = createRequire(import.meta.url)
const { newQuickJSWASMModuleFromVariant } = requireBackend('quickjs-emscripten-core')
const variant = requireBackend('@jitl/quickjs-wasmfile-release-sync').default
const engine = await newQuickJSWASMModuleFromVariant(variant)
function invoke({ file, input }: { file: string; input: unknown }) {
  const vm = engine.newContext()
  const runtime = vm.runtime
  const until = Date.now() + 1000
  runtime.setMemoryLimit(24 * 1024 * 1024)
  runtime.setMaxStackSize(384 * 1024)
  runtime.setInterruptHandler(() => Date.now() > until)
  const keep = new Set<{ dispose(): void }>()
  function hold<T extends { dispose(): void }>(handle: T) {
    keep.add(handle)
    return handle
  }
  try {
    // This program is evaluated inside the WASM guest, never by Node.
    const source =
      '(async()=>{const encode=JSON.stringify; const [key,...args]=JSON.parse(' +
      JSON.stringify(JSON.stringify(input)) +
      ');' +
      'const api=(()=>{\n' +
      workerData.modules[file] +
      '\n;return __neko_exports})();' +
      'const fn=api[key];if(typeof fn!=="function")return encode({missing:true});' +
      'let value;try{value=await fn(...args)}catch(e){return encode({thrown:e?.name})}' +
      'return encode({value},(k,v)=>{if(typeof v==="number"&&!Number.isFinite(v)||typeof v==="undefined"||' +
      'typeof v==="symbol"||typeof v==="function")throw Error();return v})})()'
    const result = vm.evalCode(source, 'case.js')
    if (result.error) {
      hold(result.error)
      return { error: true }
    }
    const promise = hold(result.value)
    for (let turn = 0; turn < 128 && Date.now() <= until; turn++) {
      const state = vm.getPromiseState(promise)
      if (state.type === 'fulfilled') {
        const handle = hold(state.value)
        if (vm.typeof(handle) !== 'string') return { error: true }
        const text = vm.getString(handle)
        if (text.length > 65536) return { error: true }
        return JSON.parse(text)
      }
      if (state.type === 'rejected') {
        hold(state.error)
        return { error: true }
      }
      const jobs = runtime.executePendingJobs(16)
      if (jobs.error) {
        hold(jobs.error)
        return { error: true }
      }
      if (!jobs.value) break
    }
    return { error: true }
  } catch {
    return { error: true }
  } finally {
    for (const handle of keep) handle.dispose()
    vm.dispose()
  }
}
required(parentPort, 'parentPort').postMessage(workerData.inputs.map(invoke))
