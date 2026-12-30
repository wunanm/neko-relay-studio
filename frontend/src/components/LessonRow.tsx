import type { Experience, ExperienceAction } from '../services/core'

const states = { active: '已启用', watching: '积累证据', resting: '暂不提醒', muted: '已停用' }
type Props = {
  l: NonNullable<Experience['lessons']>[number]
  enabled: boolean
  busy: boolean
  label: (code: string) => string
  update: (action: ExperienceAction, id: string) => void
}
export function LessonRow({ l, enabled, busy, label, update }: Props) {
  return (
    <article>
      <div className="exp-line">
        <span data-status={l.status}>{enabled ? states[l.status] : '学习已暂停'}</span>
        {label(l.taskType)} · {label(l.duty)} · {l.kind}
        <button
          type="button"
          disabled={busy}
          onClick={() => update(l.status === 'muted' ? 'unmute' : 'mute', l.id)}
        >
          {l.status === 'muted' ? '恢复提醒' : '停用提醒'}
        </button>
      </div>
      <p>{l.text}</p>
      {l.alternative && (
        <details className="exp-recent" key={l.text}>
          <summary>{l.revised ? '撤销修订' : '修订提醒'}</summary>
          <p>{l.alternative}</p>
          <small>仅影响本项目今后符合条件的起草任务。过去的记录和评分保持不变。</small>
          <button
            type="button"
            disabled={busy}
            onClick={() => update(l.revised ? 'restoreLesson' : 'refine', l.id)}
          >
            {l.revised ? '恢复原文' : '采用这条提醒'}
          </button>
        </details>
      )}
      <small>
        近 {l.tasks} 个任务中出现 {l.failures} 次，返工通过 {l.repaired} 次
      </small>
      <details className="exp-recent">
        <summary>依据与效果 · 累计提醒 {l.used} 次</summary>
        <div>
          最近任务 · {l.title}
          <br />
          {l.recent.map((r) => (
            <small key={r.id}>出现问题 · {r.title || r.id}</small>
          ))}
          <span>
            初稿通过　有此提醒 {l.used ? `${l.first} / ${l.used}` : '暂无'}　无提醒{' '}
            {l.baseline ? `${l.baseFirst} / ${l.baseline}` : '暂无'}
          </span>
          <small>仅统计有验收依据的同类任务。难度与成员可能不同，差异不能直接归因于提醒。</small>
        </div>
      </details>
    </article>
  )
}
