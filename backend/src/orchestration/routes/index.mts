import { validateRequest } from '../../../../packages/protocol/runtime.mjs'
import { channelRoutes } from './channels.mjs'
import { projectRoutes } from './projects.mjs'
import { systemRoutes } from './system.mjs'
import { taskRoutes } from './tasks.mjs'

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
    validateRequest(method, pathname, input)
    return channels({ method, pathname, input, actor, checkAccess, retryWrite, base })
  }
}
