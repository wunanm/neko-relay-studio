import type { Channel } from './api'
import { channels } from './api'
import type { Grant } from './RelayGrantSheet'

// Changes to unrelated members do not invalidate a grant. Never authorize a new
// member or a changed model. Keep the independent reviewer separate from the author.
export function adaptGrant(
  saved: Grant | null | undefined,
  revision: number,
  target: string | undefined,
  eligible: Channel['members']
) {
  if (!saved || !target || !saved.members.some((member) => member.id === target)) return
  const members = saved.members.filter((member) =>
    eligible.some((current) => current.id === member.id && current.key === member.key)
  )
  if (members.length < 2 || !members.some((member) => member.id === target)) return
  if (saved.reviewer && !members.some((member) => member.id === saved.reviewer)) return
  const reviewer = saved.reviewer === target ? saved.first : saved.reviewer
  if (reviewer && (!members.some((member) => member.id === reviewer) || reviewer === target)) return
  return { ...saved, revision, first: target, reviewer, members }
}
export function usePreferences(
  roomChannel: Channel,
  target: string | undefined,
  eligible: Channel['members'],
  canRelay: boolean,
  grant: Grant | undefined,
  approve: (grant?: Grant) => void,
  reduce: (key: string) => void,
  warn: (error: string) => void,
  update: (channel: Channel) => void
) {
  const prefs = roomChannel.preferences
  const history = prefs?.history ?? !prefs?.prior
  const saved = adaptGrant(prefs?.relay, roomChannel.revision, target, eligible)
  const previous = adaptGrant(prefs?.preset, roomChannel.revision, target, eligible)
  const oneShot = grant?.revision === roomChannel.revision && grant.first === target ? grant : undefined
  const auto = canRelay ? (oneShot ?? saved) : undefined
  async function write(action: 'history' | 'preset' | 'relay', value: unknown) {
    try {
      const response = await channels.preferences(roomChannel.id, { action, value })
      update(response.channel)
    } catch (error) {
      warn((error as Error).message)
    }
  }
  function apply(settings?: Grant, persist = false) {
    if (settings && !persist) void write('preset', settings)
    else void write('relay', settings ?? null)
    approve(settings)
    reduce('')
  }
  return { saved, previous, auto, apply, history, toggleHistory: () => write('history', !history) }
}
