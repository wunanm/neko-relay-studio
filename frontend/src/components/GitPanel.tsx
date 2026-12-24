import { ask, useDialog } from './interaction';
import { useState } from 'react';
import { History, GitCommitHorizontal, GitPullRequest, X } from 'lucide-react';
import { relayApi } from '../services/api';
type Status = {
  branch: string;
  head: string;
  slug: string;
  version: string;
  clean: boolean;
  logged: boolean;
  noRepo?: boolean;
  prBody: string;
  files: { name: string; enabled: boolean; code: string }[];
  checkpoints: { id: string; label: string; count: number }[];
};
type Tab = '还原点' | '提交' | '创建 PR';
export function GitPanel({
  id,
  stage,
  refresh
}: {
  id: string;
  stage: string;
  refresh: () => Promise<void>;
}) {
  const [tab, open] = useState<Tab>(),
    [data, set] = useState<Status>(),
    [busy, lock] = useState(false),
    [note, info] = useState('');
  const [files, pick] = useState<string[]>([]),
    [label, name] = useState(''),
    [message, write] = useState('');
  const [title, edit] = useState(''),
    [base, target] = useState('main'),
    [draft, mark] = useState(true);
  const { ref, fromBackdrop } = useDialog(!!tab, () => open(undefined), busy);
  const approved = stage === 'APPROVED';
  async function call(op = '', body: object = {}) {
    const r = await fetch(
      relayApi.apiBase + '/api/tasks/' + encodeURIComponent(id) + '/git' + (op ? '/' + op : ''),
      op
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ version: data?.version, ...body })
          }
        : {}
    );
    const v = await r.json();
    if (!r.ok) throw Error(v.error || '操作失败');
    return v;
  }
  async function run(fn: () => Promise<string>, reload = true) {
    if (busy) return;
    lock(true);
    info('');
    try {
      const result = await fn();
      if (reload) {
        set(await call());
        pick([]);
        window.dispatchEvent(new Event('neko-git-change'));
        await refresh();
      }
      info(result);
    } catch (e) {
      info(String(e));
    } finally {
      lock(false);
    }
  }
  function show(t: Tab) {
    open(t);
    set(undefined);
    void run(async () => '');
  }
  async function restore(checkpointId: string) {
    const v = await call('rollback', { checkpointId });
    if (!v.paths.length) return '文件与还原点一致';
    if (!(await ask('即将覆盖下列文件，操作前会自动备份。确认还原？\n' + v.paths.join('\n'))))
      return '已取消';
    const result = await call('rollback', { checkpointId, confirm: v.token });
    return '已还原 ' + result.restored + ' 个文件';
  }
  return (
    <>
      {(['还原点', '提交', '创建 PR'] as const).map((t, i) => (
        <button type="button" key={t} className="btn-orca" disabled={busy} onClick={() => show(t)}>
          {i === 0 ? (
            <History size={14} />
          ) : i === 1 ? (
            <GitCommitHorizontal size={14} />
          ) : (
            <GitPullRequest size={14} />
          )}
          {t}
        </button>
      ))}
      {tab && (
        <div
          className="orca-modal-backdrop git-shade"
          onPointerDown={(e) => {
            fromBackdrop.current = e.target === e.currentTarget;
          }}
          onClick={(e) => {
            if (!busy && fromBackdrop.current && e.currentTarget === e.target) open(undefined);
          }}
        >
          <div
            ref={ref}
            role="dialog"
            aria-modal="true"
            aria-label={'Git ' + tab}
            className="orca-modal git-dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mini-row">
              <strong>主工作区 · {tab}</strong>
              <button
                type="button"
                className="btn-orca ml-auto"
                disabled={busy}
                onClick={() => show(tab)}
              >
                刷新
              </button>
              <button
                type="button"
                className="icon-tiny"
                disabled={busy}
                onClick={() => open(undefined)}
              >
                <X size={16} />
              </button>
            </div>
            {data && (
              <fieldset disabled={busy}>
                <small>
                  {data.noRepo
                    ? '当前目录不是独立 Git 仓库'
                    : (data.branch || '分离 HEAD') +
                      ' · ' +
                      (data.head.slice(0, 9) || '尚无提交') +
                      ' · ' +
                      (data.clean ? '工作区干净' : data.files.length + ' 个变更')}
                </small>
                {tab === '还原点' ? (
                  <>
                    {!data.noRepo && (
                      <div className="mini-row">
                        <input
                          className="orca-input"
                          value={label}
                          placeholder="还原点名称（可选）"
                          onChange={(e) => name(e.target.value)}
                        />
                        <button
                          type="button"
                          className="btn-orca"
                          onClick={() =>
                            void run(async () => {
                              await call('checkpoint', { label });
                              name('');
                              return '已保存本机还原点';
                            })
                          }
                        >
                          保存
                        </button>
                      </div>
                    )}
                    <small>
                      采纳前自动保存变更文件。手动快照保留当前普通文件，恢复时不删除后来新增的文件。最近
                      10 份保留在本机。
                    </small>
                    {data.checkpoints.map((c) => (
                      <div className="mini-row git-line" key={c.id}>
                        <span>
                          {c.label} · {c.count} 项<br />
                          <small>{new Date(+c.id.slice(0, 13)).toLocaleString()}</small>
                        </span>
                        <button
                          type="button"
                          className="btn-orca ml-auto"
                          onClick={() => void run(() => restore(c.id))}
                        >
                          预览还原
                        </button>
                      </div>
                    ))}
                  </>
                ) : data.noRepo ? null : tab === '提交' ? (
                  <>
                    <small>左列为暂存区，右列为工作区。部分暂存或敏感文件不可勾选。</small>
                    <div className="git-files">
                      {data.files.map((f) => (
                        <label key={f.name}>
                          <input
                            type="checkbox"
                            disabled={!f.enabled}
                            checked={files.includes(f.name)}
                            onChange={(e) => {
                              pick(
                                e.target.checked ? [...files, f.name] : files.filter((n) => n !== f.name)
                              );
                              write('');
                            }}
                          />
                          <code>{f.code}</code>
                          {f.name}
                        </label>
                      ))}
                    </div>
                    <textarea
                      className="orca-input"
                      rows={3}
                      placeholder="提交说明"
                      value={message}
                      onChange={(e) => write(e.target.value)}
                    />
                    <div className="mini-row">
                      <button
                        type="button"
                        className="btn-orca"
                        disabled={!files.length}
                        onClick={() =>
                          void run(async () => {
                            write((await call('message', { files })).message);
                            return '请检查生成的说明';
                          }, false)
                        }
                      >
                        大肥鱼生成说明
                      </button>
                      <small>仅发送选中文件名和统计</small>
                      <button
                        type="button"
                        className="btn-orca btn-orca-teal ml-auto"
                        disabled={!approved || !files.length || !message.trim()}
                        onClick={() =>
                          void run(async () => {
                            if (
                              !(await ask(
                                '确认在 ' + data.branch + ' 提交选中的 ' + files.length + ' 个文件？'
                              ))
                            )
                              return '已取消';
                            const v = await call('commit', { files, message });
                            write('');
                            return '已提交 ' + v.head.slice(0, 10);
                          })
                        }
                      >
                        提交 {files.length} 项
                      </button>
                    </div>
                    {!approved && <small>人工终审通过后可提交。</small>}
                  </>
                ) : (
                  <>
                    <div>
                      {data.slug || '缺少 GitHub origin'} ·{' '}
                      {data.logged ? 'GitHub 已登录' : '请先通过 gh auth login 登录 GitHub'}
                    </div>
                    <input
                      className="orca-input"
                      value={title}
                      onChange={(e) => edit(e.target.value)}
                      placeholder="PR 标题"
                    />
                    <div className="mini-row">
                      {data.branch} →{' '}
                      <input
                        className="orca-input"
                        value={base}
                        onChange={(e) => target(e.target.value)}
                        placeholder="目标分支"
                      />
                      <label>
                        <input
                          type="checkbox"
                          checked={draft}
                          onChange={(e) => mark(e.target.checked)}
                        />{' '}
                        草稿
                      </label>
                    </div>
                    <pre className="git-files">{data.prBody}</pre>
                    <small>请检查描述和分支上全部提交。需要独立功能分支、干净工作区及终审通过。</small>
                    <button
                      type="button"
                      className="btn-orca btn-orca-teal"
                      disabled={
                        !approved ||
                        !data.logged ||
                        !data.slug ||
                        !data.clean ||
                        !title.trim() ||
                        !base.trim() ||
                        !data.branch ||
                        data.branch === base ||
                        /^(main|master)$/i.test(data.branch)
                      }
                      onClick={() =>
                        void run(async () => {
                          if (
                            !(await ask(
                              '确认将整个分支 ' + data.branch + ' 推送至 ' + data.slug + ' 并创建 PR？'
                            ))
                          )
                            return '已取消';
                          return (
                            await call('pr', {
                              base,
                              title,
                              draft,
                              confirm: data.slug + '@' + data.head
                            })
                          ).url;
                        })
                      }
                    >
                      推送分支并创建 PR
                    </button>
                  </>
                )}
              </fieldset>
            )}
            {(busy || note) && <div role="status">{busy ? '正在处理…' : note}</div>}
          </div>
        </div>
      )}
    </>
  );
}
