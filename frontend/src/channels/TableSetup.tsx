import { useState } from 'react'
import { type TableBackground, tableMaterial } from '../../../packages/protocol/tableBackground.mts'
import { SpeakerAvatar } from '../components/NekoIcons'
import { avatar, detail, option } from './api'
import { tableEstimate, tableOrder } from './collaboration'
import { Sheet } from './Members'
import { RoundBackground } from './RoundBackground'
import type { Chat } from './useChat'

export default function TableSetup({ chat, close }: { chat: Chat; close: () => void }) {
  const { typed, target, eligible, first, draft, name, person } = chat
  const [topic, edit] = useState(first ? typed.rest : draft.text)
  const [revision] = useState(chat.channel.revision)
  const [selected, setSelected] = useState(() => {
    const explicit = typed.recipients.map((seat) => seat.id)
    if (explicit.length >= 2) return explicit
    return [...new Set([...(target ? [target] : []), ...eligible.map((seat) => seat.id)])].slice(0, 3)
  })
  const [background, setBackground] = useState<TableBackground>()
  const [consent, authorize] = useState<TableBackground>()
  function changeBackground(value?: TableBackground) {
    authorize(undefined)
    setBackground(value)
  }
  const [challenge, setChallenge] = useState(true)
  const [summarize, setSummarize] = useState(true)
  const attendees = selected.flatMap((id) => eligible.filter((seat) => seat.id === id))
  const plan = tableOrder(attendees, challenge, summarize)
  const routes = attendees.map((seat) => option(person(seat.id), seat))
  const material = tableMaterial(background, plan.members, chat.channel.preferences?.project?.id)
  const estimate = tableEstimate(plan, topic + (material ?? ''), routes)
  const long = tableEstimate(plan, topic.padEnd(32000, '文') + (material ?? ''), routes)
  const changed = attendees.length !== selected.length || revision !== chat.channel.revision
  const allowed =
    material !== null &&
    background === consent &&
    chat.tableReady &&
    !changed &&
    !!topic.trim() &&
    selected.length >= 2 &&
    selected.length <= 4
  function start() {
    if (!allowed) return
    close()
    void chat.startTable({ message: topic.trim(), relay: background ? { ...plan, background } : plan })
  }
  return (
    <Sheet title="圆桌讨论" close={close}>
      <label className="n-field">
        议题
        <textarea
          value={topic}
          onChange={(event) => edit(event.target.value)}
          className="n-table-topic"
          rows={3}
          maxLength={32000}
          placeholder="希望大家从不同角度讨论什么？"
        />
      </label>
      <div className="n-row n-sub">
        <b className="n-fill">参会工友 · {selected.length} / 4</b>
        先独立作答，互不见初稿
      </div>
      {eligible.map((seat) => {
        const route = option(person(seat.id), seat)
        const included = selected.includes(seat.id)
        return (
          <label key={seat.id} className="n-row n-table-person">
            <input
              type="checkbox"
              checked={included}
              disabled={!included && selected.length >= 4}
              onChange={() => {
                changeBackground()
                setSelected(included ? selected.filter((id) => id !== seat.id) : [...selected, seat.id])
              }}
            />
            <SpeakerAvatar speaker={avatar(seat.id, route)} interactive={false} size={30} />
            <span className="n-fill n-cut">
              {name(seat.id)}
              <small>{detail(route)}</small>
            </span>
            <small>
              {route?.price === 'quota' ? '成员额度' : route?.price === 'metered' ? '按量计费' : '费用待核对'}
            </small>
          </label>
        )
      })}
      <div className="n-table-options">
        <label className="n-row">
          <input
            aria-label="交叉质询"
            type="checkbox"
            checked={challenge}
            onChange={(event) => setChallenge(event.target.checked)}
          />
          <span>
            交叉质询<small>互看观点摘要，指出反例、遗漏与风险</small>
          </span>
        </label>
        <label className="n-row">
          <input
            aria-label="生成纪要"
            type="checkbox"
            checked={summarize}
            onChange={(event) => setSummarize(event.target.checked)}
          />
          <span>
            生成纪要{selected[0] && summarize && ` · ${name(selected[0])}整理`}
            <small>归纳共识、分歧和待拍板选项</small>
          </span>
        </label>
      </div>
      {!changed && (
        <RoundBackground
          key={`${chat.channel.id}:${chat.channel.preferences?.project?.id}`}
          chat={chat}
          members={plan.members}
          current={background}
          change={changeBackground}
        />
      )}
      {material === null && <div role="alert">背景或收件人已变化，请清空后重新选择。</div>}
      {background ? (
        <label className="n-row">
          <input
            type="checkbox"
            checked={consent === background}
            onChange={(e) => authorize(e.target.checked ? background : undefined)}
          />
          同意将这 {background.items.length} 份背景发给 {selected.map((id) => name(id)).join('、')}
          ，仅限本次圆桌
        </label>
      ) : (
        <small>仅发送议题，不带历史、项目或附件。随时可停。</small>
      )}
      {changed && <div role="alert">参会配置已变化，请关闭后重新选择。</div>}
      <div className="n-actions n-row">
        <span className="n-fill n-table-budget">
          {selected.length < 2 ? (
            '请选择至少 2 位'
          ) : (
            <>
              <b>最多 {plan.limit} 次调用</b>
              <small>
                常规估算{estimate.fallback ? '（样本较少）' : ''} {estimate.min.toLocaleString()}–
                {estimate.max.toLocaleString()} Token · 长文上限约 {long.max.toLocaleString()}{' '}
                Token（按满篇议题估算，非扣费上限）
              </small>
            </>
          )}
        </span>
        <button type="button" className="n-primary n-table-approve" onClick={start} disabled={!allowed}>
          发起圆桌
        </button>
      </div>
    </Sheet>
  )
}
