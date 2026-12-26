import { stat } from 'node:fs/promises'
import path from 'node:path'
import { registration } from './catalog.mjs'

// Never execute a discovered binary or return an absolute path, identity or credential.
export async function detectRegistration(id: string, env: NodeJS.ProcessEnv) {
  const entry = registration(id)
  if (!entry?.guide || entry.id !== id)
    throw Object.assign(Error('请选择工友清单中的接入。'), { status: 400 })
  if (entry.requires) {
    const missing = entry.requires.filter((key) => (key.endsWith('_ENABLED') ? env[key] !== '1' : !env[key]))
    return {
      result: missing.length ? `还需配置 ${missing.join('、')}` : '检测到接入配置，请在接入中心测试连接。',
    }
  }
  if (!entry.program) return { result: entry.guide }
  const prefix = `NEKO_${entry.program.toUpperCase()}_`
  const filenames =
    process.platform === 'win32' ? [`${entry.program}.exe`, `${entry.program}.cmd`] : [entry.program]
  const directories = (env.PATH ?? env.Path ?? '')
    .split(path.delimiter)
    .filter((folder) => folder && path.isAbsolute(folder) && !/^[/\\]{2}/.test(folder))
  const paths = [
    env[`${prefix}EXECUTABLE`],
    ...directories.slice(0, 128).flatMap((folder) => filenames.map((file) => path.join(folder, file))),
  ]
  for (const file of paths) {
    if (!file || !path.isAbsolute(file) || /^[/\\]{2}/.test(file)) continue
    const found = await stat(file).catch(() => undefined)
    if (found?.isFile())
      return {
        result: /\.cmd$/i.test(file)
          ? '检测到命令脚本，桌面接入需要本机 .exe。'
          : '检测到客户端。请核对登录状态、可执行文件和型号。',
      }
  }
  return { result: '在接入配置与系统路径中未找到客户端。' }
}
