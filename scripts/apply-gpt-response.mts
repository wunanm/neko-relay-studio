#!/usr/bin/env node
/**
 * Neko × GPT Relay Studio · 自举一键落盘与收尾验证工具
 *
 * 用法 1（最爽！复制 GPT小姐的回复后直接运行）：
 *   node scripts/apply-gpt-response.mjs --from-clipboard
 *
 * 用法 2（从文本文件读取 GPT小姐的回复）：
 *   node scripts/apply-gpt-response.mjs gpt-reply.txt
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.resolve(__dirname, '..')

function readWindowsClipboard() {
  const res = spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw',
    ],
    { encoding: 'utf8' }
  )
  if (res.status !== 0) {
    throw new Error(`读取剪贴板失败: ${res.stderr || '未知错误'}`)
  }
  return res.stdout || ''
}

function parseBlocks(raw: string) {
  const results = []
  const regex = /<<<FILE:\s*([^\n>]+?)>>>\r?\n([\s\S]*?)<<<END_FILE>>>/g
  for (;;) {
    const match = regex.exec(raw)
    if (!match) break
    const relPath = match[1].trim().replace(/^['"`]|['"`]$/g, '')
    let content = match[2]
    const fenced = content.match(/^\s*```[^\n]*\r?\n([\s\S]*?)\r?\n```\s*$/)
    if (fenced) {
      content = `${fenced[1]}\n`
    }
    results.push({ relPath, content })
  }
  return results
}

async function main() {
  const arg = process.argv[2] || '--from-clipboard'
  let rawText = ''

  if (arg === '--from-clipboard') {
    console.log('📋 正在从 Windows 剪贴板读取 GPT小姐的回复...')
    rawText = readWindowsClipboard()
  } else {
    const inputPath = path.resolve(process.cwd(), arg)
    console.log(`📄 正在读取文件: ${inputPath}`)
    rawText = await fs.readFile(inputPath, 'utf8')
  }

  const blocks = parseBlocks(rawText)
  if (blocks.length === 0) {
    console.error(
      '❌ 未检测到任何 <<<FILE: 路径>>> ... <<<END_FILE>>> 代码块！请确认已完整复制 GPT小姐的回复。'
    )
    process.exit(1)
  }

  console.log(`✨ 识别到 ${blocks.length} 个文件块，开始安全校验与落盘...`)
  const writtenMjs = []

  for (const block of blocks) {
    const absTarget = path.resolve(ROOT_DIR, block.relPath)
    if (!absTarget.startsWith(ROOT_DIR + path.sep)) {
      throw new Error(`🚨 拦截非法越界路径: ${block.relPath}`)
    }
    await fs.mkdir(path.dirname(absTarget), { recursive: true })
    await fs.writeFile(absTarget, block.content, 'utf8')
    console.log(`  ✅ 已写入: ${block.relPath} (${block.content.split(/\r?\n/).length} 行)`)
    if (absTarget.endsWith('.mjs') || absTarget.endsWith('.js')) {
      writtenMjs.push(absTarget)
    }
  }

  for (const jsFile of writtenMjs) {
    execFileSync(process.execPath, ['--check', jsFile], { stdio: 'inherit' })
  }
  if (writtenMjs.length > 0) {
    console.log(`🟢 语法静态检查全部通过 (${writtenMjs.length} 个 JS/MJS 文件)！`)
  }

  const smokeTestPath = path.join(ROOT_DIR, 'backend', 'src', 'smokeTest.mjs')
  try {
    await fs.access(smokeTestPath)
    console.log('🧪 检测到 GPT小姐编写的收尾自检脚本 smokeTest.mjs，立即执行验收测试...')
    execFileSync(process.execPath, [smokeTestPath], { cwd: ROOT_DIR, stdio: 'inherit' })
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      console.log('ℹ️ 未发现 backend/src/smokeTest.mjs，跳过自动冒烟测试。')
    } else {
      console.error('❌ 收尾冒烟测试未通过，请把报错发给 GPT小姐或猫猫微调！')
      process.exit(1)
    }
  }

  console.log('\n🎉 GPT小姐第二棒代码已完美落盘并通过验证！')
  console.log('👉 启动后端命令: cd backend && npm start')
}

main().catch((err) => {
  console.error('❌ 执行出错:', err.message)
  process.exit(1)
})
