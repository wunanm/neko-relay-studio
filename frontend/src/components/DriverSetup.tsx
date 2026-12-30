import { FolderOpen, ScanSearch } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { channels } from '../channels/api'
import { appEvents } from '../services/appEvents'
import { reasons } from '../services/core'
import { StatusBadge } from '../shared/StatusBadge'
import { checkDriver, driverCapability } from './driverCheck'
import { smokeDriver } from './smokeDriver'

export type DriverBinding = {
  id: string
  label: string
  configured: boolean
  model?: string
  executable?: string
  hasKey?: boolean
  acp?: boolean
}
type Detected = { id: string; ticket: string; label: string; models: string[] }
export type DriverDiscovery = { choices: Detected[]; hint: string }
export type DriverChoice = { id: string; ticket: string; file: string }
type DriverMember = { id: string; enabled: boolean; status: string; reason?: string; model: string }
type Props = {
  rows: DriverBinding[]
  members: DriverMember[]
  busy: boolean
  encryption: boolean
  invoke: (
    body: Record<string, unknown>
  ) => Promise<{ choice?: DriverChoice; discovery?: DriverDiscovery; members: DriverMember[] }>
  lock: (name: string) => void
}
type Action =
  | 'checkDriver'
  | 'discoverDrivers'
  | 'saveDriver'
  | 'removeDriver'
  | 'chooseDriver'
  | 'smokeDriver'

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
            aria-label={entry.label}
          >
            {entry.label}{' '}
            <StatusBadge
              className="mc-capability"
              status="ready"
              label={driverCapability(entry.id, entry.acp)}
            />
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
  const kimi = row.id === 'kimi-code'
  const discoverable = kimi || row.id === 'claude'
  const [found, setFound] = useState<Detected[]>([])
  const [selected, select] = useState('')
  const detected = found.find((value) => value.ticket === selected)
  const [scanning, setScanning] = useState(false)
  const [choice, choose] = useState<DriverChoice>()
  const [model, setModel] = useState(row.model ?? member?.model ?? '')
  const [key, setKey] = useState('')
  const [notice, notify] = useState('')
  const [error, fail] = useState('')
  const [confirm, setConfirm] = useState<Action>()
  const active = useRef(false)
  const dirty = !!(choice || detected || key || model !== (row.model ?? member?.model ?? ''))
  function reset() {
    setConfirm(undefined)
    fail('')
    notify('')
  }
  function pickCandidate(next?: Detected) {
    reset()
    choose(undefined)
    select(next?.ticket ?? '')
    if (next) setModel(next.models.includes(model) ? model : (next.models[0] ?? ''))
  }
  function clearDetected() {
    setFound([])
    select('')
  }
  async function scan() {
    setScanning(true)
    clearDetected()
    try {
      const { discovery } = await invoke({ action: 'discoverDrivers', id: row.id })
      if (!discovery) throw Error('未能读取本机安装信息，请重试。')
      const choices = discovery.choices.filter((item) => item.id === row.id)
      setFound(choices)
      if (choices.length) pickCandidate(choices[0])
      notify(discovery.hint || '已找到可用配置。请核对来源和型号，再保存连接。')
    } finally {
      setScanning(false)
    }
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
  async function checkSavedConnection() {
    if (!member || dirty || !row.configured) throw Error('请先保存当前设置。')
    const result = await checkDriver(member, invoke)
    if (result.status === 'available') notify('已启用，连接检测通过。尚未发送自检消息。')
    else fail((result.reason && reasons[result.reason]) || '已启用，连接状态尚未确认。请核对登录与型号。')
  }
  async function saveConnection(id: string) {
    const { members } = await invoke({
      action: 'saveDriver',
      id,
      model,
      ...(api ? { key } : detected ? { discovery: detected.ticket } : { ticket: choice?.ticket }),
    })
    setKey('')
    choose(undefined)
    clearDetected()
    setModel(members.find((entry) => entry.id === id)?.model ?? model.trim())
    notify(
      members.find((entry) => entry.id === id)?.enabled
        ? '已保存。可以先测试连接，也可以进行真实自检。'
        : '已保存。可在此启用并检测连接。'
    )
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
      if (action === 'discoverDrivers') await scan()
      else if (action === 'chooseDriver') {
        const result = await invoke({ action, id })
        if (result.choice?.id === id) {
          clearDetected()
          choose(result.choice)
        }
      } else if (action === 'checkDriver') {
        await checkSavedConnection()
      } else if (action === 'smokeDriver') {
        await checkLive(id)
      } else if (action === 'removeDriver') {
        await invoke({ action, id })
        choose(undefined)
        clearDetected()
        setKey('')
        setModel('')
        notify('本机绑定已移除。启动配置中的同名连接将保持停用。')
      } else {
        await saveConnection(id)
      }
    } catch (e) {
      fail((e as Error).message.replace(/^.*?Error: /, ''))
    } finally {
      if (action !== 'chooseDriver' && action !== 'discoverDrivers') appEvents.members.emit()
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
          : discoverable
            ? '先在官方客户端登录。探测只检查本机安装与配置，不启动程序或发送消息。'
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
        <ProgramSelect
          row={row}
          busy={busy}
          locked={!encryption || busy}
          scanning={scanning}
          run={run}
          choice={choice}
          found={found}
          detected={detected}
          pickCandidate={pickCandidate}
        />
      )}
      {!encryption && <small role="alert">系统加密不可用，本机绑定未写入。</small>}
      <DriverModel
        row={row}
        model={model}
        busy={busy}
        detected={detected}
        change={(value) => {
          reset()
          setModel(value)
        }}
      />
      <div className="mc-actions">
        <button
          type="submit"
          className="btn-orca btn-neko"
          disabled={
            busy ||
            !encryption ||
            (!api && !choice && !detected && !row.executable && !row.acp) ||
            (!dirty && row.configured)
          }
        >
          保存连接
        </button>
        {row.configured && member && (
          <button
            type="button"
            className="btn-orca"
            disabled={busy || dirty}
            onClick={() => void run('checkDriver')}
          >
            {member.enabled ? '检测连接' : '启用并检测'}
          </button>
        )}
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

type ProgramProps = {
  row: DriverBinding
  busy: boolean
  locked: boolean
  scanning: boolean
  run: (action: Action) => Promise<void>
  choice?: DriverChoice
  detected?: Detected
  found: Detected[]
  pickCandidate: (next?: Detected) => void
}
function ProgramSelect({
  row,
  busy,
  locked,
  scanning,
  run,
  choice,
  detected,
  found,
  pickCandidate,
}: ProgramProps) {
  const kimi = row.id === 'kimi-code'
  const discoverable = kimi || row.id === 'claude'
  return (
    <>
      <div className="mc-driver-path">
        {discoverable && (
          <button
            type="button"
            className="btn-orca"
            disabled={locked}
            aria-busy={scanning}
            onClick={() => void run('discoverDrivers')}
          >
            <ScanSearch size={14} aria-hidden="true" />
            {scanning ? '正在探测…' : '探测本机 ACP'}
          </button>
        )}
        {!kimi && (
          <button
            type="button"
            className="btn-orca"
            disabled={locked}
            onClick={() => void run('chooseDriver')}
          >
            <FolderOpen size={13} />
            选择程序
          </button>
        )}
        {!detected && (
          <span>{choice?.file ?? (row.acp ? '已加密绑定 ACP' : (row.executable ?? '尚未选择'))}</span>
        )}
      </div>
      {detected && (
        <label>
          程序与配置来源
          <select
            className="orca-input"
            value={detected.ticket}
            disabled={busy}
            onChange={(event) => pickCandidate(found.find((item) => item.ticket === event.target.value))}
          >
            {found.map((hit) => (
              <option key={hit.ticket} value={hit.ticket}>
                {hit.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {(detected || (row.acp && !choice)) && (
        <small>
          {kimi
            ? 'Kimi Code 支持问答与结构化接力，可能另行计费。工程任务还需核验额度和费用上限，当前桌面版未接入该核验。'
            : '需支持会话内工具的 Claude ACP 版本。支持结构化接力，工程授权后只读写指定文件，测试由宿主执行。'}
        </small>
      )}
      {choice && row.id === 'claude' && <small>手动选择将使用文本 CLI。保存后会替换原有连接。</small>}
    </>
  )
}
function DriverModel({
  row,
  busy,
  model,
  detected,
  change,
}: Pick<ProgramProps, 'row' | 'busy' | 'detected'> & { model: string; change: (value: string) => void }) {
  const list = useId()
  const kimi = row.id === 'kimi-code'
  return kimi ? (
    <label>
      模型
      <select
        className="orca-input"
        required
        disabled={busy || !detected}
        value={model}
        onChange={(event) => change(event.target.value)}
      >
        {detected ? (
          detected.models.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))
        ) : (
          <option value={model}>{model || '先探测本机登录配置'}</option>
        )}
      </select>
    </label>
  ) : (
    <label>
      模型 ID
      <input
        list={detected ? list : undefined}
        className="orca-input"
        required
        disabled={busy}
        maxLength={241}
        placeholder={row.id === 'opencode' ? '服务商/模型 ID' : '输入账号可用的模型 ID'}
        value={model}
        onChange={(event) => change(event.target.value)}
      />
      {detected && (
        <datalist id={list}>
          {detected.models.map((id) => (
            <option key={id} value={id} />
          ))}
        </datalist>
      )}
    </label>
  )
}
