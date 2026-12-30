import type {
  DesktopReplies,
  MemberCall,
  ProjectCall,
  ShellMessage,
} from '../../../packages/protocol/ipc.mts'
import type { ModelCatalog } from '../../../packages/protocol/legacy.mts'

export type * from '../../../packages/protocol/legacy.mts'
export const DEFAULT_MODEL_CATALOG: ModelCatalog = {
  nekoModels: [
    {
      id: 'carbon',
      label: '碳猫猫 · Carbon',
      fullName: 'Gemini 4 Carbon',
      tagline: '深度架构与复杂前端',
    },
    {
      id: 'neon',
      label: '氖猫猫 · Neon',
      fullName: 'Gemini 4 Neon',
      tagline: '旗舰全能与灵动审美',
    },
    {
      id: 'hydrogen',
      label: '氢猫猫 · Hydrogen',
      fullName: 'Gemini 4 Hydrogen',
      tagline: '极速响应与轻量页面',
    },
    { id: 'helium', label: '氦猫猫 · Helium', fullName: 'Gemini Helium', tagline: '哈基米 · Antigravity' },
  ],
  gptModels: [
    {
      id: 'gpt-6.3-astra',
      label: 'GPT-6.3-Astra',
      tagline: '旗舰推理与复杂后端',
      defaultEffort: 'high',
    },
    {
      id: 'gpt-6.2-sol',
      label: 'GPT-6.2-Sol',
      tagline: '极速主力与高频联调',
      defaultEffort: 'medium',
    },
    {
      id: 'gpt-6.2-astra',
      label: 'GPT-6.2-Astra',
      tagline: '深思工程与严谨收尾',
      defaultEffort: 'high',
    },
    {
      id: 'gpt-reserve',
      label: 'GPT-Reserve',
      tagline: '轻巧省流与快速脚本',
      defaultEffort: 'medium',
    },
    {
      id: 'gpt-6.1-terra',
      label: 'GPT-6.1-Terra',
      tagline: '多模态与综合任务',
      defaultEffort: 'medium',
    },
    {
      id: 'gpt-6.1-sol',
      label: 'GPT-6.1-Sol',
      tagline: '稳健均衡与测试',
      defaultEffort: 'medium',
    },
  ],
  reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
}

declare global {
  type ShellEvent = ShellMessage
}
export interface DesktopBridgeAPI {
  onPhoneChanged?: (listener: (status: import('./phone.js').PhoneStatus) => void) => () => void
  onMaintenanceChanged?: (listener: (status: DesktopReplies['maintenance']) => void) => () => void
  maintenance?: (body: Record<string, unknown>) => Promise<DesktopReplies['maintenance']>
  extensions?: (body: Record<string, unknown>) => Promise<DesktopReplies['extensions']>
  phone?: (body: import('./phone.js').PhoneRequest) => Promise<import('./phone.js').PhoneStatus>
  project?: ProjectCall
  members?: MemberCall
  terminalPosition?: (
    body?: { task: string; call: string } | null
  ) => Promise<{ task: string; call: string } | null | undefined>
  terminal?: (body: {
    op: string
    id: string
    slot?: number
    callId?: string
    login?: boolean
    sessionId?: string
    data?: string
    rows?: number
    cols?: number
  }) => Promise<
    | (ShellEvent & {
        shell: string
        tail: string
        cwd: string
        callId: string
        preview: boolean
        login: boolean
      })
    | null
  >
  onTerminal?: (callback: (event: ShellEvent) => void) => () => void
  onPreviewFailure?: (callback: (frameName: string) => void) => () => void
  isDesktop: boolean
  platform?: string
  releasePicker?: (target: { name: string }) => Promise<void>
  inspectElement?: (target: {
    name: string
    x: number
    y: number
  }) => Promise<{ left: number; top: number; width: number; height: number }>
  pickElement?: (target: { name: string; x: number; y: number }) => Promise<{ image: string; text: string }>
  pickDirectory: () => Promise<string | null>
  previewDocument?: (html: string) => Promise<string>
  openExternal: (url: string) => Promise<void>
}

declare global {
  interface Window {
    desktopAPI?: DesktopBridgeAPI
  }
}
