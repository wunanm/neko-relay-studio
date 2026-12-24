import { ask } from './interaction';
import { useEffect, useState } from 'react';
import { relayApi } from '../services/api';
import type { RelayTask } from '../types/relay';

export type ProjectView = {
  retro?: {
    mode?: string;
    reason?: string;
    calls: number;
    fixes: number;
    returns: number;
    summary: string;
    running: boolean;
    message?: string;
    candidate?: string;
    decision?: string;
    entries?: {
      model: string;
      final: boolean;
      text?: string;
      status: string;
      usage?: { input: number; output: number };
    }[];
  };
  version: number;
  notes: { id: string; text: string; source: string; at: string }[];
  lanes: {
    id: string;
    path: string;
    branch?: string;
    mode: string;
    archived: boolean;
    exists: boolean;
    locked: boolean;
    title: string;
    label: string;
    status: string;
  }[];
};

export function ProjectHub({ task }: { task: RelayTask }) {
  const eligible = !!task.team && task.stage === 'APPROVED';
  const [draft, change] = useState<string | null>(null);
  const [tab, show] = useState(''),
    [data, set] = useState<ProjectView>(),
    [busy, wait] = useState(false),
    [error, warn] = useState('');
  const [text, write] = useState(''),
    [id, edit] = useState(''),
    [archive, filter] = useState(false),
    [report, inspect] = useState({ id: '', text: '' });
  async function run(action = 'list', extra: object = {}) {
    if (busy) return;
    wait(true);
    warn('');
    try {
      const body = { action, version: data?.version, ...extra };
      if (action === 'stop') {
        await relayApi.stopRetro(task.id);
        set(await relayApi.project<ProjectView>(task.id, {}));
      } else if (action === 'inspect') {
        const { changes } = await relayApi.project<{ changes: { kind: string; path: string }[] }>(
          task.id,
          body
        );
        inspect({
          id: (extra as { laneId: string }).laneId,
          text: changes.map((c) => c.kind + '  ' + c.path).join('\n') || '相对初始基线没有变更'
        });
      } else if (action === 'terminal' || action === 'explorer') {
        await relayApi.project(task.id, body);
      } else {
        set(await relayApi.project<ProjectView>(task.id, body));
        inspect({ id: '', text: '' });
        if (action === 'save' || action === 'forget') {
          edit('');
          write('');
        }
      }
    } catch (e) {
      warn((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const retro = data?.retro;
  const note = draft ?? (retro?.candidate || retro?.summary || '');
  useEffect(() => {
    if (eligible) {
      show('团队复盘');
      void run();
    }
  }, [eligible]);
  useEffect(() => {
    if (tab !== '团队复盘' || !retro?.running || busy || error) return;
    const timer = setTimeout(() => void run(), 2500);
    return () => clearTimeout(timer);
  }, [tab, retro, busy, error]);
  const list = data?.lanes.filter((l) => l.archived === archive) || [];
  return (
    <section className="orca-block project-hub">
      <div className="mini-row">
        {['独立工作区', '项目记忆', ...(eligible ? ['团队复盘'] : [])].map((label) => (
          <button
            key={label}
            type="button"
            aria-expanded={tab === label}
            disabled={busy}
            className="btn-orca"
            onClick={() => {
              show(tab === label ? '' : label);
              if (tab !== label) void run();
            }}
          >
            {label} {tab === label ? '▴' : '▾'}
          </button>
        ))}
        {tab && (
          <button className="btn-orca ml-auto" disabled={busy} onClick={() => run()}>
            {busy ? '读取中…' : '刷新'}
          </button>
        )}
      </div>
      {tab && error && <p role="alert">{error}</p>}
      {tab === '团队复盘' && retro && (
        <>
          <div className="mini-row">
            <strong>{retro.running ? '正在复盘' : retro.candidate ? '审查人已汇总' : '本地复盘'}</strong>
            {retro.running && (
              <button className="btn-orca" disabled={busy} onClick={() => run('stop')}>
                停止复盘
              </button>
            )}
          </div>
          <small>
            {retro.mode === 'team' ? '全员复盘' : retro.mode === 'single' ? '审查人总结' : '本地整理'} ·{' '}
            {retro.reason} · 本轮开发 {retro.calls} 次 · 返工 {retro.fixes} 次 · 历史退回 {retro.returns}{' '}
            轮 · 复盘请求 {retro.entries?.length || 0} 次
          </small>
          <article>{retro.summary}</article>
          {retro.entries?.map((e, i) => (
            <article key={i}>
              <strong>
                {e.model} · {e.final ? '审查汇总' : '成员建议'}
              </strong>
              {e.text}
              <small>
                {e.status}{' '}
                {e.usage
                  ? ' · ' + (e.usage.input + e.usage.output).toLocaleString() + ' Token'
                  : ' · 用量未返回'}
              </small>
            </article>
          ))}
          {retro.message && <small>{retro.message}</small>}
          {retro.decision ? (
            <strong>{retro.decision === 'accept' ? '已采纳到项目记忆' : '已忽略这次建议'}</strong>
          ) : (
            !retro.running && (
              <>
                <label>候选经验 · 可修改后采纳</label>
                <textarea
                  aria-label="候选经验"
                  value={note}
                  rows={5}
                  maxLength={400}
                  onChange={(e) => change(e.target.value)}
                />
                <div className="mini-row">
                  <button
                    className="btn-orca"
                    disabled={busy || !note.trim()}
                    onClick={() => run('accept', { text: note })}
                  >
                    采纳到项目记忆
                  </button>
                  <button className="btn-orca" disabled={busy} onClick={() => run('dismiss')}>
                    忽略
                  </button>
                  <small>{note.length} / 400</small>
                </div>
                <small>只有后续任务勾选复用，才会把固定经验发给成员。</small>
              </>
            )
          )}
        </>
      )}
      {tab === '独立工作区' && data && (
        <>
          <div className="mini-row">
            <strong>同项目 · {list.length} 个工作区</strong>
            <label>
              <input type="checkbox" checked={archive} onChange={(e) => filter(e.target.checked)} />{' '}
              查看已归档
            </label>
          </div>
          <small>每条赛道独立保存。归档只整理列表，保留本地文件和原任务。</small>
          {!list.length && (
            <small>这里还没有{archive ? '归档的' : ''}赛道。启动协作或赛马后会自动登记。</small>
          )}
          {list.map((l) => (
            <article key={l.id}>
              <strong>
                {l.title} · {l.label}
              </strong>
              <small>
                {l.mode} · {l.branch || l.id} · {l.exists ? l.status : '目录不存在'}
              </small>
              <code>{l.path}</code>
              <div className="mini-row">
                {(['inspect', 'explorer', 'terminal'] as const).map((a, i) => (
                  <button
                    key={a}
                    disabled={busy || !l.exists}
                    className="btn-orca"
                    onClick={() => run(a, { laneId: l.id })}
                  >
                    {['核对变更', '目录', '终端'][i]}
                  </button>
                ))}
                <button
                  className="btn-orca"
                  disabled={busy || l.locked}
                  onClick={() => run(archive ? 'restore' : 'archive', { laneId: l.id })}
                >
                  {archive ? '恢复显示' : '归档'}
                </button>
              </div>
              {report.id === l.id && <pre>{report.text}</pre>}
            </article>
          ))}
        </>
      )}
      {tab === '项目记忆' && data && (
        <>
          <small>
            固定 {data.notes.length} / 64 ·
            仅同目录共享。旧版团队模式勾选复用时使用最近添加的 8 条。移除不影响已创建任务的快照。
          </small>
          <textarea
            maxLength={400}
            rows={3}
            value={text}
            aria-label="项目记忆内容"
            placeholder="记录约定、验收标准或上次返工经验，请勿保存密钥"
            onChange={(e) => write(e.target.value)}
          />
          <div className="mini-row">
            <button
              className="btn-orca"
              disabled={busy || !text.trim()}
              onClick={() => run('save', { id, text })}
            >
              {id ? '保存修改' : '固定记忆'}
            </button>
            {id && (
              <button
                className="btn-orca"
                onClick={() => {
                  edit('');
                  write('');
                }}
              >
                取消编辑
              </button>
            )}
            {!id && task.stage === 'APPROVED' && task.reviewNote && (
              <button className="btn-orca" onClick={() => write(task.reviewNote!.slice(0, 400))}>
                摘录验收评语
              </button>
            )}
            <small>{text.length} / 400</small>
          </div>
          {data.notes.map((n) => (
            <article key={n.id}>
              <small>
                {n.source} · {new Date(n.at).toLocaleDateString()}
              </small>
              <div>{n.text}</div>
              <div className="mini-row">
                <button
                  disabled={busy}
                  className="btn-orca"
                  onClick={() => {
                    edit(n.id);
                    write(n.text);
                  }}
                >
                  编辑
                </button>
                <button
                  disabled={busy || !!text}
                  className="btn-orca"
                  onClick={async () => {
                    if (await ask('从今后的项目记忆中移除这条记录？')) void run('forget', { id: n.id });
                  }}
                >
                  移除
                </button>
              </div>
            </article>
          ))}
        </>
      )}
    </section>
  );
}
