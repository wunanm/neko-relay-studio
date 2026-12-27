import { createStore } from '../shared/store'
import type { Channel, Guide, Person } from './api'

type Session = {
  id: string
  stored: Channel[]
  people: Person[]
  guides: Guide[]
}

// Seats and preferences belong to the same channel revision.
export function channelSessionStore(id: string) {
  const store = createStore<Session>({ id, stored: [], people: [], guides: [] })
  return {
    read: store.read,
    subscribe: store.subscribe,
    select: store.setter('id'),
    list: store.setter('stored'),
    team: store.setter('people'),
    setGuides: store.setter('guides'),
  }
}
