import { randomUUID } from 'node:crypto';
import { normalizeRelativePath } from './handoffBuilder.mjs';

const roles = {
  plan: '拆解', consult: '实现建议', advise: '成员建议', challenge: '交叉评议',
  resolve: '方案决议', build: '实现', review: '审查', delivery: '赛道交付', chat: '单聊'
};

// The model cannot choose routing fields, paths outside the workspace, or the event name.
/**
 * @param {{emit:(data:object)=>void, taskId:string, laneId?:string, model:string,
 *   phase:string, signal?:AbortSignal, streamId?:string}} options
 */
export function openStream({ emit, taskId, laneId, model, phase, signal, streamId = randomUUID() }) {
  const meta = { streamId, taskId, laneId, actor: roles[phase], model, phase };
  let seq = 0, closed = false, size = 0, summary = 0, cards = 0;
  const send = (type, data = {}) => {
    if (!closed && (!signal?.aborted || type === 'stream_end'))
      emit?.({ ...meta, seq: ++seq, type, ...data });
  };
  send('stream_start');
  function delta(event) {
    if (!event || closed || signal?.aborted) return;
    const { type, textDelta, summaryDelta, action, additions, deletions } = event;
    if (type === 'message_delta' && typeof textDelta === 'string') {
      const text = textDelta.slice(0, (phase === 'chat' ? 32000 : 64000) - size);
      if (text) {
        size += text.length;
        send(type, { textDelta: text });
      }
    } else if (type === 'reasoning_delta' && typeof summaryDelta === 'string') {
      const text = summaryDelta.slice(0, 2000 - summary);
      summary += text.length;
      if (text) send(type, { summaryDelta: text });
    } else if (type === 'artifact_touch' && cards < 64 && ['command','create','edit'].includes(action)) {
      let path;
      try {
        path = action === 'command' ? '终端命令' : normalizeRelativePath(event.path);
      } catch { return; }
      if (path.length > 512) return;
      cards++;
      const counts = {};
      for (const [k,v] of Object.entries({ additions, deletions }))
        if (Number.isSafeInteger(v) && v >= 0) counts[k] = v;
      send(type, { path, action, ...counts });
    }
  }
  return {
    delta,
    finish(text) {
      if (!size && text) delta({ type: 'message_delta', textDelta: text });
      send('stream_end', { status: 'completed' });
      closed = true;
    },
    fail() {
      send('stream_end', { status: signal?.aborted ? 'cancelled' : 'failed' });
      closed = true;
    }
  };
}

// JSONL may split anywhere. Drop oversized records, never parse their suffix as a new event.
export function jsonLines(accept) {
  let buffer = '', skip = false;
  return chunk => {
    const lines = chunk.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!skip) buffer += lines[i];
      if (buffer.length > 2_000_000) { skip = true; buffer = ''; }
      if (i === lines.length - 1) break;
      if (!skip && buffer.trim()) {
        let event;
        try { event = JSON.parse(buffer); } catch {}
        if (event && typeof event === 'object') accept(event);
      }
      buffer = '';
      skip = false;
    }
  };
}

export function outputEvents(provider, emit) {
  let sent = false;
  const text = value => {
    if (typeof value === 'string' && value) {
      sent = true;
      emit?.({ type: 'message_delta', textDelta: value });
    }
  };
  return e => {
    if (!emit) return;
    const item = e.item;
    if (provider === 'codex') {
      if (e.type === 'response.output_text.delta') text(e.delta);
      if (e.type === 'item.completed' && item?.type === 'agent_message' && !sent) text(item.text);
      if (e.type === 'item.started' && item?.type === 'command_execution')
        emit({ type: 'artifact_touch', action: 'command' });
      if (e.type === 'item.completed' && item?.type === 'file_change' && Array.isArray(item.changes))
        for (const c of item.changes) if (c && ['add','update'].includes(c.kind))
          emit({ type: 'artifact_touch', action: c.kind === 'add' ? 'create' : 'edit', path: c.path });
    } else if (provider === 'neko') {
      if (e.event === 'step_update' && e.step_update?.step_type === 'agent_response')
        text(e.step_update.text_delta);
      if (e.event === 'message_delta' || e.event === 'text_delta')
        text(e.textDelta ?? e.delta?.text ?? e.delta ?? e.text);
      if (e.event === 'assistant' && e.message?.role !== 'user') {
        const content = e.message?.content;
        if (Array.isArray(content)) {
          for (const part of content) if (part?.type === 'text') text(part.text);
        } else text(content);
      }
    } else if (provider === 'dsh' && ['text','text_delta','message_delta','text-delta'].includes(e.type)) {
      text(e.text ?? e.delta?.text ?? e.delta);
    }
  };
}
