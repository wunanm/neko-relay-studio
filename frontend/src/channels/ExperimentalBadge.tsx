export function ExperimentalBadge({ compact = false }: { compact?: boolean }) {
  return (
    <span className="n-experimental" title="该接入尚未完成真实账号端到端验证">
      {compact ? '实验性' : '实验性支持'}
    </span>
  )
}
