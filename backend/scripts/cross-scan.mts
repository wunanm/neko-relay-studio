// Independent benchmark oracle. Kept outside the scheduler and member workspaces.
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { viewports } from '../src/orchestration/browserCases.mjs'

export async function scan({
  browser,
  s,
  dir,
}: {
  browser: ReturnType<typeof import('./verification-browser.mjs').verificationBrowser>['browser']
  s: {
    project: { source: Record<string, string>; references: string[]; files: string[] }
    documents: Record<string, string>
  }
  dir: string
}) {
  const require = createRequire(import.meta.url)
  const jpeg = require('jpeg-js'),
    decode = require('jsqr').default
  const inputs = { ...s.project.source, ...s.documents }
  const html = inputs['index.html']
  const required = [...s.project.references, ...s.project.files.filter((f) => f.endsWith('.js'))]
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc=["'](?:\.\/)?([^"']+)["']/gi)].map((m) => m[1])
  assert.deepEqual(scripts, required)
  assert.match(html, /<[^>]*\bid=["']status["'][^>]*>/i)
  assert.match(
    html.match(/<[^>]*\bid=["']status["'][^>]*>/i)?.[0] ?? '',
    /aria-live\s*=|role=["'](?:alert|status)["']/i
  )
  const proof = []
  for (const viewport of viewports) {
    const value = `独立验证-${randomUUID().slice(0, 8)}`
    const item = {
      id: 'scan',
      file: 'index.html',
      input: [
        ['fill', '#content', value],
        ['click', '#generate'],
      ],
      expected: [
        ['visible', '#preview svg'],
        ['count', '#preview svg', 1],
        ['text', '#status', '已生成'],
      ],
    }
    const r = await browser({ inputs, item, viewport, signal: AbortSignal.timeout(30000) })
    assert.deepEqual(r.issues, [])
    assert(required.every((f) => r.resources.includes(f)))
    await writeFile(path.join(dir, `scan-${viewport.width}.jpg`), r.jpeg)
    const { data, width, height } = jpeg.decode(r.jpeg, { useTArray: true })
    const result = decode(new Uint8ClampedArray(data), width, height)
    proof.push({ width, value, decoded: result?.data })
    await writeFile(path.join(dir, 'scan.json'), JSON.stringify(proof, null, 2))
    assert.equal(result?.data, value)
  }
}
