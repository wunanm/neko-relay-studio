import type { TableSubmission } from './collaboration'
import { useRef } from 'react'
import { channels } from './api'
import type { Draft } from './drafts'
import type { Delivery } from './useChat'
export function useDelivery({
  channel: roomChannel,
  disabled,
  draft,
  first,
  typed,
  setFresh,
  multiple,
  follow,
  warn,
  pick,
  wait,
  thread,
  clearDraft,
  approve,
  reduce,
  attach,
  fresh,
  cards,
  files,
  rememberFile,
  postMessage,
  name,
  target,
  auto,
  base,
  low,
  accept,
  recoverDraft,
  groupHistory,
  tableReady,
  exploration,
  materials,
  allowRead,
}: Delivery) {
  const locks = useRef(new Set<Draft>())
  const context = {
    libraryIds: materials?.ids,
    taskId: materials?.id ?? draft.taskId,
    contextAt: materials?.updatedAt ?? draft.contextAt,
    context: !!draft.taskId,
  }
  async function sendBatch(batchId: string, message: string) {
    const batch = typed.recipients.map((seat) => ({ key: crypto.randomUUID(), seat }))
    locks.current.add(draft)
    follow.current = true
    warn('')
    pick(false)
    wait((old) => [
      ...old,
      ...batch.map(({ key, seat }) => ({
        key,
        thread,
        target: seat.id,
        batch: batchId,
        text: message,
        started: Date.now(),
      })),
    ])
    clearDraft()
    approve(undefined)
    reduce('')
    attach(undefined)
    try {
      const outcomes = await Promise.allSettled(
        batch.map(async ({ key, seat }) => {
          try {
            rememberFile(key, files)
            await postMessage({
              revision: roomChannel.revision,
              key,
              target: seat.id,
              batch: batchId,
              optionKey: seat.key,
              message,
              groupHistory,
              fresh: fresh && !draft.quote && !draft.taskId,
              thread: thread || undefined,
              quote: draft.quote,
              cards,
              attachments: files.length ? files : undefined,
            })
          } finally {
            wait((old) => old.filter((item) => item.key !== key))
          }
        })
      )
      const failures = outcomes.flatMap((outcome, position) =>
        outcome.status === 'rejected' ? [`${name(batch[position].seat.id)} · ${outcome.reason.message}`] : []
      )
      if (failures.length) warn(`${failures.join(' / ')}，请核对账本，未自动重发`)
    } finally {
      locks.current.delete(draft)
    }
  }
  async function sendRequest(table?: TableSubmission) {
    if ((table ? !tableReady : disabled) || locks.current.has(draft)) return
    const key = crypto.randomUUID()
    const message = table?.message ?? (first ? typed.rest : draft.text)
    const tableLead = table?.relay.members[0]
    if (table && !tableLead) return
    allowRead(false)
    materials?.consume()
    setFresh(false)
    if (multiple && !table) return sendBatch(key, message)
    follow.current = true
    locks.current.add(draft)
    wait((old) => [
      ...old,
      {
        key,
        thread,
        target: tableLead?.id ?? target,
        text: table?.message ?? draft.text,
        started: Date.now(),
        relay: table
          ? {
              mode: 'roundtable',
              stage: 'blind',
              root: key,
              index: 1,
              limit: table.relay.limit,
              members: table.relay.members.map((seat) => seat.id),
            }
          : auto
            ? {
                root: key,
                index: 1,
                limit: auto.limit,
                members: auto.members.map((member) => member.id),
                reviewer: auto.reviewer,
              }
            : undefined,
      },
    ])
    pick(false)
    warn('')
    clearDraft()
    approve(undefined)
    reduce('')
    attach(undefined)
    try {
      if (table && tableLead) {
        await postMessage({
          key,
          revision: roomChannel.revision,
          target: tableLead.id,
          optionKey: tableLead.key,
          message,
          groupHistory: false,
          relay: table.relay,
        })
        return
      }
      rememberFile(key, files)
      await postMessage({
        ...(exploration && { explore: { binding: exploration } }),
        ...(auto && {
          relay: {
            extended: auto.extended,
            format: auto.format,
            limit: auto.limit,
            members: auto.members,
            reviewer: auto.reviewer,
            maxChars: auto.maxChars,
            reworks: auto.reworks,
            compact: auto.compact,
          },
        }),
        revision: roomChannel.revision,
        key,
        target,
        optionKey: base?.key,
        quickKey: low?.key,
        attachments: files.length ? files : undefined,
        message,
        groupHistory,
        fresh: fresh && !draft.quote && !draft.taskId,
        thread: thread || undefined,
        quote: draft.quote,
        handoff: draft.handoff,
        resolveRound: draft.resolveRound,
        cards: exploration ? undefined : cards,
        ...context,
      })
    } catch (event) {
      let stored = false
      try {
        const data = await channels.room(roomChannel.id)
        stored = data.messages.some((member) => member.id === key)

        accept(data)
      } catch {}
      if (!stored) recoverDraft()
      warn(`${(event as Error).message} · 未自动重发`)
    } finally {
      locks.current.delete(draft)
      wait((old) => old.filter((item) => item.key !== key))
    }
  }
  return { send: () => sendRequest(), startTable: (table: TableSubmission) => sendRequest(table) }
}
