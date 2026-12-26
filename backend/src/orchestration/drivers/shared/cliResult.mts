import { createHash } from 'node:crypto'
export const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const number = (n: number) => Number.isSafeInteger(n) && n >= 0
export function tokens(input: number, output: number, cacheRead: number) {
  if (number(input) && number(output)) return { input, output, ...(number(cacheRead) && { cacheRead }) }
}
