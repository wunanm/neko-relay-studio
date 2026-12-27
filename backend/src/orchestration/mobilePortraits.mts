import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { errorInfo } from '../errorInfo.mts'

// Match SpeakerAvatar's visual identity without sending its driver/model string.
// Kimi's moon is drawn inline. Fish and helium use cell 8 of the desktop atlas.
const files = new Map([
  ['/portraits/gpt.webp', 'gpt-idle.webp'],
  ['/portraits/claude.webp', 'claude-idle.webp'],
  ['/portraits/carbon.webp', 'carbon-idle.webp'],
  ['/portraits/neon.webp', 'neon-idle.webp'],
  ['/portraits/hydrogen.webp', 'hydrogen-idle.webp'],
  ['/portraits/helium.webp', 'helium-atlas.webp'],
  ['/portraits/fish.webp', 'fish-atlas.webp'],
  ['/portraits/star.webp', 'star-gem.webp'],
])

const familyNames = new Map([
  ['碳猫猫', 'carbon'],
  ['氖猫猫', 'neon'],
  ['氢猫猫', 'hydrogen'],
  ['氦猫猫', 'helium'],
])

export function mobileAvatar(speaker: string) {
  const raw = String(speaker ?? '')
    .trim()
    .toLowerCase()
  if (['gem', 'star', 'system', '工坊', 'acp'].includes(raw)) return 'star'
  if (raw === 'dsh' || raw === 'fish' || /deepseek|肥鱼|百炼/.test(raw)) return 'fish'
  if (raw === 'kimi' || raw.includes('moonshot')) return 'kimi'
  if (/claude|小克/.test(raw)) return 'claude'
  if (['neko', 'neko-acp', '猫猫'].includes(raw)) return 'carbon'
  const family = raw.replace(/^neko:/, '').replace(/-(?:low|medium|high|xhigh)$/, '')
  const name = familyNames.get(family.split(' · ')[0])
  if (name) return name
  if (/^(?:gemini-)?helium$/.test(family)) return 'helium'
  const match = /^(?:gemini-4-)?(carbon|neon|hydrogen)$/.exec(family)
  if (match) return match[1]
  return /^(?:neko:|gemini-)|猫/.test(raw) ? 'star' : 'gpt'
}

async function load(root: string, name: string) {
  // A source checkout can run without a frontend build. Only a missing
  // resource may fall back, never a malformed or redirected installed file.
  for (const source of ['dist', 'public']) {
    const file = path.join(root, source, 'sprites', name)
    try {
      const info = await lstat(file)
      if (!info.isFile() || info.size > 2 * 1024 * 1024 || (await realpath(file)) !== file) return
      const bytes = await readFile(file)
      if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') return
      return bytes
    } catch (error) {
      if (errorInfo(error).code !== 'ENOENT') throw error
    }
  }
}

export function portraitReader(root = path.resolve(import.meta.dirname, '../../../frontend')) {
  // Only the eight fixed assets can occupy this cache. Share concurrent reads
  // between bubbles and clients. No URLs, requests, cookies or proofs are stored.
  const cache = new Map()
  return async (url: string) => {
    const name = files.get(url)
    if (!name) return
    if (cache.has(name)) return cache.get(name)
    const pending = load(root, name)
    cache.set(name, pending)
    try {
      const bytes = await pending
      if (!bytes) cache.delete(name)
      else cache.set(name, bytes)
      return bytes
    } catch (error) {
      cache.delete(name)
      throw error
    }
  }
}
