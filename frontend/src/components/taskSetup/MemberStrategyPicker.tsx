import { ensureValue } from '../../viewValues'
import { catSeat, levels } from '../../services/models'
import { ArrowRight } from 'lucide-react'
import { nameOf, strategies, type Strategy, type Agent } from '../../services/core'
import { SpeakerAvatar } from '../NekoIcons'
import { available, catNote, isCat } from './memberHealth'
import type { TaskPlan } from './useTaskPlan'
import { AcceptanceCriteriaEditor } from './AcceptanceCriteriaEditor'
import { WorkspaceSelector, ProjectFileScope, SmartFileScope } from './WorkspaceSelector'
import { SubtaskPermissions } from './SubtaskPermissions'
import { TaskOptions } from './TaskOptions'
function Member({
  agents,
  role,
  value,
  change,
}: {
  agents: Agent[]
  role: string
  value: string
  change: (id: string) => void
}) {
  const agent = agents.find((a) => a.agentId === value)
  return (
    <label className="core-member">
      <SpeakerAvatar speaker={value} size={38} interactive={false} />
      <span>
        <small>{role}</small>
        <select
          className="companion-picker"
          aria-label={role}
          value={value}
          onChange={(e) => change(e.target.value)}
        >
          {!agent && <option value="">请选择成员</option>}
          {agents.map((a) => (
            <option
              key={a.agentId}
              value={a.agentId}
              disabled={!available(a)}
              data-portrait={isCat(a) ? a.modelId.split('-').at(-2) : a.agentId}
              data-detail={available(a) ? a.modelId : catNote(a)}
            >
              {a.displayName ?? nameOf(a.agentId)}
            </option>
          ))}
        </select>
        <small title={agent?.modelId}>{agent?.modelId}</small>
      </span>
    </label>
  )
}

export function RolePicker({ plan }: { plan: TaskPlan }) {
  const { project, strategy, split, dual } = plan.projectPlan
  const { setAuthor, setCritic, options, primary, reviewers, secondary } = plan.membership
  const roles = {
    single: ['执行成员', ''],
    relay: ['初稿', '接力完善'],
    parallel_split: ['分工 A', '分工 B'],
    race: ['方案 A', '方案 B'],
    hybrid: ['接口设计 · 分工 A', '分工 B'],
    review_loop: ['开发', '独立审查'],
  }
  return (
    primary && (
      <div className="core-members">
        <Member
          role={project ? roles[strategy][0] : '执行成员'}
          agents={options}
          value={primary.agentId}
          change={(value) => {
            if (secondary?.agentId === value) setCritic(primary.agentId)
            setAuthor(value)
          }}
        />
        {dual && (
          <>
            {(!project || (!split && strategy !== 'race')) && <ArrowRight size={18} />}
            <Member
              role={project ? roles[strategy][1] : '独立审查'}
              agents={reviewers}
              value={ensureValue(secondary, 'secondary').agentId}
              change={setCritic}
            />
          </>
        )}
      </div>
    )
  )
}
export function MemberStrategyPicker({ plan }: { plan: TaskPlan }) {
  const { firstPage } = plan.input
  const { textOnly, smart, preference, setPreference, project, strategy, choose, exploring, hasTest } =
    plan.projectPlan
  const { tiers, setTiers, cats, tierFor, primary, team, peerChoices, warning, basis } = plan.membership
  return (
    <>
      {project && (
        <fieldset className="core-templates" aria-label="开发方式">
          {(
            (firstPage
              ? ['single', 'race', 'relay', 'review_loop']
              : ['race', 'relay', 'review_loop']) as Strategy[]
          ).map((id) => (
            <button type="button" aria-pressed={strategy === id} key={id} onClick={() => choose(id)}>
              <strong>{strategies[id][0]}</strong>
              <small>{strategies[id][1]}</small>
            </button>
          ))}
        </fieldset>
      )}
      {plan.membership.capNotice && <small>{plan.membership.capNotice}</small>}
      {warning || !primary ? (
        <small aria-live="polite" aria-atomic="true">
          {warning}
        </small>
      ) : (
        <div className="core-setup">
          {smart ? (
            <>
              <fieldset className="core-goals" aria-label="调度偏好">
                {Object.entries({
                  balanced: '均衡',
                  quality: '质量优先',
                  economy: '节省费用',
                  speed: '速度优先',
                }).map(([id, label]) => (
                  <button
                    type="button"
                    key={id}
                    aria-pressed={preference === id}
                    onClick={() => setPreference(id)}
                  >
                    {label}
                  </button>
                ))}
              </fieldset>
              {!textOnly && <WorkspaceSelector plan={plan} />}
              {!!cats.length && (
                <fieldset className="neko-tiers">
                  <legend>
                    哈基米 · Antigravity · 共享额度 {cats.find(available)?.health?.remaining ?? '—'}%
                  </legend>
                  {[...new Set(cats.map((a) => catSeat(a.agentId)))].map((seat) => {
                    const id = tierFor(seat)
                    return (
                      <label key={seat}>
                        {nameOf(`${seat}-medium`)}
                        <select
                          className="orca-input"
                          value={id}
                          onChange={(e) => {
                            const next = e.target.value
                            team.replace(id, next)
                            setTiers({ ...tiers, [seat]: next })
                          }}
                        >
                          {cats
                            .filter((a) => catSeat(a.agentId) === seat)
                            .map((a) => (
                              <option key={a.agentId} value={a.agentId} disabled={!available(a)}>
                                {levels[a.modelId.split('-').at(-1) as keyof typeof levels]} · {a.modelId}
                                {available(a) ? '' : '（不可用）'}
                              </option>
                            ))}
                        </select>
                      </label>
                    )
                  })}
                </fieldset>
              )}
              {team.panel}
              {!!peerChoices.length && <SubtaskPermissions plan={plan} />}
              {!textOnly && !exploring && <SmartFileScope plan={plan} />}
            </>
          ) : (
            <RolePicker plan={plan} />
          )}
          {!smart && (
            <small>
              {nameOf(primary.agentId)} · {basis}
              。可选仅表示符合当前任务条件，额度检查不能保证调用成功。失败时请到成员中心测试连接。
            </small>
          )}
          {project && <ProjectFileScope plan={plan} />}
          {hasTest && <AcceptanceCriteriaEditor plan={plan} />}
          {<TaskOptions plan={plan} />}
        </div>
      )}
      {cats.length > 0 && !cats.some(available) && (
        <div className="cat-availability" aria-live="polite" aria-atomic="true">
          <span className="avatar-stack">
            {cats.map((a) => (
              <SpeakerAvatar key={a.agentId} speaker={a.agentId} size={23} interactive={false} />
            ))}
          </span>
          <strong>猫猫</strong>
          <span>{catNote(cats[0])}</span>
        </div>
      )}
    </>
  )
}
