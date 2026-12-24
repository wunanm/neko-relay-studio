import { useLogs, clearLogs } from '../services/logs';
export function LogCount({ id }: { id: string }) {
  const count = useLogs(id).length;
  return count ? <em className="tiny-badge">{count}</em> : null;
}
import React, { useLayoutEffect, useRef } from 'react';
import { Terminal as TerminalIcon, Trash2 } from 'lucide-react';
import { RelayLane } from '../types/relay';
import { relayApi } from '../services/api';
import { NekoEmpty } from './NekoIcons';

interface TerminalPaneProps {
  taskId: string;
  lanes: RelayLane[];
  selectedLaneId: string | null;
  onSelectLane: (laneId: string | null) => void;
}

export const TerminalPane: React.FC<TerminalPaneProps> = ({
  taskId,
  lanes,
  selectedLaneId,
  onSelectLane
}) => {
  const logs = useLogs(taskId);
  const pinned = useRef(true);
  const [unseen, mark] = React.useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  const filtered = selectedLaneId
    ? logs.filter((l) => l.laneId === selectedLaneId || l.laneId == null)
    : logs;

  function follow() {
    const node = bottomRef.current;
    if (node) node.scrollTop = node.scrollHeight;
    pinned.current = true;
    mark(false);
  }
  useLayoutEffect(() => {
    if (!filtered.length || pinned.current) follow();
    else mark(true);
  }, [filtered.at(-1)?.id]);
  return (
    <div className="pane-fill terminal-pane">
      <div className="sub-toolbar">
        <div className="sub-toolbar-left">
          <TerminalIcon size={13} className="muted-icon" />
          <span>实时执行流</span>
          {lanes.length > 0 && (
            <select
              className="slim-select"
              value={selectedLaneId || ''}
              onChange={(e) => onSelectLane(e.target.value || null)}
            >
              <option value="">全部赛道 ({logs.length})</option>
              {lanes.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.label} ({l.status})
                </option>
              ))}
            </select>
          )}
        </div>
        <div className="sub-toolbar-right">
          {unseen && (
            <button className="btn-orca btn-orca-teal" onClick={follow}>
              ↓ 新输出
            </button>
          )}
          <button type="button" className="btn-orca" onClick={() => clearLogs(taskId)}>
            <Trash2 size={12} /> 清屏
          </button>
        </div>
      </div>

      <div
        className="terminal-scroll"
        ref={bottomRef}
        onScroll={(e) => {
          const n = e.currentTarget;
          pinned.current = n.scrollHeight - n.scrollTop - n.clientHeight < 32;
          if (pinned.current) mark(false);
        }}
      >
        {filtered.length === 0 ? (
          <NekoEmpty scene="sleep"
            title="猫猫在打盹"
            description="这里还没有输出。任务开始打印日志后，内容会在这里实时滚动。"
          >
            <button
              type="button"
              className="btn-orca"
              onClick={() =>
                void relayApi.openInLocalSystem(true, taskId, {
                  mode: 'terminal',
                  laneId: selectedLaneId
                })
              }
            >
              打开本地终端
            </button>
          </NekoEmpty>
        ) : (
          filtered.map((entry) => (
            <div key={entry.id} className={`term-line stream-${entry.stream}`}>
              <span className="term-time">
                {new Date(entry.timestamp).toLocaleTimeString('zh-CN', {
                  hour12: false,
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit'
                })}
              </span>
              {entry.laneId && <span className="term-lane">[{entry.laneId}]</span>}
              <span className="term-text">{entry.text}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
};
