import { AtSign, Paperclip, SlidersHorizontal, Wallet, X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { detail } from './api'
import { ExplorationToggle } from './Exploration'
import { RoundtableLauncher } from './Roundtable'
import type { Chat } from './useChat'

export function ComposerTools({ chat }: { chat: Chat }) {
  const {
    direct,
    mark,
    pick,
    picker,
    input,
    target,
    name,
    manage,
    routeChoice,
    stale,
    multiple,
    change,
    draft,
    at,
    fileInput,
    loadFile,
    executing,
    execution,
    attachment,
    memo,
    setMemo,
  } = chat
  const details = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const panel = details.current
    if (!panel) return
    function close(event: Event) {
      if (panel?.open && event.target instanceof Node && !panel.contains(event.target)) panel.open = false
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('focusin', close)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('focusin', close)
    }
  }, [])
  return (
    <div className="n-row n-tools">
      {!direct && (
        <button
          type="button"
          onClick={() => {
            mark(0)
            pick(!picker)
            input.current?.focus()
          }}
        >
          <AtSign size={15} />
          {target ? name(target) : '点名'}
        </button>
      )}
      {target && (
        <button
          type="button"
          className="n-current-model"
          title={`设置当前成员 · ${detail(routeChoice)}`}
          onClick={() => manage(target)}
        >
          <span className="n-cut">{detail(routeChoice)}</span>
        </button>
      )}
      {stale && routeChoice && (
        <button
          type="button"
          onClick={() => (multiple ? change({ ...draft, restored: false }) : target && at(target))}
        >
          确认配置
        </button>
      )}
      <input
        hidden
        type="file"
        multiple
        ref={fileInput}
        onChange={(event) => {
          void loadFile(event.target.files)
          event.target.value = ''
        }}
      />
      <button
        type="button"
        aria-label="附加文本文件或图片，最多六个"
        title={chat.loadingFile ? '正在读取附件，请稍候' : '仅本次发送，可拖放文件'}
        aria-busy={chat.loadingFile}
        disabled={chat.loadingFile || !!chat.exploration || execution.pending}
        onClick={() => fileInput.current?.click()}
      >
        <Paperclip size={15} />
      </button>

      <div className="n-mode-line">
        <fieldset className="n-modes" aria-label="消息模式">
          <button
            type="button"
            disabled={execution.pending}
            aria-pressed={!executing && !memo && !chat.exploration}
            onClick={() => {
              if (memo) setMemo(false)
              execution.toggle(false)
            }}
          >
            讨论
          </button>
          {!direct && !executing && (!!chat.progressPanel || !!chat.channel.preferences?.project) && (
            <ExplorationToggle chat={chat} />
          )}
          <button
            type="button"
            disabled={execution.pending || !!chat.materials}
            aria-pressed={executing}
            title="在当前会话输入需求，按回车启动工程任务。合并改动前需确认。"
            onClick={() => execution.toggle(true)}
          >
            执行
          </button>
          {!direct && (
            <button
              type="button"
              disabled={
                execution.pending || !!(draft.handoff || draft.resolveRound || chat.materials || attachment)
              }
              aria-pressed={!executing && memo}
              title="只记在本机，不调用工友"
              onClick={() => {
                execution.toggle(false)
                setMemo(!memo)
              }}
            >
              备忘
            </button>
          )}
        </fieldset>
        <div className="n-context-slot" ref={chat.mountContext} />
      </div>
      {executing && (
        <button type="button" onClick={chat.usage.open} aria-label="咨询账本" title="查看咨询账本">
          <Wallet size={15} />
          咨询 {chat.calls} 次
        </button>
      )}
      {executing ? (
        <button
          type="button"
          className="n-last"
          aria-label="高级自定义编排"
          title="高级自定义编排 · 固定模板、赛马或自定义预算"
          disabled={execution.pending || chat.loadingFile}
          onClick={() => chat.fromComposer(execution.path)}
        >
          <SlidersHorizontal size={14} /> 高级编排
        </button>
      ) : (
        <details
          className="n-compose-more"
          ref={details}
          onKeyDown={(event) => {
            if (
              event.key === 'Escape' &&
              event.target instanceof Node &&
              event.currentTarget.contains(event.target)
            ) {
              event.currentTarget.open = false
              input.current?.focus()
            }
          }}
        >
          <summary title="更多选项" aria-label="更多选项">
            <SlidersHorizontal size={15} />
          </summary>
          <div className="n-extra-tools">
            <ExtraTools chat={chat} />
          </div>
        </details>
      )}
    </div>
  )
}

function ExtraTools({ chat }: { chat: Chat }) {
  const {
    direct,
    thread,
    target,
    draft,
    mention,
    change,
    history,
    toggleHistory,
    lighter,
    fresh,
    setFresh,
    stale,
    reduce,
    low,
    at,
    progress,
    room,
    remote,
    byId,
    auto,
    configure,
    job,
    bill,
    calls,
    active,
    running,
  } = chat
  return (
    <>
      {chat.materials && <small>引用资料时不带群历史</small>}
      {chat.historyAvailable && !chat.memo && (
        <label title="本群默认附最近问答，优先保留主动引用。最近 24 条按工友上下文预算裁剪，最多 32000 字，不自动包含本机留言及话题">
          <input type="checkbox" checked={history} onChange={toggleHistory} />
          带群历史
        </label>
      )}
      {(direct || thread || (chat.historyAvailable && history && !chat.memo)) &&
        !draft.quote &&
        !draft.taskId && (
          <button type="button" className="n-fresh" aria-pressed={fresh} onClick={() => setFresh(!fresh)}>
            {fresh ? '仅本条 · 撤销' : '本次不带历史'}
          </button>
        )}
      {lighter && !stale && !chat.exploration && (
        <button
          type="button"
          className="n-quick"
          title="仅本次使用同型号低档，不改变群设置"
          aria-pressed={!!low}
          onClick={() => reduce(low ? '' : lighter.key)}
        >
          {low ? '本次低档 · 撤销' : '本次用低档'}
        </button>
      )}
      {mention && (
        <button type="button" title="从正文移除 @，固定收件人" onClick={() => at(mention.id)}>
          固定收件人
        </button>
      )}
      {target && !direct && !chat.automatic && (
        <button type="button" aria-label="取消点名" onClick={() => at('')}>
          <X size={14} />
        </button>
      )}
      {!direct && !chat.memo && !low && !chat.exploration && progress?.mode !== 'roundtable' && (
        <button
          type="button"
          className="n-approval"
          disabled={
            !!draft.resolveRound || !room || !!progress || (!!remote && !byId.has(`${remote.relay.root}-end`))
          }
          aria-pressed={!!auto || !!progress}
          onClick={() => configure(true)}
        >
          {progress ? '本轮代批中' : auto ? `帮我批准 · 最多 ${auto.limit} 次` : '请求批准'}
        </button>
      )}
      <RoundtableLauncher chat={chat} />

      {target && job && !low && !auto && !chat.exploration && !draft.resolveRound && (
        <label>
          <input
            type="checkbox"
            checked={!!draft.taskId}
            onChange={(event) =>
              change({
                ...draft,
                taskId: event.target.checked ? job.id : undefined,
                contextAt: event.target.checked ? job.updatedAt : undefined,
              })
            }
          />{' '}
          附当前任务需求和记录
        </label>
      )}
      <button type="button" className="n-last" onClick={() => bill(true)}>
        <Wallet size={15} />
        咨询 {calls} 次{active && ` · ${running.length} 进行中`}
      </button>
    </>
  )
}
