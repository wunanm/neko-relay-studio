import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/shared/overscroll.ts', import.meta.url))],
  write: false,
  bundle: true,
  format: 'esm',
})
const { installOverscroll } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)

const style = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle')
Object.defineProperty(globalThis, 'getComputedStyle', { value: (el: unknown) => el, configurable: true })
after(() => {
  if (style) Object.defineProperty(globalThis, 'getComputedStyle', style)
  else Reflect.deleteProperty(globalThis, 'getComputedStyle')
})

function fixture() {
  const effects: { top: string[]; currentTime: number; state: string }[] = []
  class Row {
    isConnected = true
    position = 'static'
    scrollTop = 0
    clientHeight = 120
    scrollHeight = 420
    overflowY = 'visible'
    blocked = false
    parentElement?: Row
    firstElementChild?: Row
    lastElementChild?: Row
    closest(selector: string) {
      return selector.includes('.n-log') ? this.parentElement : this.blocked ? this : null
    }
    getBoundingClientRect() {
      return { top: 0, bottom: 120, height: 120 }
    }
    animate({ top }: { top: string[] }) {
      const effect = {
        top,
        currentTime: 0,
        state: 'playing',
        pause() {
          this.state = 'held'
        },
        reverse() {
          this.state = 'returning'
        },
        cancel() {
          this.state = 'cleared'
        },
      }
      effects.push(effect)
      return effect
    }
  }
  const list = new Row(),
    target = new Row()
  list.firstElementChild = list.lastElementChild = target
  target.parentElement = list
  const listeners = new Map<string, (event: object) => void>()
  const media = { matches: false },
    selection = { isCollapsed: true },
    dataset = { motion: 'system' }
  const dispose = installOverscroll({
    defaultView: { Element: Row, matchMedia: () => media },
    documentElement: { dataset },
    getSelection: () => selection,
    addEventListener(key: string, fn: (event: object) => void, options: AddEventListenerOptions) {
      assert.equal(options.passive, true)
      assert.ok(key.startsWith('touch'))
      listeners.set(key, fn)
      options.signal?.addEventListener('abort', () => listeners.delete(key))
    },
  })
  const fire = (name: string, y = 0, x = 0, count = 1) =>
    listeners.get(`touch${name}`)?.({
      target,
      touches: Array.from({ length: count }, (_, identifier) => ({ identifier, clientX: x, clientY: y })),
    })
  return { fire, dispose, effects, target, list, media, selection, dataset }
}

test('pulls only beyond a scroll edge, with damping, release and cancellation', () => {
  for (const sign of [1, -1]) {
    const { list, fire, effects, dispose } = fixture()
    const before = sign === 1 ? 0 : 300
    list.scrollTop = before
    fire('start')
    fire('move', 8 * sign)
    assert.equal(effects.length, 0)
    fire('move', 80 * sign)
    const effect = effects[0]
    assert.equal(effect.state, 'held')
    assert.equal(Math.sign(parseFloat(effect.top[1])), sign)
    const first = effect.currentTime
    fire('move', 160 * sign)
    assert.ok(effect.currentTime > first && effect.currentTime < first * 2)
    fire(sign === 1 ? 'end' : 'cancel')
    assert.equal(effect.state, 'returning')
    assert.equal(list.scrollTop, before)
    dispose()
    assert.equal(effect.state, 'cleared')
    fire('start')
    fire('move', 100 * sign)
    assert.equal(effects.length, 1)
  }
})

test('leaves native scrolling, horizontal gestures, selections, nested lists and reduced motion alone', () => {
  for (const scenario of [
    'middle',
    'short',
    'blocked',
    'system',
    'app',
    'selection',
    'nested',
    'side',
    'multi',
    'inward',
  ]) {
    const { list, target, media, dataset, selection, fire, effects, dispose } = fixture()
    if (scenario === 'middle') list.scrollTop = 40
    if (scenario === 'short') list.scrollHeight = 90
    if (scenario === 'blocked') target.blocked = true
    if (scenario === 'system') media.matches = true
    if (scenario === 'app') dataset.motion = 'reduce'
    if (scenario === 'selection') selection.isCollapsed = false
    if (scenario === 'nested') target.overflowY = 'auto'
    fire('start')
    fire('move', scenario === 'inward' ? -60 : 60, scenario === 'side' ? 90 : 0, scenario === 'multi' ? 2 : 1)
    fire('move', 110)
    assert.equal(effects.length, 0, scenario)
    dispose()
  }
})
