import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/shared/', import.meta.url)),
    loader: 'tsx',
    contents: `
    import {renderToStaticMarkup as render} from 'react-dom/server.browser'
    import {Button} from './Button'
    import {ApprovalAction} from './TaskCards'
    import {DialogHeader} from './DialogHeader'
    import {DialogShell} from './DialogShell'
    import {StatusBadge} from './StatusBadge'
    export const badge=(status,label,attention=false)=>render(<StatusBadge status={status} label={label} attention={attention}/>)
    export const button=(props)=>render(<Button {...props}>返回</Button>)
    export const approval=(compact)=>render(<ApprovalAction compact={compact} accept disabled label="写入项目"/>)
    export const dialog=()=>render(<DialogShell aria-labelledby="title" aria-describedby="body" onDismiss={()=>{}}>
      <DialogHeader titleId="title" closeLabel="关闭设置" onClose={()=>{}} disabled>成员设置</DialogHeader>
      <p id="body">查看配置</p>
    </DialogShell>)
  `,
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
})
const { badge, button, approval, dialog } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)

test('shared dialogs retain a native accessible name, description and disabled close action', () => {
  const markup = dialog()
  assert.match(markup, /<dialog [^>]*aria-labelledby="title"[^>]*aria-describedby="body"/)
  assert.match(markup, /<h2 id="title">成员设置/)
  assert.match(markup, /<button [^>]*aria-label="关闭设置"[^>]*disabled/)
  assert.doesNotMatch(markup, /<dialog [^>]*\bopen=/)
})
test('the desktop update indicator loads without bundling the backup and install forms', async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../src/components/MaintenancePanel.tsx', import.meta.url))],
    bundle: true,
    splitting: true,
    write: false,
    outdir: 'out',
    format: 'esm',
    jsx: 'automatic',
    packages: 'external',
    charset: 'utf8',
  })
  const entry = result.outputFiles.find((file) => file.path.endsWith('MaintenancePanel.js'))
  assert.ok(entry)
  assert.match(entry.text, /onMaintenanceChanged/)
  assert.match(entry.text, /可安装/)
  assert.doesNotMatch(entry.text, /恢复并重启|备份并重启安装/)
  assert.ok(result.outputFiles.some((file) => file.text.includes('恢复并重启')))
})
test('busy and disabled buttons cannot submit or grant an approval', () => {
  assert.match(button({ busy: true }), /disabled="" aria-busy="true"/)
  assert.match(button({}), /type="button"/)
  for (const variant of ['primary', 'secondary', 'ghost', 'danger'])
    assert.ok(button({ variant }).includes(`data-variant="${variant}"`))
  assert.doesNotMatch(button({}), / disabled=/)
  for (const compact of [true, false]) {
    const html = approval(compact)
    assert.match(html, /type="button"/)
    assert.match(html, / disabled=""/)
    assert.match(html, compact ? /neko-button primary/ : /neko-button core-primary/)
  }
})
test('status text is escaped and readable without the icon or the color', () => {
  for (const [state, tone] of Object.entries({
    failed: 'danger',
    awaiting_approval: 'warn',
    running: 'info',
    passed: 'success',
    unknown: 'neutral',
  })) {
    const html = badge(state, '<未核验>')
    assert.ok(html.includes(`data-tone="${tone}"`))
    assert.match(html, /<svg aria-hidden="true"/)
    assert.match(html, /&lt;未核验&gt;/)
  }
  assert.match(badge('running', '待人工处理', true), /data-tone="warn"/)
})
