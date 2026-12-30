import { useMemo } from 'react'
import { useCommittedCallback } from '../services/useCommittedCallback'
import { directory } from './selectRoute'
import type { Chat } from './useChat'

export function appendAnswer(text: string, answer: string) {
  if (`\n${text}\n`.includes(`\n${answer}\n`)) throw Error('答案已在草稿中。')
  const next = [text, answer].filter(Boolean).join('\n')
  if (next.length > 32000) throw Error('草稿超过 32000 字，请先缩短内容。')
  return next
}

// Only event handlers need access to the latest composer state. Renderers
// subscribe to the room and roster and never hold a draft snapshot.
export function useStreamModel(chat: Chat) {
  const {
    messages,
    thread,
    log,
    height,
    follow,
    pending,
    room,
    direct,
    channel,
    byId,
    running,
    hit,
    ended,
    active,
    cards,
    sentFiles,
    online,
    pane,
    replies,
    people,
  } = chat
  const roster = useMemo(() => directory(people), [people])
  const at = useCommittedCallback(chat.at)
  const manage = useCommittedCallback(chat.manage)
  const topic = useCommittedCallback(chat.topic)
  const pick = useCommittedCallback(chat.pick)
  const warn = useCommittedCallback(chat.warn)
  const locate = useCommittedCallback(chat.locate)
  const reply = useCommittedCallback(chat.reply)
  const endRound = useCommittedCallback(chat.endRound)
  const promote = useCommittedCallback(chat.promote)
  const prepare = useCommittedCallback(chat.prepare)
  const task = useCommittedCallback(chat.task)
  const bill = useCommittedCallback(chat.bill)
  const postMessage = useCommittedCallback(chat.postMessage)
  const rememberFile = useCommittedCallback(chat.rememberFile)
  const pin = useCommittedCallback(chat.pin)
  const openDrawer = useCommittedCallback(chat.openDrawer)
  const stop = useCommittedCallback(chat.stop)
  const addAnswer = useCommittedCallback((answer: string) => {
    chat.change({ ...chat.draft, text: appendAnswer(chat.draft.text, answer) })
  })
  const stableActions = useMemo(
    () => ({
      at,
      manage,
      topic,
      pick,
      warn,
      locate,
      reply,
      endRound,
      promote,
      prepare,
      task,
      bill,
      postMessage,
      rememberFile,
      pin,
      openDrawer,
      stop,
      addAnswer,
    }),
    [
      at,
      manage,
      topic,
      pick,
      warn,
      locate,
      reply,
      endRound,
      promote,
      prepare,
      task,
      bill,
      postMessage,
      rememberFile,
      pin,
      openDrawer,
      stop,
      addAnswer,
    ]
  )
  return useMemo(
    () => ({
      messages,
      thread,
      log,
      height,
      follow,
      pending,
      room,
      direct,
      channel,
      byId,
      running,
      hit,
      ended,
      active,
      cards,
      sentFiles,
      online,
      pane,
      replies,
      ...roster,
      ...stableActions,
    }),
    [
      messages,
      thread,
      log,
      height,
      follow,
      pending,
      room,
      direct,
      channel,
      byId,
      running,
      hit,
      ended,
      active,
      cards,
      sentFiles,
      online,
      pane,
      replies,
      roster,
      stableActions,
    ]
  )
}
export type StreamModel = ReturnType<typeof useStreamModel>
