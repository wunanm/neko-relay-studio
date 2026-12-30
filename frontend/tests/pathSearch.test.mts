import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pathSearch } from '../src/services/phonetic.ts'

test('file search preserves Chinese, common polyphones, Latin fragments and initials', () => {
  for (const [name, words] of [
    ['目录/配置文件.ts', ['配置文件', 'peizhiwenjian', 'pzwj']],
    ['重庆/音乐播放器.vue', ['chongqing', 'cQ/yybfq', 'yinyue']],
    ['银行/重试API.TS', ['yinhang', 'csapi.ts', 'chongshiapi.ts']],
    ['开发/𠮷.TXT', ['𠮷.txt', 'kf/']],
  ] as const) {
    for (const keyword of words) assert.ok(pathSearch(name).includes(keyword.toLowerCase()), keyword)
  }
})
