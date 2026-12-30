import { ArrowLeft, Menu, PanelRightOpen, Square, Users } from 'lucide-react'
import type { Activity } from './api'
import { tableStage } from './collaboration'
import { TaskExecution } from './TaskExecution'
import { UsageSummaryBar } from './UsageSummaryBar'
import type { Chat } from './useChat'
export const stage = (job: Activity) =>
  job.phase === 'stopping'
    ? '正在停止'
    : job.partial
      ? '正在回复'
      : job.phase === 'submitted'
        ? '等待首字'
        : job.phase === 'streaming'
          ? '正在接收'
          : '准备连接'

export function ChannelHeader({ chat }: { chat: Chat }) {
  const {
    channel: roomChannel,
    showList,
    direct,
    manage,
    job,
    openDrawer,
    explain,
    progress,
    name,
    relayJob,
    byId,
    locate,
    stop,
    thread,
    topic,
  } = chat
  const table = progress?.mode === 'roundtable'
  const goal = progress && byId.get(progress.root)
  return (
    <>
      <div className="n-top n-row">
        <button type="button" className="n-mobile" aria-label="会话列表" onClick={showList}>
          <Menu size={19} />
        </button>
        <div className="n-fill">
          <h2 className="n-cut">{roomChannel.title}</h2>
          <small>
            {direct
              ? '私聊'
              : roomChannel.legacy && !roomChannel.members.length
                ? '历史会话 · 请重新邀请'
                : `${roomChannel.members.length} 位工友`}{' '}
            · {roomChannel.tasks.length ? `${roomChannel.tasks.length} 个任务` : '自由讨论'}
          </small>
        </div>
        <UsageSummaryBar compact summary={chat.usage} />
        <button type="button" className="n-btn" onClick={() => manage()}>
          <Users size={15} />
          {direct ? '私聊设置' : '群成员'}
        </button>
        <button
          type="button"
          className="n-btn"
          onClick={() =>
            job ? openDrawer('relay') : roomChannel.preferences?.project ? openDrawer('files') : explain(true)
          }
        >
          <PanelRightOpen size={15} />
          {job ? '任务详情' : direct ? '私聊项目' : '群项目'}
        </button>
      </div>
      {progress && relayJob && (
        <div className="n-relay n-row">
          <output className="n-fill">
            <b>
              {table ? '圆桌讨论' : '本轮代批中'} · {progress.index}/{progress.limit} ·{' '}
              {table ? tableStage(progress.stage) : name(relayJob.target)}
              {progress.reviewing ? ' 独立核对' : progress.repairing ? ' 修订中' : ''} · {stage(relayJob)}
            </b>
            <small className="n-cut" title={progress.members.map(name).join('、')}>
              只读 · {progress.members.map(name).join('、')}
              {table ? '' : progress.reviewer ? ` · 核对人 ${name(progress.reviewer)}` : ' · 最终由你核对'}
            </small>
          </output>
          {goal && (
            <button type="button" className="n-origin" onClick={() => locate(goal)}>
              本轮目标
            </button>
          )}
          <button
            type="button"
            className="n-btn"
            disabled={relayJob?.phase === 'stopping'}
            onClick={() => stop(progress.root)}
          >
            <Square size={13} />
            {relayJob?.phase === 'stopping' ? '停止中' : table ? '停止圆桌' : '停止接力'}
          </button>
        </div>
      )}
      {job && (job.executionThread == null || roomChannel.tasks.length > 1) && (
        <TaskExecution key={job.id} chat={chat} />
      )}
      {thread && (
        <div className="n-row n-thread">
          <button type="button" onClick={() => topic('')}>
            <ArrowLeft size={15} />
            返回
          </button>
          <span className="n-cut">话题 · {byId.get(thread)?.text}</span>
        </div>
      )}
    </>
  )
}
