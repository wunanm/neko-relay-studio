import { createLibrary, defineComponent, Renderer } from '@openuidev/react-lang'
import { ClipboardCheck, ListChecks, PenLine } from 'lucide-react'
import { createContext, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { z } from 'zod'
import { type SummaryCard, summaryNames, summarySchema } from '../../../packages/protocol/readOnlyCards.mts'
import { loadRecord, saveRecord } from '../services/localHistory'
import { TaskSummaryCard } from '../shared/TaskCards'
import { ensureValue } from '../viewValues'
import type { Card, Interaction } from './ChatCards'

const Actions = createContext<Interaction | null>(null)
const captions = { single: '单选', multi: '多选', form: '填写需求', review: '终审核对' }
// Bind saved indices to one exact set and order of choices. Never persist
// the options or the user's free-form fields in the selection record.
async function choiceStamp(identity: string) {
  try {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity))
    return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
  } catch {
    return null
  }
}

function Controls({ type, title, items }: Card) {
  const { onDraft, review, busy, saved, scope } = ensureValue(useContext(Actions), 'Actions')
  const group = useId()
  const key = scope && (type === 'single' || type === 'multi') ? `neko:card:${scope}` : ''
  const identity = key ? JSON.stringify([type, title, items]) : ''
  const stamp = useMemo(() => (identity ? choiceStamp(identity) : null), [identity])
  const [selected, choose] = useState<number[]>([])
  const [reselect, promptAgain] = useState(false)
  const revision = useRef(0)
  useEffect(() => {
    const token = ++revision.current
    choose([])
    promptAgain(false)
    if (key && stamp)
      void Promise.all([loadRecord<{ stamp?: string; values: number[] }>(key), stamp])
        .then(([data, current]) => {
          if (revision.current !== token || !data || !Array.isArray(data.values) || !data.values.length)
            return
          const { values } = data
          if (
            !current ||
            data.stamp !== current ||
            (type === 'single' && values.length !== 1) ||
            new Set(values).size !== values.length ||
            values.some((i) => !Number.isInteger(i) || i < 0 || i >= items.length)
          ) {
            promptAgain(true)
            return
          }
          choose(values)
        })
        .catch(() => {})
    return () => {
      revision.current++
    }
  }, [key, stamp, type, items.length])
  function select(values: number[]) {
    revision.current++
    promptAgain(false)
    choose(values)
    if (key && stamp)
      void stamp
        .then((current) => (current ? saveRecord(key, { stamp: current, values }) : undefined))
        .catch(() => {})
  }
  const [fields, edit] = useState<string[]>([])
  const [error, warn] = useState('')
  const isForm = type === 'form'
  const ready = isForm ? items.every((_, i) => fields[i]?.trim()) : selected.length > 0
  const Icon = type === 'review' ? ClipboardCheck : isForm ? PenLine : ListChecks
  function fill() {
    const result = isForm
      ? items.map((name, i) => `${name}：${fields[i].trim()}`).join('\n')
      : items.filter((_, i) => selected.includes(i)).join('、')
    try {
      onDraft(`${title}：${isForm ? '\n' : ''}${result}`)
      warn('')
    } catch (e) {
      warn((e as Error).message)
    }
  }
  return (
    <section className="neko-interactive" data-kind={type} aria-label={title}>
      <div className="card-caption">
        <Icon size={15} />
        {captions[type]}
      </div>
      <strong>{title}</strong>
      {type === 'review' ? (
        <>
          <ul>
            {items.map((label) => (
              <li key={label}>{label}</li>
            ))}
          </ul>
          <small>AI 建议仅供核对，最终决定由你在编排页确认。</small>
          <button
            type="button"
            className="btn-orca btn-orca-primary"
            disabled={!review || busy}
            onClick={review}
          >
            {review ? '前往终审' : '当前任务不在终审阶段'}
          </button>
        </>
      ) : (
        <>
          {isForm && <small>请勿填写密码、密钥或其他敏感信息。</small>}
          <fieldset disabled={busy} aria-label={title}>
            {items.map((label, i) =>
              isForm ? (
                <label key={label}>
                  {label}
                  <input
                    type="text"
                    autoComplete="off"
                    maxLength={300}
                    value={fields[i] || ''}
                    onChange={(e) => {
                      const next = [...fields]
                      next[i] = e.target.value
                      edit(next)
                    }}
                  />
                </label>
              ) : (
                <label key={label} className={selected.includes(i) ? 'picked' : ''}>
                  <input
                    type={type === 'single' ? 'radio' : 'checkbox'}
                    name={group}
                    checked={selected.includes(i)}
                    onChange={(e) =>
                      select(
                        type === 'single'
                          ? [i]
                          : e.target.checked
                            ? [...selected, i]
                            : selected.filter((n) => n !== i)
                      )
                    }
                  />
                  {label}
                </label>
              )
            )}
          </fieldset>
          {reselect && <small role="status">选项已更新或来自旧版本，请重新选择。</small>}
          {error && <small role="alert">{error}</small>}
          {saved && (
            <small aria-live="polite" aria-atomic="true">
              {saved}
            </small>
          )}
          <button
            type="button"
            className="btn-orca btn-orca-primary"
            disabled={!ready || busy}
            onClick={fill}
          >
            填入草稿
          </button>
        </>
      )}
    </section>
  )
}

// Only a host-selected component name and a constant slot enter the language parser.
// Even quoted labels, line breaks and strings that look like source stay React text.
const names = { single: 'SingleChoice', multi: 'MultiChoice', form: 'ShortForm', review: 'ReviewLink' }
const SummaryData = createContext<SummaryCard | null>(null)
// OpenUI indexes components by schema identity. Each host widget needs its own schema.
const slot = () => z.object({ slot: z.literal(0) })
const summaries = { RoundResult: '方案对比', Diagnostics: '诊断建议', TaskSummary: '任务摘要' }
function ControlSlot({ type }: { type: Card['type'] }) {
  const value = useContext(Actions)
  return value?.card.type === type ? <Controls {...value.card} /> : null
}
function SummarySlot({ name }: { name: SummaryCard['kind'] }) {
  const value = useContext(SummaryData)
  return value?.kind === name ? <TaskSummaryCard card={value} /> : null
}
const library = createLibrary({
  components: [
    ...(Object.keys(names) as Card['type'][]).map((type) =>
      defineComponent({
        name: names[type],
        description: captions[type],
        props: slot(),
        component: () => <ControlSlot type={type} />,
      })
    ),
    ...summaryNames.map((name) =>
      defineComponent({
        name,
        description: summaries[name],
        props: slot(),
        component: () => <SummarySlot name={name} />,
      })
    ),
  ],
})
export function OpenSummary({ card, fallback }: { card: unknown; fallback: React.ReactNode }) {
  const checked = summarySchema.safeParse(card)
  const [failed, fail] = useState(false)
  if (failed || !checked.success) return <>{fallback}</>
  return (
    <SummaryData.Provider value={checked.data}>
      <Renderer
        library={library}
        response={`root = ${checked.data.kind}(0)`}
        isStreaming={false}
        onError={(errors) => {
          if (errors.length) fail(true)
        }}
      />
    </SummaryData.Provider>
  )
}
export default function OpenCard(input: Interaction) {
  const [failed, fail] = useState(false)
  const response = `root = ${names[input.card.type]}(0)`
  return (
    <Actions.Provider value={input}>
      {failed ? (
        <Controls {...input.card} />
      ) : (
        <Renderer
          library={library}
          response={response}
          isStreaming={false}
          onError={(errors) => {
            if (errors.length) fail(true)
          }}
        />
      )}
    </Actions.Provider>
  )
}
