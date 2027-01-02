import { uiPreferences } from './uiPreferences'

export const finishes = { solid: '实色', light: '轻透', balanced: '磨砂', vivid: '通透' }
export const palettes = { jade: '青瓷', sky: '冰蓝', amber: '琥珀' }
export type Appearance = {
  glass: keyof typeof finishes
  accent: keyof typeof palettes
  size: number
  contrast: boolean
  reduce: boolean
}
export const defaults: Appearance = {
  glass: 'balanced',
  accent: 'jade',
  size: 14,
  contrast: false,
  reduce: false,
}

const key = 'neko:appearance'
export function readAppearance(raw = uiPreferences.getItem(key)): Appearance {
  if (!raw) return defaults
  try {
    const a = JSON.parse(raw)
    if (typeof a !== 'object' || a === null) return defaults
    return {
      glass: typeof a.glass === 'string' && Object.hasOwn(finishes, a.glass) ? a.glass : defaults.glass,
      accent: typeof a.accent === 'string' && Object.hasOwn(palettes, a.accent) ? a.accent : defaults.accent,
      size: Number.isInteger(a.size) && a.size >= 14 && a.size <= 18 ? a.size : defaults.size,
      contrast: a.contrast === true,
      reduce: a.reduce === true,
    }
  } catch {
    return defaults
  }
}
export function applyAppearance(a: Appearance) {
  const root = document.documentElement
  root.dataset.glass = a.glass
  root.dataset.accent = a.accent
  root.dataset.contrast = a.contrast ? 'more' : 'normal'
  root.dataset.motion = a.reduce ? 'reduce' : 'system'
  root.style.setProperty('--chat-size', `${a.size}px`)
}
export function saveAppearance(a: Appearance) {
  applyAppearance(a)
  uiPreferences.setItem(key, JSON.stringify(a))
}
