import { ChevronRight, Files, FileDiff, Terminal, Monitor, UserPlus } from 'lucide-react'
import { SpeakerAvatar } from '../components/NekoIcons'
import type { Bin } from './RecycleBin'
import { coreLabel } from '../services/core'
import { memberName, avatar, option, detail, type Channel, type Person, type Seat, type Desk } from './api'
import type { Consultations } from './useRoom'
export function Portrait({ person, member }: { person?: Person; member: Seat }) {
  return <SpeakerAvatar speaker={avatar(member.id, option(person, member))} size={37} interactive={false} />
}
export function ChannelSidebar({
  channel,
  people,
  past,
  manage,
  lookup,
  job,
  desk,
  liveUsage,
  missing,
  bin,
  stored,
  openFiles,
}: {
  channel: Channel
  people: Person[]
  past: string[]
  manage: (id?: string) => void
  lookup: (id: string) => Person | undefined
  job?: Channel['tasks'][number]
  desk: Desk
  liveUsage?: Consultations
  missing: number
  bin: Bin
  openFiles: () => void
  stored: Channel[]
}) {
  return (
    <aside className="n-side">
      <div className="n-row">
        <h3 className="n-fill">{channel.kind === 'group' ? '本群工友' : '私聊对象'}</h3>
        <small>
          {channel.members.length}
          {channel.kind === 'group' ? ' / 32' : ''}
        </small>
      </div>
      {channel.legacy && (
        <p className="n-hint">
          {past.length ? `曾参与 · ${past.join('、')}` : '历史对话已保留'}
          。仅当前名单中的工友可接收新消息。
        </p>
      )}
      {channel.members.map((member) => (
        <button type="button" key={member.id} className="n-row n-entry" onClick={() => manage(member.id)}>
          <Portrait member={member} person={lookup(member.id)} />
          <span className="n-fill">
            <b className="n-cut">
              {lookup(member.id)?.name ?? memberName(member.id, people) ?? member.id}{' '}
              <small>{member.role}</small>
            </b>
            <small className="n-cut">{detail(option(lookup(member.id), member))}</small>
          </span>
          <ChevronRight size={13} />
        </button>
      ))}
      {channel.kind === 'group' && (
        <button type="button" className="n-add" onClick={() => manage()}>
          <UserPlus size={15} />
          邀请工友
        </button>
      )}
      <hr />
      <h3>{job ? '当前任务' : '群项目'}</h3>
      {job ? (
        <>
          <button
            type="button"
            className="n-entry n-current-job"
            title={job.title}
            onClick={() => desk(job.id)}
          >
            <b>{job.title}</b>
            <small>{coreLabel(job.status)}</small>
          </button>
          <div className="n-grid">
            {(
              [
                ['diff', 'Diff', FileDiff],
                ['terminal', '终端', Terminal],
                ['files', '文件', Files],
                ['preview', '预览', Monitor],
              ] as const
            ).map(([key, label, Icon]) => (
              <button type="button" className="n-btn" key={key} onClick={() => desk(job.id, key)}>
                <Icon size={15} />
                {label}
              </button>
            ))}
          </div>
        </>
      ) : channel.kind === 'group' ? (
        <button type="button" className="n-btn" onClick={openFiles}>
          <Files size={15} />
          {channel.preferences?.project?.label ?? '绑定只读目录'}
        </button>
      ) : (
        <p className="n-hint">可从对话创建任务。</p>
      )}
      <hr />
      <h3>本会话咨询</h3>
      <div className="n-total">
        {channel.usage.tokens.toLocaleString()} <small>输入 + 输出 Token</small>
      </div>
      <small>
        {liveUsage?.calls ?? channel.usage.calls} 次{liveUsage?.active ? ` · ${liveUsage.active} 进行中` : ''}
      </small>
      {liveUsage?.cost && (
        <p className="n-hint" style={{ whiteSpace: 'pre-line' }}>
          {liveUsage.cost}
        </p>
      )}
      {!!missing && <p>缺少用量回执 {missing} 笔</p>}
      {!job && !channel.legacy && !stored.find((task) => task.id === channel.id)?.tasks.length && (
        <button
          type="button"
          className="n-btn"
          onClick={() => bin.remove('channel', [channel.id], channel.title)}
        >
          删除会话
        </button>
      )}
    </aside>
  )
}
