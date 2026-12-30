import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import type { TestReceipt } from '../contracts.mjs'

// Imported before the approved test. Count Node's test events, not text that
// looks like TAP on stdout. A same-name test need not load the changed file.
export function companionReporter(absolute: string) {
  const mark = randomUUID()
  const code = `
    import {registerHooks} from 'node:module'
    const subject=${JSON.stringify(pathToFileURL(absolute).href)}
    let loaded=false
    registerHooks({
      load(url, context, next) {
        const result=next(url, context)
        if (url === subject) loaded=true
        return result
      }
    })
    export default async function* report(events) {
      for await (const {type, data} of events) {
        if (type === 'test:summary') {
          yield '\\n${mark}'+JSON.stringify({loaded,success:data.success,counts:data.counts})+'\\n'
        }
      }
    }`
  const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
  return {
    args: [`--import=${url}`, `--test-reporter=${url}`],
    parse(stdout: string, exitCode: string | number, testHash: string): TestReceipt {
      const failed = { status: 'failed', testHash, exitCode }
      const invalid = { ...failed, detail: '未取得完整的配套测试回执' }
      const rows = stdout.split(/\r?\n/).filter((line) => line.startsWith(mark))
      if (rows.length !== 1) return invalid
      try {
        const { loaded, success, counts } = JSON.parse(rows[0].slice(mark.length))
        const { tests, passed, failed: failures, cancelled, skipped, todo } = counts
        if (
          ![tests, passed, failures, cancelled, skipped, todo].every(
            (v) => Number.isSafeInteger(v) && v >= 0
          ) ||
          tests !== passed + failures + cancelled + skipped + todo
        )
          return invalid
        const receipt = { ...failed, tests, passed, skipped, todo, failures }
        if (exitCode !== 0 || success !== true || failures || cancelled)
          return { ...receipt, detail: failures ? '配套测试失败' : '配套测试未正常完成' }
        if (!passed) return { ...receipt, detail: '没有执行有效测试' }
        if (loaded !== true)
          return { ...failed, status: 'skipped', detail: '配套测试未加载本次改动的模块，无法确认覆盖' }
        return { ...receipt, status: 'passed' }
      } catch {
        return invalid
      }
    },
  }
}
