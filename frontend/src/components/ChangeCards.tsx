import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { relayApi } from '../services/api';
import type { OpenFile } from './LiveReply';

type Counts = { additions: number; deletions: number };
const normalize = (path: string) => path.replace(/\\/g, '/').replace(/^\.\//, '');

export function ChangeCards({ taskId, lane, paths, online, open, showDiff, revision }: {
  taskId: string; lane: string; paths: string[]; online: boolean;
  open: OpenFile; showDiff: (lane: string) => void; revision: string;
}) {
  const [refresh, retry] = useState(0);
  const [stats, setStats] = useState<Map<string, Counts>>();
  const [status, setStatus] = useState('');
  useEffect(() => {
    let stale = false;
    setStats(undefined);
    setStatus(online ? '统计中…' : '离线');
    if (!online) return;
    const timer = window.setTimeout(async () => {
      try {
        const report = await relayApi.getDiff(true, taskId, lane);
        if (stale) return;
        if (!report.isGitRepo) return setStatus('无 Git 基准');
        const counts = new Map<string, Counts>();
        for (const { path, additions, deletions } of report.files) {
          if (Number.isSafeInteger(additions) && Number.isSafeInteger(deletions) && additions >= 0 && deletions >= 0)
            counts.set(normalize(path), { additions, deletions });
        }
        setStats(counts);
        setStatus('相对 HEAD');
      } catch {
        if (!stale) setStatus('统计失败');
      }
    }, 300);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [taskId, lane, online, revision, refresh]);
  return <section className="change-cards">
    <div className="changes-heading">
      <strong>{lane || '主工作区'} · {paths.length} 个文件</strong>
      <span>{status}</span>
      <button type="button" className="icon-tiny" aria-label="刷新增删行统计"
        disabled={!online || status === '统计中…'} onClick={() => retry(n => n+1)}><RefreshCw size={12}/></button>
    </div>
    <div className="neko-file-grid">
      {paths.slice(0,5).map(path => {
        const delta = stats?.get(path);
        const slash = path.lastIndexOf('/') + 1;
        return <button type="button" className="neko-file-pill" key={path}
          onClick={() => open(lane,path)} title={'查看 Diff · ' + path}>
          <span className="change-path">{path.slice(0,slash)}<b>{path.slice(slash)}</b></span>
          {delta ? <span className="line-counts"><b>+{delta.additions}</b> <b>−{delta.deletions}</b></span>
            : <small>{status === '统计中…' ? '…' : '未统计'}</small>}
        </button>;
      })}
      <button type="button" className="neko-file-pill is-dashed" onClick={() => showDiff(lane)}>查看完整 Diff →</button>
    </div>
  </section>;
}

export function groupChanges(files: {laneId: string; path: string}[]) {
  const groups = new Map<string, Set<string>>();
  for (const file of files) {
    const list = groups.get(file.laneId) || new Set<string>();
    list.add(normalize(file.path));
    groups.set(file.laneId, list);
  }
  return [...groups];
}
