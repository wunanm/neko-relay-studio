import { useState } from 'react'
import { Sheet } from './Members'
import type { Round, Message } from './api'

export function RoundResult({
  round: r,
  find,
  name,
  locate,
  prepare,
  finished,
  end,
  bills,
}: {
  round: Round
  find: (id: string) => Message | undefined
  name: (id: string) => string
  locate: (m: Message) => void
  prepare: (id: string, text: string, root: string) => boolean
  finished?: Message
  end: () => void
  bills: () => void
}) {
  const [open, show] = useState(false),
    [answer, edit] = useState('')
  const goal = find(r.root),
    candidate = find(r.candidate ?? ''),
    feedback = find(r.feedback ?? '')
  const decision = r.kind === 'decision',
    retry = ['revision', 'stalled', 'manual', 'invalid', 'limit', 'unknown', 'failed'].includes(r.kind)
  const id = candidate?.sender ?? r.author ?? goal?.target
  const question = r.question?.prompt || '工友没有说明具体问题，请补充优先条件或结束本轮。'
  const instruction = decision ? '请根据我的决定继续，交付完整正文。' : '请按核对意见修订，交付完整正文。'
  const context = [
    instruction,
    '原始目标\n' + goal?.text,
    candidate && '待修改原稿\n' + candidate.text,
    feedback && '独立核对意见\n' + feedback.text,
    !decision && !feedback && '停止原因\n' + r.reason,
    decision && r.question && '工友提问\n' + question,
    r.maxChars && '原字符上限 ' + r.maxChars + '，如有冲突以我的最新决定为准。',
    answer.trim() && '我的最新决定\n' + answer.trim(),
  ]
    .filter(Boolean)
    .join('\n\n')
  const options = decision ? (r.question?.options ?? []) : []
  // Options are model-authored, including on old notices. Show literal lengths
  // separately without interpreting the proposed choice or rewriting user input.
  const suggestions = new Set<string>()
  for (const value of options) {
    for (const match of value.matchAll(/「([^「」\r\n]+)」|“([^“”\r\n]+)”|"([^"\r\n]+)"/gu)) {
      const literal = match[1] ?? match[2] ?? match[3]
      if (!r.measured?.some((m) => m.value === literal)) suggestions.add(literal)
    }
  }
  const measures = (
    <>
      {r.measured?.map((m) => (
        <small className="n-measure" key={m.value}>
          本机计数 · 「{m.value}」含标点共 {m.count} 字符
        </small>
      ))}
      {[...suggestions].slice(0, 4).map((s) => (
        <small className="n-measure" key={s}>
          选项实测 · 「{s}」共 {Array.from(s).length} 字符
        </small>
      ))}
    </>
  )
  const label = decision ? '答复并继续' : candidate ? '交回原作者' : '补充要求'
  return (
    <div className="n-outcome">
      <button className="n-round-cost" onClick={bills}>
        {r.continuation ? '含续写 · ' + r.calls + ' 次合计' : '本轮'} {r.tokens.toLocaleString()} Token
        {r.missing > 0 && ' · ' + r.missing + ' 笔缺用量'} · {r.seconds || '< 0.1'} 秒
        {r.reworks ? ' · 返工 ' + r.reworks + ' 次' : ''} ·{' '}
        {r.unknown ? '金额未知 ' + r.unknown + ' 笔' : '¥' + r.micros / 1e6}
      </button>
      {r.continuation && (
        <small>
          其中续写{' '}
          {r.continuationTokens == null ? '用量待核对' : r.continuationTokens.toLocaleString() + ' Token'} ·
          耗时不含等待决定
        </small>
      )}
      {r.chars != null && (
        <small>
          本机计数 · 正文 {r.chars}
          {r.maxChars ? ' / ' + r.maxChars : ''} 字符
          {r.format === 'line' ? ' · 单行' : r.format === 'json' ? ' · JSON' : ''}
          {r.cleaned ? ' · 已分离署名' : ''}
        </small>
      )}
      {decision && (
        <>
          <p>{question}</p>
          {measures}
          {!finished && options.length > 0 && (
            <div className="n-row n-decisions">
              {options.map((value) => (
                <button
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
        <button className="n-cut" onClick={() => locate(feedback)}>
          核对意见 · {feedback.text.replaceAll('**', '').slice(0, 80)}
        </button>
      )}
      {(decision || retry) && goal && id && !finished && (
        <div className="n-row">
          <button className="n-btn" onClick={() => show(true)}>
            {label}
          </button>
          <button onClick={end}>结束并留档</button>
        </div>
      )}
      {finished &&
        (finished.kind === 'resume' ? (
          <button onClick={() => locate(finished)}>已答复 · 查看后续</button>
        ) : (
          <small>{finished.text === '已采纳本轮候选稿。' ? '已采纳并留档' : '已结束并留档'}</small>
        ))}
      {open && id && (
        <Sheet title={label + ' · ' + name(id)} close={() => show(false)}>
          <p className="n-hint">确认后放入输入框，仍需手动发送给{name(id)}。上轮授权已结束。</p>
          {decision && (
            <>
              <p>{question}</p>
              {measures}
              <div className="n-row n-decisions">
                {options.map((value) => (
                  <button
                    className="n-btn"
                    aria-pressed={answer === value}
                    key={value}
                    onClick={() => edit(value)}
                  >
                    {value}
                  </button>
                ))}
              </div>
            </>
          )}
          <label>
            你的决定或修改要求
            <textarea
              className="n-answer"
              value={answer}
              onChange={(e) => edit(e.target.value)}
              rows={3}
              placeholder={decision ? '例如，保留原文并取消长度限制' : '可补充修改要求'}
            />
          </label>
          <details open>
            <summary>草稿预览 · {context.length} / 4000</summary>
            <div className="n-stream">{context}</div>
          </details>
          {context.length > 4000 && <p role="alert">材料超长，建议从候选稿转任务并选择参考资料。</p>}
          <button
            className="n-primary"
            disabled={context.length > 4000 || (decision && !answer.trim())}
            onClick={() => {
              prepare(id, context, r.root)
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
