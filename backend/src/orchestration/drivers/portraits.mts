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
