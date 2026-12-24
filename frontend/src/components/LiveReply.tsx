import { CardMessage } from './ChatCards';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { FileCode2 } from 'lucide-react';
import { friendlyModelName } from '../services/models';
import type { RelayTask } from '../types/relay';
import { resolveSpeakerVisual, SpeakerAvatar } from './NekoIcons';

type Card = { path: string; action: 'create'|'edit'|'command'; additions?: number; deletions?: number };
type Frame = {
  taskId: string; streamId: string; laneId?: string; actor: string; model: string; phase: string;
  seq: number; type: string; textDelta?: string; summaryDelta?: string; status?: string;
} & Partial<Card>;
type Live = { firstCardAt?:number; meta: Frame; text: string; summary: string; cards: Card[] };
const live = new Map<string, Live>();
const listeners = new Set<() => void>();
function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
let scheduled = false;
function notify() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    listeners.forEach(cb => cb());
  });
}
const keyFor = (task: string, stream: string) => JSON.stringify([task,stream]);
export function receiveFrame(e: MessageEvent) {
  let msg: Frame;
  try { msg = JSON.parse(e.data); } catch { return; }
  if (!msg?.taskId || !msg.streamId || !Number.isSafeInteger(msg.seq)) return;
  const key = keyFor(msg.taskId, e.type === 'chat_delta' ? msg.streamId : 'team');
  const prev = live.get(key);
  if (prev?.meta.streamId === msg.streamId && prev.meta.seq >= msg.seq) return;
  const next: Live = prev?.meta.streamId === msg.streamId
    ? { ...prev, meta: msg } : { meta: msg, text: '', summary: '', cards: [] };
  if (msg.type === 'message_delta') next.text += msg.textDelta || '';
  if (msg.type === 'reasoning_delta') next.summary += msg.summaryDelta || '';
  if (msg.type === 'artifact_touch' && msg.action && msg.path) {
    next.cards = [...next.cards, { action: msg.action, path: msg.path,
      additions: msg.additions, deletions: msg.deletions }];
  }
  live.delete(key);
  live.set(key,next);
  if (live.size > 48) live.delete(live.keys().next().value!);
  notify();
}
export function firstCardTime(task:string,stream:string){
  return live.get(keyFor(task,stream))?.firstCardAt;
}
export function forgetChat(task: string, stream: string) {
  live.delete(keyFor(task,stream));
}
function useLive(task: string, stream: string) {
  return useSyncExternalStore(subscribe, () => live.get(keyFor(task,stream)));
}
function preview(text: string) {
  // Show the note of an in-progress decision without exposing the JSON envelope.
  const note = text.match(/"note"\s*:\s*"((?:\\.|[^"\\])*)/);
  if (!note) return /^\s*\{/.test(text) ? '' : text;
  try { return JSON.parse('"' + note[1] + '"') as string; } catch { return note[1]; }
}
function Reply({ data, label, model, cards }: { data?: Live; label: string; model?: string; cards?:boolean }) {
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = body.current;
    if (!el) return;
    const thread = el.closest('.thread');
    if (thread && thread.scrollHeight - thread.clientHeight - thread.scrollTop < 100)
      thread.scrollTop = thread.scrollHeight;
    if (!thread) el.scrollTop = el.scrollHeight;
  }, [data]);
  useEffect(()=>{
    const el=body.current;
    if(!cards||!el||!data||data.meta.phase!=='chat'||data.firstCardAt)return;
    const measure=()=>{
      const current=live.get(keyFor(data.meta.taskId,data.meta.streamId));
      if(!current||current.firstCardAt||!el.querySelector('.neko-interactive'))return;
      current.firstCardAt=performance.now();
    };
    const observer=new MutationObserver(measure);
    observer.observe(el,{childList:true,subtree:true});measure();
    return ()=>observer.disconnect();
  },[cards,data?.meta.streamId,data?.meta.phase]);
  const text = data?.text || '';
  const build = data?.meta.phase === 'build';
  const m = model || data?.meta.model || '';
  const vis = resolveSpeakerVisual(m);
  const shownText = build ? text.slice(-900) : data?.meta.phase === 'chat' ? text : preview(text);

  return (
    <div className="neko-chat-row neko-fade">
      <SpeakerAvatar speaker={m} working ring size={32} />
      <div style={{ minWidth: 0, flex: 1 }}>
        <div className="neko-chat-head">
          <span style={{ color: vis.nameColor }}>{label}</span>
          <span className={`neko-chip ${vis.chipClass}`} style={{ height: 18, fontSize: 10 }}>
            <i className="neko-dot neko-pulse" />
            生成中
          </span>
        </div>
        <div className={`neko-bubble ${vis.bubbleClass}`}>
          <div ref={body} className="neko-live-body" style={{ marginTop: 0 }}>
            {cards&&shownText?<CardMessage enabled stream busy text={shownText} onDraft={()=>{}}/>:shownText||'正在输入'}
            <span className="neko-caret" aria-hidden="true" />
          </div>
          {data?.summary && (
            <details className="neko-tool-pill" style={{ display: 'block', cursor: 'pointer' }}>
              <summary style={{ color: 'var(--fg-2)' }}>▸ 思考摘要</summary>
              <div style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>{data.summary}</div>
            </details>
          )}
          {data?.cards.map((card, i) => (
            <div key={i} className="neko-tool-pill">
              <span>📄 {card.path}</span>
              <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 6 }}>
                {card.additions != null && <span style={{ color: 'var(--ok)' }}>+{card.additions}</span>}
                {card.deletions != null && <span style={{ color: 'var(--bad)' }}>−{card.deletions}</span>}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
export function ChatReply({
  cards,
  task,
  stream,
  label,
  model
}: {
  task: string;
  cards?:boolean;
  stream: string;
  label: string;
  model?: string;
}) {
  const data = useLive(task, stream);
  return <Reply label={label} data={data} model={model} cards={cards} />;
}
export type OpenFile = (lane: string, path: string) => void;
export function TeamReply({ task, open }: {task:RelayTask; open?:OpenFile}) {
  const data = useLive(task.id,'team');
  const lane = task.lanes?.find(l => l.id === data?.meta.laneId);
  const active = data && lane?.status === 'RUNNING' && data.meta.type !== 'stream_end' &&
    data.meta.phase !== 'delivery';
  return <>
    {active && <Reply label={friendlyModelName(data.meta.model) + ' · ' + data.meta.actor} data={data}/>}
    {open && task.lanes?.map(l => l.writtenFiles?.length && ['DONE','ADOPTED'].includes(l.status) ?
      <details className="neko-files" key={l.id} open>
        <summary>{friendlyModelName(task.team?.worker)} · 赛道变更 ({l.writtenFiles.length})</summary>
        {l.writtenFiles.map(path => {
          const card = data?.meta.laneId === l.id && data.meta.phase === 'delivery'
            ? data.cards.find(c => c.path === path) : undefined;
          return <button key={path} type="button" title={'查看差异 · ' + path} onClick={() => open(l.id,path)}>
            <FileCode2 size={14}/><span>{path}</span>
            {card?.action === 'create' && <small>新建</small>}
            {card?.additions != null && <em>+{card.additions}</em>}
            {card?.deletions != null && <em>−{card.deletions}</em>}
          </button>;
        })}
      </details> : null)}
  </>;
}
