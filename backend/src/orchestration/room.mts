import type { ChatBody, JobRecord, SqlStore } from '../contracts.mjs'
import { required, storedText } from '../required.mts'
import type { Channel } from './channels.mts'
import { consultationDeadline } from './consultationDeadline.mts'
import { consultationScope } from './conversationScope.mts'
import { memberRecord } from './drivers/memberRegistry.mts'
import { exploreProject } from './projectDiscussion.mts'
import { projectPrompt } from './projectProtocol.mts'
import { relayAdvice, relaySummaries } from './relaySummary.mts'
import { add, messageWriter } from './roomMessages.mts'
import { columns, fail, makePrompt, promptFor, readAttachments, validateSend } from './roomPrompt.mts'
import { invoke, reserve, settle } from './roomTurns.mts'
import type { Access, Activity, Bound, RelayPlan, RoomOwner, StoredMessage, Turn } from './roomTypes.mjs'

export { installRoom } from './channelSchema.mts'

export function roomLog(db: SqlStore, id: string | null) {
  return db.prepare(`SELECT ${columns} FROM core_room WHERE task_id=? ORDER BY seq`).all(id)
}

function validateMessageInput(input: ChatBody) {
  if (!input || typeof input !== 'object') fail(400, '消息无效。')
  if (typeof input.key !== 'string' || !/^[0-9a-f-]{36}$/i.test(input.key)) fail(400, '消息编号无效。')
}
export function createRoom(
  emit:
    | ((arg1: string, arg2: string[], arg3: Activity[], arg4: object | undefined, arg5: boolean) => void)
    | undefined = undefined
) {
  let owner: RoomOwner | undefined
  function changed(
    channelId: string,
    keys: string[] = [],
    chunk: object | undefined = undefined,
    invalidate = false
  ) {
    try {
      emit?.(channelId, keys, activity(channelId), chunk, invalidate)
    } catch {
      /* Notification failures cannot change a committed receipt. */
    }
  }
  const running = new Map<string, Turn>()
  const jobs = (id: string) => Array.from(running.values()).filter((j) => j.channelId === id)
  const activity = (id: string) =>
    jobs(id)
      .filter((j) => j.visible)
      .map(({ key, target, thread, seq, partial, started, relay, phase }) => ({
        key,
        target,
        thread,
        seq,
        partial: relay ? '' : partial,
        started,
        relay,
        phase,
      }))

  function abortRound(channelId: string, root: string) {
    for (const pending of jobs(channelId)) {
      if (pending.relay?.root !== root) continue
      pending.phase = 'stopping'
      pending.controller.abort()
    }
    changed(channelId)
  }
  function cancel(channelId: string, pending: Turn[], key: string, visible: boolean) {
    const job = pending.find((j) => j.key === key || j.relay?.root === key)
    if (!job || job.visible !== visible) return
    if (job.relay?.mode === 'roundtable') return abortRound(channelId, job.relay.root)
    job.phase = 'stopping'
    job.controller.abort()
    changed(channelId)
  }
  function activeMember(agent: Bound | undefined, model?: string) {
    if (
      !agent ||
      !memberRecord(agent).dispatchable ||
      agent.modelId !== model ||
      (agent.current && !agent.current())
    )
      fail(409, '成员或模型已变更，请刷新接入状态。')
    return agent
  }
  function readMessages(
    db: SqlStore,
    id: string | null,
    channelId: string,
    group: boolean,
    keys: string[] | undefined = undefined
  ) {
    const messages = (
      group
        ? db
            .prepare(
              'SELECT ' +
                columns +
                ",hidden AS collapsed FROM core_room WHERE channel_id=? AND peer='' " +
                (keys ? 'AND id IN (SELECT value FROM json_each(?)) ' : '') +
                'ORDER BY seq'
            )
            .all(...(keys ? [channelId, JSON.stringify(keys)] : [channelId]))
        : roomLog(db, id)
    ) as StoredMessage[]
    for (const m of messages)
      if (m.profile) {
        const {
          memberId,
          driverId,
          modelId,
          reasoningEffort,
          original,
          batch,
          delivery,
          libraryCount,
          exploration,
          roundtableStage,
        } = JSON.parse(storedText(m.profile))
        if (delivery) m.delivery = delivery
        if (batch) m.batch = batch
        if (original) m.original = original
        m.profile = {
          memberId,
          driverId,
          modelId,
          reasoningEffort,
          ...(libraryCount && { libraryCount }),
          ...(exploration && { exploration }),
          ...(roundtableStage && { roundtableStage }),
        }
      }

    return messages
  }
  function snapshotFor(db: SqlStore, id: string | null, channelId: string, group?: Channel) {
    const messages = readMessages(db, id, channelId, !!group)
    let advice: ReturnType<typeof relayAdvice> | undefined
    if (group) {
      const summaries = relaySummaries(db, channelId)
      if (group.learning !== undefined && group.learning >= 0)
        advice = relayAdvice(summaries, messages, group)
      for (const message of messages)
        if (message.kind === 'notice' && summaries.has(message.id)) message.relay = summaries.get(message.id)
    }
    const live = jobs(channelId).filter((j) => messages.some((m) => m.id === j.key))
    const active = live[0]?.key ?? null
    const replies = new Set(
      messages.filter((m) => m.kind === 'reply' || m.kind === 'notice').map((m) => m.quote)
    )
    for (const m of messages)
      if (m.target && !live.some((j) => j.key === m.id) && !replies.has(m.id)) m.unconfirmed = true
    return { taskId: id, messages, active, ...(group && { activity: activity(channelId), advice }) }
  }

  function withdraw(db: SqlStore, channelId: string, key: string, pending: Turn[]) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = db
        .prepare(
          "SELECT profile FROM core_room WHERE channel_id=? AND id=? AND peer='' AND sender='user' AND kind IN ('ask','note','handoff')"
        )
        .get(channelId, key)
      if (!row) fail(409, '仅能撤回自己的消息。')
      const batch = JSON.parse(storedText(row.profile ?? 'null'))?.batch
      const keys = batch
        ? db
            .prepare(
              "SELECT id FROM core_room WHERE channel_id=? AND sender='user' AND kind='ask' AND json_extract(profile,'$.batch')=?"
            )
            .all(channelId, batch)
            .map((item) => storedText(item.id))
        : [key]
      if (pending.some((job) => keys.includes(job.key) || (job.relay && keys.includes(job.relay.root))))
        fail(409, '请先停止正在进行的回复。')
      const mark = db.prepare(
        "UPDATE core_room SET kind='withdrawn',text='你撤回了一条消息',profile=NULL,quote=NULL,target=NULL WHERE channel_id=? AND id=?"
      )
      for (const id of keys) mark.run(channelId, id)
      db.exec('COMMIT')
      changed(channelId, keys, undefined, true)
      return keys
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }
  return {
    abortRound,
    revokeExploration(id: string) {
      for (const pending of jobs(id)) {
        if (!pending.exploring) continue
        pending.phase = 'stopping'
        pending.controller.abort()
        changed(id)
      }
    },
    recover(db: SqlStore, lease: RoomOwner) {
      owner = lease
      const interrupted = db.prepare('SELECT * FROM channel_rounds').all() as {
        owner: number
        lease: string
        result: string
        channel_id: string
        root: string
        limit_calls: number
      }[]
      for (const row of interrupted) {
        if (lease.active(row.owner, row.lease)) continue
        const result = JSON.parse(row.result)
        if (result.kind === 'incomplete') result.kind = 'failed'
        this.endRelay(db, row.channel_id, {
          root: row.root,
          limit: row.limit_calls,
          result,
          stop:
            result.mode === 'roundtable'
              ? '上次圆桌意外中断，已保留记录，不会自动重发'
              : '上次接力意外中断，已保留记录。请核对用量后决定是否继续',
        })
      }
    },
    endRelay(
      db: SqlStore,
      id: string,
      grant: {
        root: string
        result: { candidate: string | null; mode?: string }
        stop: unknown
        limit: number
      }
    ) {
      const rows = db
        .prepare(
          "SELECT invocation_id FROM core_ledger WHERE json_extract(snapshot,'$.context.relay')=? AND json_extract(snapshot,'$.channelId')=? ORDER BY rowid"
        )
        .all(grant.root, id)
      db.exec('BEGIN IMMEDIATE')
      try {
        if (
          !db.prepare('DELETE FROM channel_rounds WHERE root=? AND channel_id=?').run(grant.root, id).changes
        ) {
          db.exec('COMMIT')
          return
        }
        const last = rows.at(-1)
        if (last)
          db.prepare(
            "UPDATE core_ledger SET snapshot=json_set(snapshot,'$.relayResult',json(?)) WHERE invocation_id=?"
          ).run(JSON.stringify({ ...grant.result, reason: grant.stop }), last.invocation_id)
        add(
          db,
          null,
          {
            key: `${grant.root}-end`,
            peer: '',
            thread: null,
            sender: 'system',
            target: null,
            kind: 'notice',
            quote: grant.result.candidate,
            text:
              (grant.result.mode === 'roundtable' ? '只读圆桌已结束 · ' : '只读接力已结束 · ') +
              rows.length +
              '/' +
              grant.limit +
              ' 次 · ' +
              (grant.stop || '未收到完整回复') +
              '。已恢复请求批准。',
          },
          id,
          null
        )
        db.exec('COMMIT')
        changed(id, [`${grant.root}-end`, ...rows.map((row) => storedText(row.invocation_id).slice(5))])
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    },
    snapshotFor,
    changed,
    executionContext(db: SqlStore, channelId: string, keys: string[]) {
      const records = readMessages(db, null, channelId, true, keys)
      // A partial query cannot infer that an earlier send completed from
      // just the requested rows. Match the same receipts as a room restore.
      const asks = records.filter(
        (row) => row.kind === 'ask' && row.target && running.get(row.id)?.channelId !== channelId
      )
      if (asks.length) {
        const confirmed = db
          .prepare(`SELECT DISTINCT quote FROM core_room
        WHERE channel_id=? AND peer='' AND kind IN ('reply','notice')
        AND quote IN (SELECT value FROM json_each(?))`)
          .all(channelId, JSON.stringify(asks.map((row) => row.id)))
        const settled = new Set(confirmed.map((row) => row.quote))
        for (const row of asks) if (!settled.has(row.id)) row.unconfirmed = true
      }
      return records
    },
    patch(db: SqlStore, channelId: string, keys: string[]) {
      const rows = readMessages(db, null, channelId, true, keys)
      if (rows.some((entry) => entry.kind === 'notice' && entry.id.endsWith('-end'))) {
        const summaries = relaySummaries(db, channelId)
        for (const entry of rows) if (summaries.has(entry.id)) entry.relay = summaries.get(entry.id)
      }
      return rows
    },
    relays: () =>
      Array.from(running.values()).flatMap((j) =>
        j.visible && j.relay ? [{ channelId: j.channelId, target: j.target, relay: j.relay }] : []
      ),
    activity,
    busyIn: (id: string) => jobs(id).length > 0,
    busy: () => running.size > 0,
    close() {
      for (const job of running.values()) job.controller.abort()
    },
    async request(
      db: SqlStore,
      task: JobRecord | undefined,
      input: ChatBody | undefined,
      agents: Bound[],
      allowCards: boolean,
      group?: Channel,
      bound?: Bound,
      grant?: RelayPlan,
      access?: Access
    ) {
      if (!group && input !== undefined) fail(410, '旧工友群已归档。')
      const id = task?.id ?? null
      const channelId =
        group?.id ??
        storedText(
          required(db.prepare('SELECT channel_id FROM channel_tasks WHERE task_id=?').get(id), 'get')
            .channel_id
        )
      const save = messageWriter({ db, input, group, grant, channelId, bound, id, access, owner })
      const snapshot = () =>
        input?.incremental === true || grant ? {} : snapshotFor(db, id, channelId, group)
      if (input === undefined) return snapshot()
      if (!group) fail(410, '旧工友群已归档。')
      validateMessageInput(input)
      const { key, peer = '', thread = null, target = null, quote = null } = input

      const pending = jobs(channelId)
      if (input.action === 'cancel') {
        cancel(channelId, pending, key, !!group)
        return snapshot()
      }
      if (input.action === 'withdraw') {
        const withdrawn = withdraw(db, channelId, key, pending)
        return { ...snapshot(), withdrawn }
      }
      const message = validateSend(db, input, group, grant, pending)
      const agent = target ? activeMember(bound, input.modelId) : undefined
      const material = promptFor(db, task, { ...input, message }, group, agent)
      const entry = outgoingMessage(input, group, grant, message)
      if (!target) {
        save(entry)
        changed(channelId, [key])
        return snapshot()
      }
      if (!agent) fail(409, '成员已变更')
      if (agent.library) {
        Object.assign(material, { library: agent.library.text })
        entry.text += `\n〔资料库 · ${agent.library.count} 份〕`
      }
      const picture = readAttachments(input, agent, material, entry)
      const { spec, prompt } = makePrompt({
        input,
        agent,
        group,
        grant,
        target,
        peer,
        quote,
        message,
        allowCards,
        material,
        db,
        channelId,
        picture,
      })
      const scope = consultationScope({
        input,
        group,
        agent,
        target,
        channelId,
        material,
        spec,
        grant,
        access,
        picture,
        prompt,
      })
      const finish = reserve({
        input,
        agent,
        group,
        grant,
        target,
        peer,
        material,
        db,
        channelId,
        picture,
        id,
        prompt: access ? projectPrompt(prompt, []) : prompt,
        key,
        save,
        entry,
      })
      const controller = new AbortController()
      const turn: Turn = {
        phase: 'preparing',
        exploring: !!access,
        batch: input.batch,
        relay: grant
          ? {
              root: grant.root,
              mode: grant.mode,
              stage: grant.stage,
              index: grant.index,
              limit: grant.limit,
              members: grant.members,
              reviewer: grant.result.reviewer,
              reviewing: grant.reviewing,
              repairing: !!grant.repair,
            }
          : undefined,
        key,
        channelId,
        controller,
        visible: !!group,
        target,
        thread,
        seq: 0,
        partial: '',
        started: Date.now(),
      }
      running.set(key, turn)
      changed(channelId, [key])
      const deadline = consultationDeadline(controller.signal)
      const { signal, progress } = deadline
      try {
        const dispatch = (body: string, protocol?: object) =>
          invoke({
            changed,
            signal,
            progress,
            agent,
            agents,
            bound,
            group,
            picture,
            turn,
            channelId,
            prompt: body,
            scope,
            protocol,
            access,
          })
        const result = access
          ? await exploreProject({
              access,
              question: prompt,
              agent,
              db,
              turn,
              deadline,
              initial: finish,
              dispatch,
              changed,
            })
          : await dispatch(prompt)
        settle({
          signal,
          timing: deadline.snapshot(),
          result,
          grant,
          target,
          key,
          db,
          save,
          finish: access ? () => {} : finish,
          peer,
          thread,
          spec,
        })
      } finally {
        deadline.dispose()
        running.delete(key)
        changed(channelId, [
          key,
          `${key}-reply`,
          ...(input.resolveRound ? [`${input.resolveRound}-end`] : []),
        ])
      }
      return snapshot()
    },
  }
}

function outgoingMessage(
  input: ChatBody,
  group: { id?: string } | undefined,
  grant: RelayPlan | undefined,
  message: string
) {
  const { key, peer = '', thread = null, target = null, quote = null } = input
  const entry = {
    key,
    peer,
    thread,
    target,
    quote,
    text: message,
    sender: grant?.from ?? 'user',
    kind: grant?.from ? 'relay' : target ? (input.handoff && quote ? 'handoff' : 'ask') : 'note',
  }
  if ((input.attachment != null || input.attachments != null) && (!group || !target || grant))
    fail(400, '附件需要指定收件人，不能自动转交给下一位工友。')

  return entry
}
