export type RunOrigin = 'measured' | 'simulation' | 'mixed' | 'legacy'
export type ExperienceStats = {
  bayes?: { versions: number }
  origin?: RunOrigin
  duty?: string
  items?: number
  firstItems?: number
  tokenTasks?: number
  costTasks?: number
  agentId: string
  tasks: number
  samples: number
  first: number
  reworks: number
  medianMs: number | null
  medianTokens: number | null
}
export type Lesson = {
  id: string
  code: string
  text: string
  failures: number
  tasks: number
}
export type Experience = {
  strategy?: 'bayes' | 'offline'
  networks?: {
    agentId: string
    origin: RunOrigin
    modelId: string
    modelVersion?: string
    configVersion: string | number
    status: 'collecting' | 'oneClass' | 'active' | 'shadow'
    minimum: number
    tasks: number
    training?: number
    testing?: number
    pretrained?: number
    personal?: number
    goals?: number
    hidden: number
    parameters?: number
    baseline?: number
    loss?: number
    blended?: number
  }[]
  lessons?: (Lesson & {
    revised?: boolean
    alternative?: string
    status: 'active' | 'watching' | 'resting' | 'muted'
    origin: RunOrigin
    taskType: string
    duty: string
    kind: string
    repaired: number
    used: number
    first: number
    baseline: number
    baseFirst: number
    title: string
    recent: { id: string; title: string }[]
  })[]
  enabled: boolean
  revision: number
  policyVersion: string
  minTasks: number
  profiles: (ExperienceStats & {
    providerId: string
    modelId: string
    modelVersion: string | null
    configVersion: string | number
    role: string
    taskType: string
    difficulty: string
    assisted: number
    failed: number
    infrastructure: number
    cancelled: number
    unverified: number
    medianMicros: number | null
    recent: {
      taskId: string
      title: string
      planVersion: number
      nodeId: string
      attemptId: string
      at: string
      outcome: string
      source: string
      rework: boolean
      evidenceId?: string
    }[]
  })[]
}
export type ExperienceAction =
  | 'enable'
  | 'disable'
  | 'rebuild'
  | 'reset'
  | 'mute'
  | 'unmute'
  | 'refine'
  | 'restoreLesson'
