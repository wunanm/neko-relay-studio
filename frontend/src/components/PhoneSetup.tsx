import { ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import type { PhoneChannel, PhoneRequest, PhoneScope, PhoneStatus } from '../types/phone'

type SetupProps = {
  data: PhoneStatus
  scope: PhoneScope
  send: (request: PhoneRequest) => void
  busy: boolean
  cooldown: number
}
const kind = (channel: PhoneChannel) => (channel.kind === 'direct' ? '私聊' : '群聊')

function ChannelPicker({
  available,
  current,
  checked,
  select,
}: {
  available: PhoneChannel[]
  current?: string
  checked: string[]
  select: (ids: string[]) => void
}) {
  const [query, search] = useState('')
  const term = query.trim().toLowerCase()
  const items = available
    .filter((item) => !term || item.title.toLowerCase().includes(term))
    .sort(
      (first, second) =>
        Number(second.id === current) - Number(first.id === current) || (second.pin ?? 0) - (first.pin ?? 0)
    )
  return (
    <>
      <div className="ph-row">
        <strong>共享会话</strong>
        <span aria-live="polite">已选 {checked.length} / 16</span>
      </div>
      {available.length > 5 && (
        <input
          type="search"
          aria-label="搜索共享会话"
          placeholder="搜索群聊或私聊"
          value={query}
          onChange={(event) => search(event.target.value)}
        />
      )}
      <div className="ph-list">
        {items.map((channel) => (
          <label key={channel.id}>
            <input
              type="checkbox"
              name="channel"
              value={channel.id}
              disabled={checked.length >= 16 && !checked.includes(channel.id)}
              checked={checked.includes(channel.id)}
              onChange={(event) =>
                select(
                  event.target.checked ? [...checked, channel.id] : checked.filter((id) => id !== channel.id)
                )
              }
            />
            <span className={channel.kind === 'direct' ? 'ph-private' : ''}>{kind(channel)}</span>
            <strong>{channel.title}</strong>
            {channel.id === current ? <span>当前</span> : !!channel.pin && <span>置顶</span>}
          </label>
        ))}
        {!items.length && <small>没有匹配的会话</small>}
      </div>
      {term && !!checked.length && (
        <small>
          已选{' '}
          {available
            .filter((item) => checked.includes(item.id))
            .map((item) => `${kind(item)} · ${item.title}`)
            .join('、')}
        </small>
      )}
      <small>配对后可查看所选会话的消息和交付卡。私聊需逐个勾选。</small>
    </>
  )
}

export function PhoneSetup({ data, scope, send, busy, cooldown }: SetupProps) {
  const { channel, task } = scope
  const available = data.availableChannels ?? []
  const [selection, select] = useState(() =>
    available.filter((item) => item.id === channel && item.kind === 'group').map((item) => item.id)
  )
  const [includeTask, setIncludeTask] = useState(!!task && !channel)
  const [address, setAddress] = useState('')
  const [remember, setRemember] = useState(false)
  const [hours, setHours] = useState(4)
  const chosen =
    data.addresses?.find((item) => item.address === address)?.address ?? data.addresses?.[0]?.address
  const checked = selection.filter((id) => available.some((item) => item.id === id))
  const taskId = includeTask ? task?.id : undefined
  const noSelection = (!checked.length && !taskId) || checked.length > 16
  function start() {
    if (!chosen || noSelection || busy || cooldown) return
    const network = { address: chosen, hours, ...(remember && { remember }) }
    if (taskId)
      send({ action: 'start', ...network, task: taskId, ...(checked.length && { channels: checked }) })
    else send({ action: 'start', ...network, channels: checked })
  }
  if (!available.length && !task) return <p>请先打开一个会话或协作任务。</p>
  return (
    <>
      <fieldset className="ph-scope" disabled={busy} aria-label="共享范围">
        {!!available.length && (
          <ChannelPicker available={available} current={channel} checked={checked} select={select} />
        )}
        {task && (
          <label className="ph-task">
            <input
              type="checkbox"
              name="task"
              checked={includeTask}
              onChange={(event) => setIncludeTask(event.target.checked)}
            />
            <span>
              共享任务与 Diff · <strong>{task.title}</strong>
            </span>
          </label>
        )}
      </fieldset>
      <label>
        网卡
        <select
          aria-label="共享网卡"
          value={chosen ?? ''}
          onChange={(event) => setAddress(event.target.value)}
        >
          {data.addresses?.map((item) => (
            <option key={item.address} value={item.address}>
              {item.name} · {item.address}
            </option>
          ))}
        </select>
      </label>
      {!chosen && <small>未找到可用的局域网 IPv4 地址，请检查 Wi-Fi 或专用网络。</small>}
      <label>
        共享时长
        <select
          aria-label="共享时长"
          value={hours}
          onChange={(event) => setHours(Number(event.target.value))}
        >
          {[1, 4, 8].map((duration) => (
            <option key={duration} value={duration}>
              {duration} 小时
            </option>
          ))}
        </select>
      </label>
      {data.persistent && (
        <details>
          <summary>常用手机与证书</summary>
          <label>
            <input
              type="checkbox"
              name="stable"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            使用固定地址，允许记住手机
          </label>
          <small>
            首次连接仍需核对数字。以后从同一地址打开相同范围时，可在 30 天内免扫码查看。配对时可另选 7
            天内恢复聊天或计划审批。电脑每次需主动开启共享。
          </small>
          <small>
            证书仅供自己的手机使用。将根证书设为受信任会影响设备的系统信任，请保管好电脑并核对指纹。
          </small>
          <button type="button" disabled={busy} onClick={() => send({ action: 'exportCertificate' })}>
            导出本机根证书
          </button>
        </details>
      )}
      <p>
        <ShieldCheck size={15} /> 仅在可信局域网开启。首次需核对数字，默认仅查看。退出 Neko 自动关闭。
      </p>
      <button
        type="button"
        className="ph-action"
        disabled={!chosen || busy || !!cooldown || noSelection}
        onClick={start}
      >
        {cooldown ? `冷却 ${cooldown} 秒` : busy ? '正在开启…' : '开启局域网共享'}
      </button>
    </>
  )
}

export function SharedScope({ data }: { data: PhoneStatus }) {
  const shared = data.channels ?? []
  if (!shared.length) return null
  const names = new Map(data.availableChannels?.map((item) => [item.id, item]))
  return (
    <div className="ph-shared">
      {shared.map((id) => {
        const item = names.get(id)
        return <span key={id}>{item ? `${kind(item)} · ${item.title}` : '会话不可用'}</span>
      })}
    </div>
  )
}
