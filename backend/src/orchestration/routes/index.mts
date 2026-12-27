import { decodeRequest } from '../../../../packages/protocol/index.mts'
import { channelRoutes } from './channels.mts'
import { projectRoutes } from './projects.mts'
import { systemRoutes } from './system.mts'
import { taskRoutes } from './tasks.mts'

export function createRoutes(services: import('./services.mjs').RouteServices) {
  // Preserve the original lookup order. A family delegates only unmatched requests.
  const tasks = taskRoutes(services)
  const projects = projectRoutes(services, tasks)
  const system = systemRoutes(services, projects)
  const channels = channelRoutes(services, system)

  return guardedRoutes(channels)
}

export function guardedRoutes<T>(channels: (request: import('./services.mjs').RouteRequest) => T) {
  return async function runRoute(
    method: string,
    pathname: string,
    input: Record<string, unknown> | undefined,
    actor = 'local-user',
    checkAccess?: () => void,
    retryWrite?: { id: string; token: string }
  ) {
    const base = '/api/orchestration'
    const decoded = decodeRequest(method, pathname, input)
    const result = await channels({
      method,
      pathname,
      input: decoded.input,
      read: decoded.read,
      actor,
      checkAccess,
      retryWrite,
      base,
    })
    if (
      result &&
      typeof result === 'object' &&
      'body' in result &&
      'status' in result &&
      typeof result.status === 'number' &&
      result.status >= 200 &&
      result.status < 300
    )
      decoded.check(result.body)
    return result
  }
}
