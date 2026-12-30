import { httpError } from './storage.mts'

export function requiredString(value: unknown, name: string, maxLength = 100000) {
  if (typeof value !== 'string' || !value.trim()) {
    throw httpError(400, `${name} 不能为空。`)
  }

  if (value.length > maxLength) {
    throw httpError(400, `${name} 超过长度限制。`)
  }

  return value.trim()
}

export function optionalString(value: unknown, name: string, maxLength = 100000) {
  if (value === undefined || value === null) {
    return ''
  }

  if (typeof value !== 'string' || value.length > maxLength) {
    throw httpError(400, `${name} 必须是符合长度限制的字符串。`)
  }

  return value.trim()
}

export function booleanField(value: unknown, name: string, fallback = false) {
  if (value === undefined) {
    return fallback
  }

  if (typeof value !== 'boolean') {
    throw httpError(400, `${name} 必须是布尔值。`)
  }

  return value
}

export function enumField(value: unknown, allowed: string[], name: string, fallback: string) {
  const candidate = value === undefined ? fallback : value

  if (typeof candidate !== 'string' || !allowed.includes(candidate)) {
    throw httpError(400, `${name} 必须是 ${allowed.join(' / ')}。`)
  }

  return candidate
}

export function validateChecklist(value: { id: string; label: string; checked: unknown }[]) {
  if (!Array.isArray(value) || value.length > 100) {
    throw httpError(400, 'reviewChecklist 必须是最多包含 100 项的数组。')
  }

  const ids = new Set()

  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw httpError(400, '验收清单条目格式错误。')
    }

    const id = requiredString(item.id, '清单 ID', 200)

    if (ids.has(id)) {
      throw httpError(400, '验收清单存在重复 ID。')
    }

    ids.add(id)

    return {
      id,
      label: requiredString(item.label, '清单名称', 1000),
      checked: booleanField(item.checked, 'checked'),
    }
  })
}
