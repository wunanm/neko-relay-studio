import { useMemo } from 'react'
import { createPortal } from 'react-dom'
import { ContextWindowPopover } from '../components/ContextWindowPopover'
import type { CoreView } from '../components/CoreDesk'
import type { Selection } from '../components/Library'
import { DEFAULT_MODEL_CATALOG, type ModelCatalog } from '../types/relay'
import { detail } from './api'
import type { Chat } from './useChat'
import { effectiveHistory, historyBudget, receiptSummary, workspacePayload } from './workspaceEstimate'

type Props = { chat: Chat; view: CoreView; selected: Selection['selected']; catalog?: ModelCatalog }

export function WorkspaceContext({ chat, view, selected, catalog = DEFAULT_MODEL_CATALOG }: Props) {
  const { routeChoice, room, target, draft, thread, direct, groupHistory, fresh, files, materials } = chat
  const messages = room?.messages
  const text = chat.first ? chat.typed.rest : draft.text
  const budget = historyBudget(routeChoice?.contextWindow, text, files)
  const history = useMemo(
    () =>
      effectiveHistory(messages ?? [], {
        thread,
        budget,
        direct,
        groupHistory,
        fresh: fresh && !draft.quote && !draft.taskId,
        quote: draft.quote,
      }),
    [messages, thread, direct, groupHistory, fresh, draft.quote, draft.taskId, budget]
  )
  const library =
    materials && !chat.invalidMaterials ? selected.filter((row) => materials.ids.includes(row.id)) : []
  const imagesCount =
    files.filter((file) => file.image).length +
    (routeChoice?.image ? library.reduce((count, row) => count + row.pics.length, 0) : 0)
  const receipts = room?.receipts
  const report = useMemo(
    () => receiptSummary(receipts ?? [], routeChoice, target, imagesCount > 0),
    [receipts, routeChoice, target, imagesCount]
  )
  if (
    !chat.contextSlot ||
    !target ||
    !routeChoice ||
    !room ||
    chat.stale ||
    chat.dirty ||
    chat.invalidMaterials ||
    chat.addressError
  )
    return null
  const attached = draft.taskId === view.task.id && draft.contextAt === view.task.updatedAt
  const payload = workspacePayload(history, text, attached ? view.task : undefined, files)
  const worker = `${chat.name(target)} · ${detail(routeChoice)}`
  // The task pane owns the selected library items. Only the trigger moves into its composer.
  return createPortal(
    <ContextWindowPopover
      catalog={catalog}
      model={routeChoice.modelId}
      agent={routeChoice.agentId}
      worker={worker}
      limited={!!(chat.multiple || chat.auto || chat.exploration)}
      payload={payload}
      draft={text}
      files={files.filter((file) => file.text).map((file) => file.name)}
      imagesCount={imagesCount}
      libraryItems={library}
      lastModelUsage={report.latest}
      members={report.members}
    />,
    chat.contextSlot
  )
}
