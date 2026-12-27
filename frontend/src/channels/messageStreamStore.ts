import type { Activity, Message, Room } from './api'
import { createReplyBuffer, sameProgress } from './replyBuffer'
import { createStore } from '../shared/store'

function indexMessages(messages: Message[]) {
  const byId = new Map<string, Message>()
  const results = new Map<string, NonNullable<Message['relay']>>()
  const ended = new Map<string, Message>()
  for (const message of messages) {
    byId.set(message.id, message)
    if (message.relay?.candidate) results.set(message.relay.candidate, message.relay)
    if (message.quote && message.sender === 'user' && ['closed', 'resume'].includes(message.kind))
      ended.set(message.quote, message)
  }
  return { messages, byId, results, ended }
}
type Snapshot = ReturnType<typeof indexMessages> & { room?: Room; live: Activity[] }

export function messageStreamStore() {
  const snapshot = createStore<Snapshot>({ ...indexMessages([]), live: [] })
  const streamingChunks = createReplyBuffer()
  function accept(room: Room) {
    const live = room.activity ?? []
    streamingChunks.update(live)
    snapshot.update((previous) => {
      const last = previous.room
      if (
        last &&
        last.messages === room.messages &&
        last.receipts === room.receipts &&
        last.channel === room.channel &&
        last.advice === room.advice &&
        sameProgress(last.activity, live)
      )
        return previous
      const index = room.messages === previous.messages ? previous : indexMessages(room.messages)
      return { ...index, room, live }
    })
  }
  return { subscribe: snapshot.subscribe, read: snapshot.read, accept, streamingChunks }
}
