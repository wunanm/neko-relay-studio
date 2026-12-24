import type { ModelCatalog, RelayTask, Usage } from '../types/relay';

import {semanticText} from './chatBlocks';
type Item = { cards?:boolean; text: string; name: string; model?: string; usage?: Usage; failed?: boolean };

export function estimateTokens(s: string): number {
  if (!s) return 0;
  return Math.ceil([...s].reduce((n, c) => n + (c.charCodeAt(0) > 127 ? 1 : 0.28), 0));
}

export function resolveContextWindow(catalog: ModelCatalog, model: string): number {
  const gpt = catalog.gptModels.find((m) => m.id === model);
  if (gpt?.contextWindow && gpt.contextWindow > 0) return gpt.contextWindow;
  if (model.startsWith('neko:claude')) return 200_000;
  if (model === 'neko' || model === 'neko-acp' || model.startsWith('neko:')) return 512_000;
  if (model === 'kimi') return 256_000;
  if (model === 'dsh') return 131_072;
  if (model === 'acp') return 200_000;
  if (/gpt-6\.[12]-(sol|terra)/i.test(model)) return 475_000;
  return 258_400;
}

export function estimateHarnessOverhead(model: string, directApi = false) {
  if (model === 'dsh' && directApi) {
    return {
      systemTokens: 420,
      toolsTokens: 0,
      systemNote: '百炼直连 API 轻量系统角色提示',
      toolsNote: '直连纯对话模式，无本地 CLI 工具开销'
    };
  }
  if (model === 'kimi') {
    return {
      systemTokens: 480,
      toolsTokens: 0,
      systemNote: 'Moonshot Kimi 对话角色系统提示',
      toolsNote: '纯 API 模式，未挂载客户端工具'
    };
  }
  if (model === 'neko' || model === 'neko-acp' || model.startsWith('neko:')) {
    return {
      systemTokens: 3200,
      toolsTokens: 8600,
      systemNote: 'Antigravity (agy) 系统指令与安全边界提示',
      toolsNote: 'Antigravity 内置只读检索与工作区工具声明'
    };
  }
  if (model === 'dsh') {
    return {
      systemTokens: 1800,
      toolsTokens: 3400,
      systemNote: 'DeepSeek Harness (DSH) 客户端系统提示',
      toolsNote: 'DSH 默认本地辅助工具声明'
    };
  }
  return {
    systemTokens: 2800,
    toolsTokens: 6400,
    systemNote: 'Codex 只读会话系统提示与沙盒约束',
    toolsNote: 'Codex 运行时基础协议与上下文声明'
  };
}

export function pack(
  list: Item[],
  model: string,
  share: boolean,
  compact: boolean,
  task: RelayTask,
  context: boolean,
  draft: string
) {
  const eligible = list.filter((x) => !x.failed && (share || x.model === model));
  const raw = eligible
    .slice(-8)
    .map((x) => ({ name: x.name.slice(0, 80), text: (x.cards?semanticText(x.text):x.text).slice(0, 2000) }));
  const older = raw.slice(0, -2);
  const extract = older
    .map((x) => {
      const chunks = x.text.split(/(?<=[。！？.!?])\s*|\n+/).filter(Boolean);
      const lines = [
        chunks[0],
        ...chunks.filter((l) =>
          /决定|禁止|必须|保留|修复|TODO|失败|错误|通过|方案|需求|验收|路径|约束|不能|不要|限制|bug|error/i.test(
            l
          )
        ),
        chunks.at(-1)
      ];
      return x.name + ' · ' + [...new Set(lines.filter(Boolean))].join(' ').slice(0, 270);
    })
    .join('\n');
  const reduced = older.length ? [{ name: '历史摘录', text: extract }, ...raw.slice(-2)] : raw;
  const history =
    compact && JSON.stringify(reduced).length < JSON.stringify(raw).length ? reduced : raw;
  const project = context
    ? [
        task.command.slice(0, 6000),
        ...(task.collaborationRecords ?? (task.team?.events || []).slice(-8).map((e) => [e.model, e.role, e.note.slice(0, 1000)]))
      ]
    : [];

  const historyTokens = history.length
    ? estimateTokens(JSON.stringify(history.map((x) => [x.name, x.text])))
    : 0;
  const projectTokens = project.length ? estimateTokens(JSON.stringify(project)) : 0;
  const draftTokens = estimateTokens(draft);
  const rawHistoryTokens = raw.length
    ? estimateTokens(JSON.stringify(raw.map((x) => [x.name, x.text])))
    : 0;

  const before = rawHistoryTokens + projectTokens + draftTokens;
  const after = historyTokens + projectTokens + draftTokens;

  return {
    history,
    project,
    raw: raw.length,
    total: eligible.length,
    historyTokens,
    projectTokens,
    draftTokens,
    before,
    after,
    saved: Math.max(0, before - after)
  };
}
