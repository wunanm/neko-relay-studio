import { facts, sensitive, retroPlan } from './retro.mjs';
import os from 'node:os';
import { atomicWriteJson, httpError, DEFAULT_DATA_FILE } from './store.mjs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { laneChanges } from './orcaEngine.mjs';
import { openLocalTarget } from './localExplorer.mjs';

function key(p) {
  const absolute = path.resolve(p);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}
export function retainLanes(task) {
  const old = (task.lanes || []).filter((l) => l.workspacePath);
  if (old.length)
    task.pastLanes = [
      ...(task.pastLanes || []),
      ...old.map(
        ({ id, label, workspacePath, baselineHash, status, branch, isolationMode, updatedAt }) => ({
          id,
          label,
          workspacePath,
          baselineHash,
          status,
          branch,
          isolationMode,
          updatedAt
        })
      )
    ];
}
export function projects(store) {
  const file =
    key(store.dataFile) === key(DEFAULT_DATA_FILE)
      ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'NekoRelayStudio', 'projects.json')
      : store.dataFile + '.projects.json';
  let queue = Promise.resolve();
  let memoryChanged;
  async function load() {
    try {
      const rows = JSON.parse(await readFile(file, 'utf8'));
      if (!Array.isArray(rows)) throw Error('项目记录格式错误');
      return rows;
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
  }
  const related = (root) => store.list().filter((t) => key(t.workspacePath) === key(root));
  async function lessons(root) {
    const saved = (await load()).find((x) => x.root === key(root))?.notes || [];
    const recent = related(root)
      .filter(
        (t) => t.stage === 'APPROVED' && t.team && t.reviewNote?.trim() && !sensitive(t.reviewNote)
      )
      .slice(0, 3)
      .map((t) => t.reviewNote.slice(0, 400));
    return [...new Set([...saved.slice(0,8).map((n) => n.text), ...recent])];
  }
  async function manage(task, body, internal, notesOnly=false) {
    const root = key(task.workspacePath);
    const rows = await load();
    let project = rows.find((x) => x.root === root);
    if (!project) {
      project = { root, notes: [], hidden: [], version: 0 };
      rows.push(project);
    }
    project.reports ??= [];
    let report = project.reports.find((r) => r.taskId === task.id);
    if (internal) {
      if (!report) {
        report = { taskId: task.id };
        project.reports.push(report);
      }
      if (!report.decision) Object.assign(report, internal);
      await atomicWriteJson(file, rows);
      return;
    }
    const lanes = notesOnly ? [] : related(root).flatMap((t) =>
      [...(t.lanes || []), ...(t.pastLanes || [])]
        .filter((l) => l.workspacePath)
        .map((l) => ({
          ...l,
          title: t.title,
          taskId: t.id,
          paused: t.team?.paused && t.lanes?.some((c) => c.id === l.id)
        }))
    );
    const lane = lanes.find((l) => l.id === body.laneId);
    const action = body.action || 'list';
    if (['inspect', 'explorer', 'terminal', 'archive', 'restore'].includes(action)) {
      if (!lane) throw httpError(404, '找不到工作区');
      if (['inspect', 'explorer', 'terminal'].includes(action)) {
        const dir = lane.workspacePath;
        if (
          key(dir) !== key(path.resolve(root) + '.lanes/' + lane.id) ||
          key(await realpath(dir)) !== key(dir)
        )
          throw httpError(409, '目录已移动或链接已变化');
        if (action === 'inspect') {
          if (!lane.baselineHash) throw httpError(409, '没有可验证的基线');
          const changes = await laneChanges(dir, lane.baselineHash);
          return {
            changes: changes.map((x) => ({
              path: x.path,
              kind: !x.old ? '新增' : !x.hash ? '删除' : '修改'
            }))
          };
        }
        return openLocalTarget({ workspacePath: dir, mode: action, relPath: '' });
      }
    }
    if (action !== 'list') {
      if (body.version !== project.version) throw httpError(409, '项目记录已变化，请刷新后重试');
      if (action === 'accept' || action === 'dismiss') {
        if (task.stage !== 'APPROVED' || !task.team || report?.decision || running.has(task.id))
          throw httpError(409, '复盘状态已变化，请刷新');
        if (!report) {
          report = { taskId: task.id };
          project.reports.push(report);
        }
        if (action === 'accept') {
          const text = typeof body.text === 'string' ? body.text.trim() : '';
          if (!text || text.length > 400 || sensitive(text))
            throw httpError(400, '请输入 1–400 字，请勿保存凭据');
          if (!project.notes.some((n) => n.text === text)) {
            if (project.notes.length >= 64) throw httpError(409, '项目记忆最多 64 条，请先整理');
            project.notes.unshift({
              id: randomUUID(),
              text,
              at: new Date().toISOString(),
              source: task.title + ' · 复盘',
              taskId: task.id
            });
          }
        }
        report.decision = action;
      } else if (action === 'save') {
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text || text.length > 400 || sensitive(text))
          throw httpError(400, '请输入 1–400 字，请勿保存凭据');
        if(notesOnly && project.notes.some(n=>n.id!==body.id&&n.text===text))throw httpError(409,'这条约定已经保存。');
        if (body.id) {
          const note = project.notes.find((n) => n.id === body.id);
          if (!note) throw httpError(404, '记忆不存在');
          Object.assign(note, { text, at: new Date().toISOString() });
        } else {
          if (project.notes.length >= 64) throw httpError(409, '项目记忆最多 64 条，请先整理');
          project.notes.unshift({
            id: randomUUID(),
            text,
            at: new Date().toISOString(),
            source: task.title,
            ...(notesOnly && task.id && {taskId:task.id})
          });
        }
      } else if (action === 'forget') {
        project.notes = project.notes.filter((n) => n.id !== body.id);
      } else if (action === 'archive' || action === 'restore') {
        if (lane.status === 'RUNNING' || lane.paused)
          throw httpError(409, '运行中或等待恢复的工作区不能归档');
        project.hidden = project.hidden.filter((x) => x !== lane.id);
        if (action === 'archive') project.hidden.push(lane.id);
      } else throw httpError(400, '不支持的操作');
      project.version++;
      await atomicWriteJson(file, rows);
      if(['save','forget','accept'].includes(action))memoryChanged?.(root,project.notes);
    }
    if(notesOnly)return {version:project.version,notes:project.notes};
    return {
      retro:
        task.stage === 'APPROVED' && task.team
          ? {
              ...facts(task),
              ...retroPlan(task.team),
              ...report,
              running: running.has(task.id),
              message:
                !running.has(task.id) && report?.state === 'running'
                  ? '上次复盘中断，未自动重复扣费'
                  : report?.message
            }
          : undefined,
      version: project.version,
      notes: project.notes,
      lanes: await Promise.all(
        lanes.map(async (l) => ({
          id: l.id,
          title: l.title,
          label: l.label,
          status: l.status,
          branch: l.branch,
          mode: l.isolationMode,
          path: l.workspacePath,
          locked: !!l.paused || l.status === 'RUNNING',
          archived: project.hidden.includes(l.id),
          exists: await lstat(l.workspacePath).then(
            (s) => s.isDirectory(),
            () => false
          )
        }))
      )
    };
  }
  const running = new Set();
  function enqueue(go) {
    const result = queue.then(go);
    queue = result.catch(() => {});
    return result;
  }
  return {
    onMemoryChange(listener){memoryChanged=listener},
    start(id) {
      running.add(id);
    },
    finish(id) {
      running.delete(id);
    },
    record(task, report) {
      return enqueue(() => manage(task, {}, report));
    },
    file,
    async usage(task) {
      const row = (await load()).find((x) => x.root === key(task.workspacePath));
      return (
        row?.reports
          ?.find((r) => r.taskId === task.id)
          ?.entries?.map(({ model, usage }) => ({ model, usage })) || []
      );
    },
    lessons,
    memory(workspacePath,body,source){
      if(!['list','save','forget'].includes(body.action))throw httpError(400,'请选择项目记忆操作');
      if(body.action==='forget'&&!body.id)throw httpError(400,'请选择要移除的约定');
      const task={workspacePath,title:source?.title??'手动添加',id:source?.id};
      return enqueue(()=>manage(task,body,undefined,true));
    },
    run(task, body) {
      const go = () => manage(task, body);
      if (['inspect', 'explorer', 'terminal'].includes(body.action)) return go();
      return enqueue(go);
    }
  };
}
