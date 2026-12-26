// Archived reviews may be consulted as project memory. Never dispatch a retrospective.
export const sensitive = (s: string) =>
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[\w-]{12,}|bearer\s+\S+|(?:password|api[_-]?key|secret|token|密码|密钥)["']?\s*[:=]\s*\S+/i.test(
    s
  )
