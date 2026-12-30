import { useState } from 'react'
import { ReadOnlyCard } from '../components/ChatCards'
import { DecisionOptions } from '../shared/ConversationView'
import type { Message, Round } from './api'
import { Sheet } from './Members'

export function RoundResult({
  round,
  cards = false,
  find,
  name,
  locate,
  prepare,
  finished,
  end,
  bills,
}: {
  round: Round
  cards?: boolean
  find: (id: string) => Message | undefined
  name: (id: string) => string
  locate: (measure: Message) => void
  prepare: (id: string, text: string, root: string) => boolean
  finished?: Message
  end: () => void
  bills: () => void
}) {
  const [open, show] = useState(false),
    [answer, edit] = useState('')
  const goal = find(round.root),
    candidate = find(round.candidate ?? ''),
    feedback = find(round.feedback ?? '')
  const decision = round.kind === 'decision',
    retry = ['revision', 'stalled', 'manual', 'invalid', 'limit', 'unknown', 'failed'].includes(round.kind)
  const id = candidate?.sender ?? round.author ?? goal?.target
  const question = round.question?.prompt || '工友没有说明具体问题，请补充优先条件或结束本轮。'
  const context = continuation(round, decision, goal, candidate, feedback, question, answer)
  const options = decision ? (round.question?.options ?? []) : []
  const measures = <Measures round={round} options={options} />
  const label = decision ? '答复并继续' : candidate ? '交回原作者' : '补充要求'
  return (
    <div className="n-outcome">
      <RoundCost round={round} bills={bills} />
      {decision && (
        <>
          <p>{question}</p>
          {cards && options.length > 1 ? (
            <ReadOnlyCard
              card={{
                kind: 'RoundResult',
                title: '可选方案',
                items: options.map((text, i) => [String(i + 1), text].join('|')),
              }}
              fallback={
                <ul>
                  {options.map((option) => (
                    <li key={option}>{option}</li>
                  ))}
                </ul>
              }
            />
          ) : null}
          {measures}
          {!finished && options.length > 0 && (
            <div className="n-row n-decisions">
              {options.map((value) => (
                <button
                  type="button"
                  key={value}
                  className="n-btn"
                  onClick={() => {
                    edit(value)
                    show(true)
                  }}
                >
                  {value}
                </button>
              ))}
            </div>
          )}
        </>
      )}
      {feedback && (
        <button type="button" className="n-cut" onClick={() => locate(feedback)}>
          核对意见 · {feedback.text.replaceAll('**', '').slice(0, 80)}
        </button>
      )}
      {(decision || retry) && goal && id && !finished && (
        <div className="n-row">
          <button type="button" className="n-btn" onClick={() => show(true)}>
            {label}
          </button>
          <button type="button" onClick={end}>
            结束并留档
          </button>
        </div>
      )}
      {finished &&
        (finished.kind === 'resume' ? (
          <button type="button" onClick={() => locate(finished)}>
            已答复 · 查看后续
          </button>
        ) : (
          <small>{finished.text === '已采纳本轮候选稿。' ? '已采纳并留档' : '已结束并留档'}</small>
        ))}
      {open && id && (
        <Sheet title={`${label} · ${name(id)}`} close={() => show(false)}>
          <p className="n-hint">确认后放入输入框，仍需手动发送给{name(id)}。上轮授权已结束。</p>
          {decision && (
            <>
              <p>{question}</p>
              {measures}
              <DecisionOptions options={options} answer={answer} choose={edit} />{' '}
            </>
          )}
          <label>
            你的决定或修改要求
            <textarea
              className="n-answer"
              value={answer}
              onChange={(event) => edit(event.target.value)}
              rows={3}
              placeholder={decision ? '例如，保留原文并取消长度限制' : '可补充修改要求'}
            />
          </label>
          <details open>
            <summary>草稿预览 · {context.length} / 32000</summary>
            <div className="n-stream">{context}</div>
          </details>
          {context.length > 32000 && <p role="alert">材料超长，建议从候选稿转任务并选择参考资料。</p>}
          <button
            type="button"
            className="n-primary"
            disabled={context.length > 32000 || (decision && !answer.trim())}
            onClick={() => {
              prepare(id, context, round.root)
              show(false)
            }}
          >
            放入输入框
          </button>
        </Sheet>
      )}
    </div>
  )
}

function continuation(
  round: Round,
  decision: boolean,
  goal: Message | undefined,
  candidate: Message | undefined,
  feedback: Message | undefined,
  question: string,
  answer: string
) {
  const instruction = decision ? '请根据我的决定继续，交付完整正文。' : '请按核对意见修订，交付完整正文。'
  const context = [
    instruction,
    `原始目标\n${goal?.text}`,
    candidate && `待修改原稿\n${candidate.text}`,
    feedback && `独立核对意见\n${feedback.text}`,
    !decision && !feedback && `停止原因\n${round.reason}`,
    decision && round.question && `工友提问\n${question}`,
    round.maxChars && `原字符上限 ${round.maxChars}，如有冲突以我的最新决定为准。`,
    answer.trim() && `我的最新决定\n${answer.trim()}`,
  ]
    .filter(Boolean)
    .join('\n\n')

  return context
}
function Measures({ round, options }: { round: Round; options: string[] }) {
  // Options are model-authored, including on old notices. Show literal lengths
  // separately without interpreting the proposed choice or rewriting user input.
  const suggestions = new Set<string>()
  for (const value of options) {
    for (const match of value.matchAll(/「([^「」\r\n]+)」|“([^“”\r\n]+)”|"([^"\r\n]+)"/gu)) {
      const literal = match[1] ?? match[2] ?? match[3]
      if (!round.measured?.some((measure) => measure.value === literal)) suggestions.add(literal)
    }
  }
  const measures = (
    <>
      {round.measured?.map((measure) => (
        <small className="n-measure" key={measure.value}>
          本机计数 · 「{measure.value}」含标点共 {measure.count} 字符
        </small>
      ))}
      {[...suggestions].slice(0, 4).map((suggestion) => (
        <small className="n-measure" key={suggestion}>
          选项实测 · 「{suggestion}」共 {Array.from(suggestion).length} 字符
        </small>
      ))}
    </>
  )

  return measures
}
function RoundCost({ round, bills }: { round: Round; bills: () => void }) {
  return (
    <>
      {' '}
      <button type="button" className="n-round-cost" onClick={bills}>
        {round.continuation ? `含续写 · ${round.calls} 次合计` : '本轮'} {round.tokens.toLocaleString()} Token
        {round.missing > 0 && ` · ${round.missing} 笔缺用量`} · {round.seconds || '< 0.1'} 秒
        {round.reworks ? ` · 返工 ${round.reworks} 次` : ''} ·{' '}
        {round.unknown ? `金额未知 ${round.unknown} 笔` : `¥${round.micros / 1e6}`}
      </button>
      {round.continuation && (
        <small>
          其中续写{' '}
          {round.continuationTokens == null
            ? '用量待核对'
            : `${round.continuationTokens.toLocaleString()} Token`}{' '}
          · 耗时不含等待决定
        </small>
      )}
      {round.chars != null && (
        <small>
          本机计数 · 正文 {round.chars}
          {round.maxChars ? ` / ${round.maxChars}` : ''} 字符
          {round.format === 'line' ? ' · 单行' : round.format === 'json' ? ' · JSON' : ''}
          {round.cleaned ? ' · 已分离署名' : ''}
        </small>
      )}
    </>
  )
}
