// Single-character readings derived from pinyin-pro 3.29.5 (MIT).
// Keep the index separate from the main bundle and retain literal paths.
import data from './phoneticData.json' with { type: 'json' }

const phrases = new Map([
  ['重庆', 'chong qing'],
  ['银行', 'yin hang'],
  ['行业', 'hang ye'],
  ['行程', 'xing cheng'],
  ['行为', 'xing wei'],
  ['音乐', 'yin yue'],
  ['乐器', 'yue qi'],
  ['重复', 'chong fu'],
  ['重新', 'chong xin'],
  ['重试', 'chong shi'],
  ['重启', 'chong qi'],
  ['重量', 'zhong liang'],
  ['长安', 'chang an'],
  ['版本', 'ban ben'],
  ['角色', 'jue se'],
  ['处理', 'chu li'],
  ['文件', 'wen jian'],
])
export function pathSearch(path: string) {
  const syllables: string[] = []
  for (let i = 0; i < path.length; i++) {
    const phrase = phrases.get(path.slice(i, i + 2))
    if (phrase) {
      syllables.push(...phrase.split(' '))
      i++
      continue
    }
    const key = data.characters.charCodeAt(path.charCodeAt(i) - 0x4e00) - 256
    syllables.push(data.syllables[key] || path[i])
  }
  return [path, syllables.join(''), syllables.map((s) => s[0]).join('')].join(' ').toLowerCase()
}
