import { useEffect, useId, useState } from 'react'
import { companionModuleLimit, validCompanionPath } from '../../../packages/protocol/index.mts'
import { channels } from './api'
import type { Chat } from './useChat'

export default function CompanionPath({ chat }: { chat: Chat }) {
  const { channel, execution } = chat
  const binding = channel.preferences?.project?.id
  const { pending, companionTest, invalidTest, chooseTest } = execution
  const [paths, setPaths] = useState<string[]>([])
  const [message, report] = useState('')
  const list = useId()

  useEffect(() => {
    if (!binding) return
    let active = true
    setPaths([])
    report('正在读取项目文件名…')
    channels
      .files(channel.id, undefined, undefined, binding)
      .then(({ files = [], truncated }) => {
        if (!active) return
        const valid = files.filter(validCompanionPath)
        setPaths(valid)
        report(
          truncated ? '只列出部分文件，可直接输入路径' : valid.length ? '' : '列表没有匹配项，可直接输入路径'
        )
      })
      .catch(() => {
        if (active) report('文件列表不可用，可直接输入路径')
      })
    return () => {
      active = false
    }
  }, [binding, channel.id])

  return (
    <div className="n-companion-path">
      <label>
        已有测试的项目相对路径
        <input
          type="text"
          list={list}
          dir="ltr"
          autoComplete="off"
          spellCheck={false}
          placeholder="tests/example.test.mts"
          disabled={pending}
          value={companionTest ?? ''}
          aria-invalid={!!companionTest && invalidTest}
          onChange={(event) => chooseTest(event.target.value)}
        />
      </label>
      <datalist id={list}>
        {paths.map((p) => (
          <option key={p} value={p} />
        ))}
      </datalist>
      <button type="button" disabled={pending} onClick={() => execution.confirmTests(false)}>
        清除测试授权
      </button>
      {message && <span role="status">{message}</span>}
      <span>测试须直接导入要修改的实现。要核对其他依赖，请在需求中写明修改路径。</span>
      {execution.canReviewImports && (
        <>
          <label>
            <input
              type="checkbox"
              disabled={pending}
              checked={execution.reviewCompanionImports}
              onChange={(event) => execution.confirmImports(event.target.checked)}
            />
            列出测试直接导入的本地模块
          </label>
          <span>
            仅在本机预读最多 {companionModuleLimit} 份 JS 或 TS 模块，共 512
            KiB。只支持带扩展名的相对路径静态导入。模块不能再导入其他项目文件。运行前需另行确认清单。
          </span>
        </>
      )}
    </div>
  )
}
