import { useRef, useState } from 'react'
import { FolderOpen } from 'lucide-react'
import { channels } from '../channels/api'
import { smokeDriver } from './smokeDriver'
import { reasons } from '../services/core'

export type DriverBinding = {
  id: string
  label: string
  configured: boolean
  model?: string
  executable?: string
  hasKey?: boolean
}
export type DriverChoice = { id: string; ticket: string; file: string }
type DriverMember = { id: string; enabled: boolean; status: string; reason?: string; model: string }
type Props = {
  rows: DriverBinding[]
  members: DriverMember[]
  busy: boolean
  encryption: boolean
  invoke: (body: Record<string, unknown>) => Promise<{ choice?: DriverChoice; members: DriverMember[] }>
  lock: (name: string) => void
}
type Action = 'saveDriver' | 'removeDriver' | 'chooseDriver' | 'smokeDriver'

export function DriverSetup(props: Props) {
  const [id, select] = useState(props.rows[0].id)
  const row = props.rows.find((entry) => entry.id === id) ?? props.rows[0]
  const member = props.members.find((entry) => entry.id === row.id)
  return (
    <details className="mc-drivers">
      <summary>
        实验性接入 <small>{props.rows.map((entry) => entry.label).join(' · ')}</small>
      </summary>
      <fieldset className="ct-filters" aria-label="选择实验性接入">
        {props.rows.map((entry) => (
          <button
            key={entry.id}
            type="button"
            disabled={props.busy}
            aria-pressed={entry.id === row.id}
            onClick={() => select(entry.id)}
          >
            {entry.label}
          </button>
        ))}
      </fieldset>
      <DriverForm key={row.id} {...props} row={row} member={member} />
    </details>
  )
}

function DriverForm({
  row,
  member,
  busy,
  encryption,
  invoke,
  lock,
}: Props & { row: DriverBinding; member?: DriverMember }) {
  const api = row.id === 'kimi'
  const [choice, choose] = useState<DriverChoice>()
  const [model, setModel] = useState(row.model ?? member?.model ?? '')
  const [key, setKey] = useState('')
  const [notice, notify] = useState('')
  const [error, fail] = useState('')
  const [confirm, setConfirm] = useState<Action>()
  const active = useRef(false)
  const dirty = !!(choice || key || model !== (row.model ?? member?.model ?? ''))
  function reset() {
    setConfirm(undefined)
    fail('')
    notify('')
  }
  async function checkLive(id: string) {
    if (!member?.enabled || dirty) throw Error('请先保存并启用当前连接。')
    if (!api) {
      const { members } = await invoke({ action: 'test', id })
      const current = members.find((entry) => entry.id === id)
      if (!current?.enabled || current.status !== 'available')
        throw Error((current?.reason && reasons[current.reason]) || '请核对客户端登录和模型权限。')
    }
    notify(await smokeDriver({ id, label: row.label, model: member.model }, channels))
  }
  async function run(action: Action) {
    if (active.current || busy) return
    reset()
    if ((action === 'removeDriver' || action === 'smokeDriver') && confirm !== action) {
      setConfirm(action)
      return
    }
    active.current = true
    lock(action)
    const id = row.id
    try {
      if (action === 'chooseDriver') {
        const result = await invoke({ action, id })
        if (result.choice?.id === id) choose(result.choice)
      } else if (action === 'smokeDriver') {
        await checkLive(id)
      } else if (action === 'removeDriver') {
        await invoke({ action, id })
        choose(undefined)
        setKey('')
        setModel('')
        notify('本机绑定已移除。启动配置中的同名连接将保持停用。')
      } else {
        const { members } = await invoke({
          action,
          id,
          model,
          ...(api ? { key } : { ticket: choice?.ticket }),
        })
        setKey('')
        choose(undefined)
        setModel(model.trim())
        notify(
          members.find((entry) => entry.id === id)?.enabled
            ? '已保存。可以先测试连接，也可以进行真实自检。'
            : '已保存，请在团队列表启用连接。'
        )
      }
    } catch (e) {
      fail((e as Error).message.replace(/^.*?Error: /, ''))
    } finally {
      if (action !== 'chooseDriver') window.dispatchEvent(new Event('neko:members-changed'))
      lock('')
      active.current = false
    }
  }
  return (
    <form
      className="mc-form"
      onSubmit={(event) => {
        event.preventDefault()
        void run('saveDriver')
      }}
    >
      <small>
        {api
          ? '使用 Moonshot API，密钥仅交给 api.moonshot.cn。'
          : '请先在对应客户端登录，再选择可信的本机可执行文件。仅启用文本调用。'}
      </small>
      {!row.configured && member && <small>当前使用启动配置。保存后，本机绑定将优先使用。</small>}
      {api ? (
        <label>
          Moonshot API Key
          <input
            type="password"
            autoComplete="off"
            className="orca-input"
            value={key}
            maxLength={4096}
            required={!row.hasKey}
            disabled={busy || !encryption}
            placeholder={row.hasKey ? '已加密，留空沿用' : '由当前系统账号加密保存'}
            onChange={(event) => {
              reset()
              setKey(event.target.value)
            }}
          />
        </label>
      ) : (
        <div className="mc-driver-path">
          <button
            type="button"
            className="btn-orca"
            disabled={busy || !encryption}
            onClick={() => void run('chooseDriver')}
          >
            <FolderOpen size={13} />
            选择程序
          </button>
          <span>{choice?.file ?? row.executable ?? '尚未选择'}</span>
        </div>
      )}
      {!encryption && <small role="alert">系统加密不可用，本机绑定未写入。</small>}
      <label>
        模型 ID
        <input
          className="orca-input"
          required
          disabled={busy}
          maxLength={241}
          placeholder={row.id === 'opencode' ? '服务商/模型 ID' : '输入账号可用的模型 ID'}
          value={model}
          onChange={(event) => {
            reset()
            setModel(event.target.value)
          }}
        />
      </label>
      <div className="mc-actions">
        <button
          type="submit"
          className="btn-orca btn-neko"
          disabled={busy || !encryption || (!api && !choice && !row.executable) || (!dirty && row.configured)}
        >
          保存连接
        </button>
        {member?.enabled && (
          <button
            type="button"
            className="btn-orca"
            disabled={busy || dirty}
            onClick={() => void run('smokeDriver')}
          >
            {confirm === 'smokeDriver' ? '确认发送一次' : '真实自检'}
          </button>
        )}
        {row.configured && (
          <button type="button" className="btn-orca" disabled={busy} onClick={() => void run('removeDriver')}>
            {confirm === 'removeDriver' ? '确认移除并停用' : '移除绑定'}
          </button>
        )}
        {confirm && (
          <button type="button" className="btn-orca" onClick={reset}>
            取消
          </button>
        )}
      </div>
      {confirm === 'smokeDriver' && (
        <small>
          将通过「接入自检 · {row.label}」单人群向 {member?.model}{' '}
          发送一次固定问题。会消耗额度或产生费用，不带历史、文件和任务内容。
        </small>
      )}
      {error && <small role="alert">{error}</small>}
      {notice && <small role="status">{notice}</small>}
    </form>
  )
}
