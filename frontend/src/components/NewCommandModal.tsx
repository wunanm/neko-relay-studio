import { uiPreferences } from '../services/uiPreferences'
import { useCallback } from 'react'
import { useOnChange } from '../useOnChange'
import { keyedRows } from '../viewValues'
import { useEffect } from 'react'
import { ChevronDown, SlidersHorizontal } from 'lucide-react'
import { useTaskSetup } from './TextTaskFields'
import { taskSummary, type Summary } from '../services/core'
import { useDialog } from './interaction'
import { useLibrary } from './Library'
import { RichInput } from './RichInput'
import React, { useState } from 'react'
import { FolderOpen, X } from 'lucide-react'
import { relayApi } from '../services/api'

const taskTypes = [
  ['smart', '智能编排', '推荐 · 自动规划分工'],
  ['project', '固定模板', '赛马、接力或审查'],
  ['single', '一人直接完成', '一人完成文本'],
  ['dual', '撰写与审查', '一人撰写，一人审查'],
  ['smartText', '智能多成员', '按需求安排团队'],
] as const
type TaskType = (typeof taskTypes)[number][0]

export type TaskCandidate = string | { text: string; kind: 'project' | 'roundtable' }

function referenceLabel(candidate: TaskCandidate | undefined, index: number, part: string) {
  if (candidate && index === 0) {
    if (typeof candidate === 'string') return '工友原稿'
    return candidate.kind === 'roundtable' ? '圆桌纪要' : '项目讨论结论'
  }
  if (typeof candidate === 'object' && candidate.kind === 'project' && part.startsWith('定位文件\n'))
    return '定位文件清单'
  if (part.startsWith('核对意见 · ')) return '独立核对意见'
  return '引用或话题内容'
}

interface NewCommandModalProps {
  open: boolean
  pluginDraft?: string
  channelId?: string
  channelAgents?: string[]
  channelRevision?: number
  channelRoster?: string
  related?: string[]
  candidate?: TaskCandidate
  channelLabels?: Record<string, string>
  firstMember?: string
  firstPage?: boolean
  initialWorkspace?: string
  initialImages?: string[]
  worker?: boolean
  backendOnline: boolean
  onClose: () => void
  onTextCreated: (task: Summary) => void
}

// Keep examples separate from an unfinished task. Neither its files, prior
// grant nor its draft text should be carried into the onboarding example.
export const NewCommandModal: React.FC<NewCommandModalProps> = (props) => (
  <>
    <TaskDialog
      {...props}
      open={props.open && !props.firstMember}
      firstMember={undefined}
      firstPage={false}
    />
    {props.firstMember && <TaskDialog {...props} initialWorkspace={undefined} />}
  </>
)

const TaskDialog: React.FC<NewCommandModalProps> = ({
  open,
  pluginDraft,
  firstMember,
  firstPage,
  channelId,
  channelAgents,
  channelRevision,
  channelRoster,
  related,
  candidate,
  channelLabels,
  initialImages,
  initialWorkspace,
  worker: remoteWorker = false,
  backendOnline,
  onClose,
  onTextCreated,
}) => {
  const resolveTaskTypeSetTaskType = () =>
    initialImages?.length || (channelId && initialWorkspace)
      ? 'smart'
      : firstMember || channelId
        ? 'single'
        : 'smart'
  const [taskType, setTaskType] = useState<TaskType>(firstPage ? 'project' : resolveTaskTypeSetTaskType())
  const [custom, expand] = useState(!!firstMember)
  const smart = taskType === 'smart'
  const project = taskType === 'project'
  const code = smart || project
  function selectType(value: TaskType) {
    if (value !== taskType && (images.length || lib.ids.length || smartFiles.length))
      return setError('请先移除当前任务的文件、图片和资料引用。')
    setTaskType(value)
    expand(value !== 'smart' && (!window.desktopAPI?.project || value !== 'single' || custom))
    setError('')
  }
  const [title, setTitle] = useState(firstPage ? '我的第一张待办清单' : '')
  const [images, setImages] = useState<string[]>(initialImages ?? [])
  const [command, setCommand] = useState(
    firstPage
      ? '请制作一个可离线打开的中文待办清单网页，交付 neko-todo.html。预置三条未完成的示例事项，勾选或取消时实时更新完成数，支持键盘操作和手机窄屏。把样式和脚本放在同一个 HTML 文件里，不加载外部资源。'
      : firstMember
        ? '请为「在任务列表显示完成进度」写三条可验证的验收标准，覆盖正常进度、空列表和全部完成。'
        : ''
  )
  const [attach, setAttach] = useState<number[]>(() => (candidate ? [0] : []))
  const excerpt = typeof candidate === 'object' ? candidate.text : candidate
  const references = [...(excerpt ? [excerpt] : []), ...(related ?? [])]
  const chosen = references.filter((_, i) => attach.includes(i))
  const taskCommand =
    command.trim() +
    chosen
      .map(
        (part, i) =>
          '\n\n【参考资料 ' +
          (i + 1) +
          ' · 仅供参考】\n' +
          part
            .split('\n')
            .map((line) => `│ ${line}`)
            .join('\n')
      )
      .join('')
  const [textDir, setTextDir] = useState('')
  const [projectDir, setProjectDir] = useState(() => {
    if (initialWorkspace && channelId && !/[/\\]text-spaces[/\\]/.test(initialWorkspace))
      return initialWorkspace
    if (firstMember || channelId) return ''
    try {
      return uiPreferences.getItem('neko:lastProject') || ''
    } catch {
      return ''
    }
  })

  const workspacePath = code ? projectDir : textDir
  const setWorkspacePath = code ? setProjectDir : setTextDir
  const setup = useTaskSetup(
    open && backendOnline,
    taskType,
    workspacePath.trim(),
    taskCommand,
    firstMember,
    images[0],
    firstPage,
    remoteWorker,
    channelId,
    channelAgents,
    channelRevision,
    channelLabels
  )
  const lib = useLibrary(workspacePath)
  const wasOpen = React.useRef(false)
  useEffect(() => {
    if (
      open &&
      !wasOpen.current &&
      initialWorkspace &&
      !title &&
      !command &&
      !images.length &&
      !lib.ids.length
    ) {
      if (!/[/\\]text-spaces[/\\]/.test(initialWorkspace)) setProjectDir(initialWorkspace)
    }
    if (open && !wasOpen.current && pluginDraft)
      setCommand((old) => (old ? `${old}\n\n${pluginDraft}` : pluginDraft))
    wasOpen.current = open
  }, [open, pluginDraft, initialWorkspace, title, command, images.length, lib.ids.length])
  const [submitting, setSubmitting] = useState(false)

  const [smartFiles, pickFiles] = useState<string[]>([])
  useOnChange(
    [workspacePath, open],
    useCallback(() => {
      pickFiles([])
    }, [])
  )
  const [error, setError] = useState('')
  const { ref, fromBackdrop } = useDialog(open, onClose, submitting || lib.busy)
  const sending = React.useRef(false)
  if (!open) return null
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!command.trim() || ((code || remoteWorker) && !workspacePath.trim())) {
      setError('请填写工作区和需求')
      return
    }
    if (taskCommand.length > 65536) {
      setError('需求和参考资料合计超过 65536 字符，请精简需求或取消勾选。')
      return
    }
    if (lib.busy || sending.current || !setup.ready) return
    if (!backendOnline && (images.length || lib.ids.length)) {
      setError('图片任务需要连接本地后端')
      return
    }
    sending.current = true
    setSubmitting(true)
    setError('')
    try {
      const task = await setup.create(
        title.trim(),
        workspacePath.trim(),
        taskCommand,
        smart ? { images, libraryIds: lib.ids, files: smartFiles } : undefined
      )
      onTextCreated(taskSummary(task))
      try {
        if (code) uiPreferences.setItem('neko:lastProject', workspacePath.trim())
      } catch {}
      setTitle('')
      setTaskType('smart')
      expand(false)
      setCommand('')
      setImages([])
      lib.sent()
      onClose()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      sending.current = false
      setSubmitting(false)
    }
  }

  const renderOrca = () => (
    <textarea
      aria-label="任务需求"
      onKeyDown={(e) => {
        if (
          (setup.direct || (setup.launch && taskType === 'single' && !setup.price)) &&
          e.key === 'Enter' &&
          !e.shiftKey &&
          !e.nativeEvent.isComposing
        ) {
          e.preventDefault()
          e.currentTarget.form?.requestSubmit()
        }
      }}
      className="orca-input"
      rows={4}
      required
      maxLength={65536}
      value={command}
      onChange={(e) => setCommand(e.target.value)}
      placeholder={
        smart
          ? '告诉 Neko 你想完成什么、有哪些限制，以及怎样算完成。'
          : project
            ? '描述开发目标、接口和验收标准'
            : '写下目标、输出格式和验收标准。仅发送文字，不读取项目文件。'
      }
    />
  )
  const submitLabel = () => {
    if (submitting) return '提交中…'
    if (setup.launch && code) return '开始执行'
    if (setup.launch || setup.direct) return '发送并执行'
    return smart || taskType === 'smartText' ? '生成计划' : '预览计划'
  }
  const renderBtnOrcaPrimary = () => (
    <button
      type="submit"
      className="btn-orca btn-orca-primary"
      disabled={submitting || lib.busy || !setup.ready}
    >
      {submitLabel()}
    </button>
  )
  const taskModes = (
    <fieldset className="core-goals" aria-label="编排方式">
      {taskTypes
        .filter(([value]) => code === (value === 'smart' || value === 'project'))
        .map(([value, label, hint]) => (
          <button
            type="button"
            key={value}
            title={hint}
            aria-pressed={value === taskType}
            disabled={lib.busy}
            onClick={() => selectType(value)}
          >
            {label}
            {value === 'smart' ? ' · 推荐' : ''}
          </button>
        ))}
    </fieldset>
  )
  const renderNsLocation = () => (
    <div className="ns-location">
      <label className="orca-field">
        <span>
          {remoteWorker
            ? '工作机上的项目目录'
            : project || smart
              ? '本地工作区目录'
              : '项目目录（可选，留空使用独立文本空间）'}
        </span>
        <div className="mini-row">
          <input
            type="text"
            className="orca-input mono flex-1"
            aria-label={
              remoteWorker ? '工作机上的项目目录' : project || smart ? '本地工作区目录' : '项目目录'
            }
            placeholder={
              remoteWorker
                ? '/home/me/project'
                : firstPage && project
                  ? '选择空文件夹，或粘贴完整路径'
                  : undefined
            }
            value={workspacePath}
            onChange={(e) => {
              setWorkspacePath(e.target.value)
            }}
            required={code || remoteWorker}
          />
          {!remoteWorker && (
            <button
              type="button"
              className="btn-orca"
              onClick={async () => {
                const picked = await relayApi.pickLocalDirectory(backendOnline).catch((e) => {
                  setError(String(e))
                  return null
                })
                if (picked && picked !== workspacePath) {
                  setWorkspacePath(picked)
                }
              }}
              title="打开本机文件夹选择对话框"
            >
              <FolderOpen size={14} /> 浏览
            </button>
          )}
        </div>
        {remoteWorker && (
          <small>填写工作机上的绝对路径。任务在工作机执行，断开连接后可重新打开原任务。</small>
        )}
      </label>
    </div>
  )
  function launchHint() {
    if (setup.launch) {
      const summary = code
        ? '已选文件内自动执行 · 写回前审查 Diff'
        : taskType === 'single'
          ? `${setup.recipient} · 直接交付文本`
          : '自动执行首轮计划 · 直接交付文本'
      return `${summary} · 最多 ${setup.maxCalls} 次${setup.price}`
    }
    if (setup.direct) return `${setup.recipient} · Enter 直接执行 1 次，计入成员额度 · Shift+Enter 换行`
    if (taskType === 'smartText') return '仅交付文本 · 规划计入调用预算'
    if (smart) return `规划计入预算 · 确认后执行 · ${setup.delivery}`
    if (project) return '确认计划后读取指定文件 · 确认交付后写入'
    return `${setup.recipient} · ${setup.confirmReason} · Enter 换行，确认计划后才调用模型`
  }
  const renderLaunchSummary = () => (
    <div className="launch-summary">
      {channelId && !setup.noMember && !smart && !project && !setup.launch && (
        <strong>最多 {setup.maxCalls} 次 · </strong>
      )}
      {setup.noMember && channelId ? (
        <span>当前会话没有可执行成员，请返回会话邀请工友或调整连接。</span>
      ) : setup.noMember ? (
        <>
          <span>{setup.alert}</span>
          <button
            type="button"
            className="btn-orca"
            onClick={() => {
              onClose()
              window.dispatchEvent(new Event('neko:setup-members'))
            }}
          >
            保留草稿并接入
          </button>
        </>
      ) : (
        launchHint()
      )}
    </div>
  )
  return (
    <div
      role="presentation"
      className="orca-modal-backdrop"
      onPointerDown={(e) => {
        fromBackdrop.current = e.target === e.currentTarget
      }}
      onPointerUp={(e) => {
        if (fromBackdrop.current && e.target === e.currentTarget && !submitting && !lib.busy) onClose()
      }}
    >
      <div ref={ref} className="orca-modal" role="dialog" aria-modal="true" aria-label="新建任务">
        <div className="orca-modal-head">
          <strong>
            <img src="/sprites/star-gem.webp" alt="" />
            新建任务
          </strong>
          <button
            type="button"
            className="icon-tiny"
            disabled={submitting || lib.busy}
            onClick={onClose}
            aria-label="关闭"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          className="orca-modal-form ns-composer"
          onInvalidCapture={() => expand(true)}
          aria-busy={submitting}
          ref={(node) => {
            if (node) node.inert = submitting
          }}
        >
          {channelId && (
            <small className="n-roster">
              本会话 · {channelRoster}。
              {code || taskType === 'smartText'
                ? '智能编排和工程执行以计划中的成员和档位为准。'
                : '单人和双人文本任务沿用本群档位。'}
            </small>
          )}
          <fieldset className="task-types ns-delivery" aria-label="交付类型">
            <button
              type="button"
              aria-pressed={code}
              disabled={lib.busy}
              onClick={() => !code && selectType('smart')}
            >
              <strong>工程开发</strong>
              <small>读写项目代码，预览与验收</small>
            </button>
            <button
              type="button"
              aria-pressed={!code}
              disabled={lib.busy}
              onClick={() => code && selectType('single')}
            >
              <strong>文本与方案</strong>
              <small>只交付分析或文案</small>
            </button>
          </fieldset>
          {!window.desktopAPI?.project && taskModes}
          {renderNsLocation()}

          {!!references.length && (
            <div className="ns-transfer">
              <strong>
                参考资料 · 已选 {chosen.length} / {references.length}
              </strong>
              <small> 只发送勾选的内容。请在需求中说明希望工友怎么处理。</small>
              {keyedRows(references).map(({ item: part, rowKey }, i) => (
                <div key={rowKey}>
                  <label>
                    <input
                      type="checkbox"
                      checked={attach.includes(i)}
                      onChange={(e) =>
                        setAttach(e.target.checked ? [...attach, i] : attach.filter((n) => n !== i))
                      }
                    />
                    附带{referenceLabel(candidate, i, part)} · {Array.from(part).length} 字符
                  </label>
                  <details open={typeof candidate === 'object'}>
                    <summary>
                      查看{candidate && i === 0 ? '原稿' : '引用'} · {part.slice(0, 40)}
                      {part.length > 40 ? '…' : ''}
                    </summary>
                    <p>{part}</p>
                  </details>
                </div>
              ))}
              <details className="ns-transfer-preview">
                <summary>预览提交的需求和参考资料 · {taskCommand.length} / 65536</summary>
                <p>{taskCommand}</p>
              </details>
            </div>
          )}
          <div className="orca-field ns-command">
            <span>任务需求</span>
            {smart ? (
              <RichInput
                directImages
                lib={lib}
                workspace={workspacePath}
                images={images}
                setImages={setImages}
                text={command}
                edit={setCommand}
                files={smartFiles}
                removeFile={(p) => pickFiles(smartFiles.filter((f) => f !== p))}
                addFile={(p) => {
                  if (smartFiles.length >= 32) {
                    setError('最多引用 32 个文件')
                    return false
                  }
                  pickFiles([...new Set([...smartFiles, p])])
                  return true
                }}
                aria-label="任务需求"
                rows={4}
                maxLength={65536}
                className="orca-input"
                required
                placeholder="描述目标和验收条件 · @文件 · Ctrl+V 贴图"
              />
            ) : (
              renderOrca()
            )}
          </div>

          {setup.quick}
          <div className="ns-options">
            <button
              className="ns-custom"
              type="button"
              aria-expanded={custom}
              aria-controls="ns-custom-body"
              aria-label="自定义设置"
              onClick={() => expand(!custom)}
            >
              <span className="ns-method">
                <SlidersHorizontal size={15} />
                {code ? '工程开发' : '文本与方案'} · {taskTypes.find((row) => row[0] === taskType)?.[1]}
              </span>
              {setup.summary}
              <span>
                自定义设置 <ChevronDown size={15} />
              </span>
            </button>
            <div id="ns-custom-body" hidden={!custom} className="ns-custom-body">
              {window.desktopAPI?.project && taskModes}
              {setup.launchAvailable && (
                <label className="core-option">
                  <input
                    type="checkbox"
                    checked={setup.reviewFirst}
                    onChange={(e) => setup.setReviewFirst(e.target.checked)}
                  />
                  执行前先让我确认计划{!code && '和文本交付'}
                </label>
              )}
              <label className="orca-field">
                <span>任务名称{'（可选）'}</span>
                <input
                  type="text"
                  className="orca-input"
                  placeholder={'留空时使用需求首行'}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </label>
              {setup.fields}
            </div>
          </div>
          {!custom && setup.alert && (
            <small aria-live="polite" aria-atomic="true">
              {setup.alert}
            </small>
          )}
          {setup.consent}
          {error && (
            <div role="alert" className="orca-alert">
              {error}
            </div>
          )}
          <div className="orca-modal-foot">
            {renderLaunchSummary()}
            <button type="button" className="btn-orca" disabled={submitting || lib.busy} onClick={onClose}>
              取消
            </button>
            {renderBtnOrcaPrimary()}
          </div>
        </form>
      </div>
    </div>
  )
}
