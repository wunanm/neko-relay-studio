import { useLayoutEffect, useState } from 'react'
import type { Task } from '../../services/core'

type Review = 'test' | 'types' | 'modules'

export function useVerificationReview(
  status: string,
  planning: Task['orchestration']['planning'] | undefined,
  approvalKey: string
) {
  const plan = status === 'awaiting_approval' ? planning : undefined
  const test = plan?.companionTest
  const types = plan?.projectTypes === true
  const modules = test?.modules
  const key = JSON.stringify([approvalKey, test?.path, test?.hash, modules, types])
  const [confirmed, confirm] = useState<{ key: string } & Partial<Record<Review, boolean>>>()
  const active = confirmed?.key === key ? confirmed : undefined
  useLayoutEffect(() => {
    if (confirmed && !active) confirm(undefined)
  }, [confirmed, active])
  const checked = (item: Review) => active?.[item] === true
  const choose = (item: Review, allow: boolean) => confirm({ ...active, key, [item]: allow })
  const pending =
    (!!test && !checked('test')) || (types && !checked('types')) || (!!modules?.length && !checked('modules'))
  return {
    test,
    types,
    checked,
    choose,
    pending,
    fields: pending
      ? {}
      : {
          ...(test && {
            reviewedCompanion: {
              path: test.path,
              hash: test.hash,
              ...(modules && { modules: modules.map(({ path, hash }) => ({ path, hash })) }),
            },
          }),
          ...(types && { reviewedProjectTypes: true as const }),
        },
  }
}
