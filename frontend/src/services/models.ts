import type { ModelCatalog, ReasoningEffort } from '../types/relay';

export type ProviderFamily = 'GPT' | '猫猫' | '小克' | '其他';

export type Row = {
  id: string;
  label: string;
  hidden?: boolean;
  disabled?: boolean;
};

export interface ModelGroup {
  key: string;
  label: string;
  provider: ProviderFamily;
  hidden?: boolean;
  disabled?: boolean;
  items: { id: string; level?: ReasoningEffort }[];
}

export const levels: Record<ReasoningEffort, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最大',
  ultra: '极致',
  persistent: '持续'
};

export const LEVEL_ORDER: ReasoningEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent'
];
export const FISH_EFFORTS: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export function family(id: string): ProviderFamily {
  if (!id) return '其他';
  if (id==='claude'||id.startsWith('neko:claude')) return '小克';
  if (id === 'neko' || id === 'neko-acp' || id.startsWith('neko:gemini-')) return '猫猫';
  if (id.startsWith('neko:') || ['dsh', 'kimi', 'acp','opencode'].includes(id)) return '其他';
  return 'GPT';
}

export function efforts(catalog: ModelCatalog, id: string): ReasoningEffort[] {
  const found = catalog.gptModels.find((m) => m.id === id)?.efforts;
  return found && found.length > 0 ? found : catalog.reasoningEfforts || ['high'];
}

export function fit(catalog: ModelCatalog, id: string, chosen?: ReasoningEffort): ReasoningEffort {
  const available = efforts(catalog, id);
  if (chosen && available.includes(chosen)) return chosen;
  const preferred = catalog.gptModels.find((m) => m.id === id)?.defaultEffort;
  return preferred && available.includes(preferred) ? preferred : available[0] || 'high';
}

const catNames:Record<string,string>={'gemini-4-carbon':'碳猫猫','gemini-4-neon':'氖猫猫','gemini-4-hydrogen':'氢猫猫','gemini-helium':'氦猫猫'};
export const catSeat=(id:string)=>id.replace(/^(neko:gemini-(?:4-(?:neon|carbon|hydrogen)|helium))-(?:low|medium|high|xhigh)$/,'$1');
const SLUG_LEVEL_RE = /-(low|medium|high|xhigh|max|ultra|persistent)$/i;
const LABEL_LEVEL_RE = /\s*\((low|medium|high|xhigh|max|ultra|persistent)\)\s*$/i;

export function parseNekoSlug(id: string): { baseLabel: string; level?: ReasoningEffort } {
  const raw = id.startsWith('neko:') ? id.slice(5) : id;
  const m = raw.match(SLUG_LEVEL_RE);
  const level = m?.[1]?.toLowerCase() as ReasoningEffort | undefined;
  const stem = m ? raw.slice(0, -m[0].length) : raw;
  const baseLabel = Object.hasOwn(catNames,stem)?catNames[stem]:stem
    .replace(
      /^gemini-pro-orchestrator-([a-z0-9]+)$/i,
      (_, v: string) => `Orchestrator (${v[0].toUpperCase()}${v.slice(1)})`
    )
    .replace(/^gemini-pro-orchestrator$/i, 'Orchestrator (Carbon)')
    .replace(
      /^claude-(opus|sonnet)-(\d+)-(\d+)$/i,
      (_, tier: string, a: string, b: string) =>
        `Claude ${tier[0].toUpperCase()}${tier.slice(1)} ${a}.${b}`
    )
    .replace(
      /^gemini-(\d+)-([a-z0-9]+)$/i,
      (_, ver: string, name: string) => `Gemini ${ver} ${name[0].toUpperCase()}${name.slice(1)}`
    );
  return { baseLabel, level };
}

export function fallbackLabel(id?: string): string {
  if (!id) return '沿用原模型';
  if (id === 'neko') return '默认模型';
  if (id === 'neko-acp') return 'ACP 默认';
  if (id === 'dsh' || id === 'kimi' || id === 'acp') return AGENTS[id].title + ' · ' + AGENTS[id].label;
  if (id.startsWith('neko:')) return parseNekoSlug(id).baseLabel;
  return id.replace(/^gpt-/i, 'GPT-').replace(/-([a-z])/g, (_, c: string) => '-' + c.toUpperCase());
}

export function friendlyModelName(id?: string, effort?: ReasoningEffort): string {
  if (!id) return '未记录';
  if (id === 'neko') return '猫猫 · Antigravity';
  if (id === 'neko-acp') return '猫猫 · ACP 默认';
  if (id === 'dsh' || id === 'kimi' || id === 'acp') return AGENTS[id].title + ' · ' + AGENTS[id].label;
  if (id.startsWith('neko:')) {
    const { baseLabel, level } = parseNekoSlug(id);
    const prefix = id.startsWith('neko:claude') ? '小克 · ' : id.startsWith('neko:gemini-')?'哈基米 · ':'';
    const lv = level ? ` · ${levels[level]}` : '';
    return prefix + baseLabel + lv;
  }
  const lv = effort ? ` · ${levels[effort] || effort}` : '';
  return id + lv;
}

export function modelGroups(rows: Row[]): ModelGroup[] {
  const groups = new Map<string, ModelGroup>();
  for (const row of rows) {
    const provider = family(row.id);
    const labelMatch = row.id.startsWith('neko:') ? row.label.match(LABEL_LEVEL_RE) : null;
    const slugParsed = row.id.startsWith('neko:') ? parseNekoSlug(row.id) : null;
    const level = (labelMatch?.[1]?.toLowerCase() as ReasoningEffort | undefined) || slugParsed?.level;
    const cleanLabel = catSeat(row.id)!==row.id ? slugParsed!.baseLabel : row.label
      .replace(/^(猫猫|小克|哈基米)\s*·\s*/, '')
      .replace(LABEL_LEVEL_RE, '')
      .trim();
    const key = level ? `${provider}|${cleanLabel.toLowerCase()}` : row.id;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        label: cleanLabel || fallbackLabel(row.id),
        provider,
        hidden: row.hidden,
        disabled: row.disabled,
        items: []
      });
    }
    const g = groups.get(key)!;
    if (!row.hidden) g.hidden = false;
    if (!row.disabled) g.disabled = false;
    if (!g.items.some((x) => x.id === row.id)) {
      g.items.push({ id: row.id, level });
    }
  }
  for (const g of groups.values()) {
    if (g.items.length > 1) {
      g.items.sort(
        (a, b) => LEVEL_ORDER.indexOf(a.level || 'medium') - LEVEL_ORDER.indexOf(b.level || 'medium')
      );
    }
  }
  return [...groups.values()];
}

export const AGENTS = {
  dsh: { title: '大肥鱼', label: '百炼 Flash' },
  kimi: { title: 'Kimi', label: 'Moonshot API' },
  acp: { title: 'ACP', label: '本地代理' }
} as const;
export const DEFAULT_GPT_MODEL = 'gpt-6.3-astra';
export function agentGroups(catalog: ModelCatalog, cats: Row[]) {
  const a = catalog.agents;
  return [
    { code: 'gpt', title: 'GPT', available: true, rows: catalog.gptModels },
    {
      code: 'neko',
      title: '哈基米 · Antigravity',
      available: !!a?.neko || !!a?.nekoAcp,
      rows: [
        ...(a?.neko ? [{ id: 'neko', label: '默认模型' }] : []),
        ...(a?.nekoAcp ? [{ id: 'neko-acp', label: 'ACP 默认' }] : []),
        ...cats.filter((m) => !m.id.startsWith('neko:claude'))
      ]
    },
    {
      code: 'claude',
      title: '小克',
      available: !!a?.neko,
      rows: cats.filter((m) => m.id.startsWith('neko:claude'))
    },
    {
      code: 'dsh',
      title: AGENTS.dsh.title,
      available: !a || !!a.dsh,
      rows: [{ id: 'dsh', label: AGENTS.dsh.label }]
    },
    {
      code: 'kimi',
      title: AGENTS.kimi.title,
      available: !!a?.kimi,
      rows: [{ id: 'kimi', label: AGENTS.kimi.label }]
    },
    ...(a?.acp
      ? [
          {
            code: 'acp',
            title: AGENTS.acp.title,
            available: true,
            rows: [{ id: 'acp', label: AGENTS.acp.label }]
          }
        ]
      : [])
  ];
}
