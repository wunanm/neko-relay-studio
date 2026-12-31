import { writeFile } from 'node:fs/promises'
import { checkBudgets } from '../../scripts/check-budgets.mts'
import { median, sampleDesktop } from '../../scripts/sample-desktop.mts'
import { compactRenderer } from '../startupPolicy.mts'
import { version } from './branding.mts'

type Candidate = { exe: string; artifact: string }

// A failure in one complete round cannot be cancelled out by another round.
// Stop immediately on a broken probe, missing evidence or a pipeline error.
export async function threeRounds(measure: (round?: 2 | 3) => Promise<unknown>) {
  const errors = []
  for (const round of [undefined, 2, 3] as const) {
    try {
      await measure(round)
    } catch (e) {
      if (
        !(e instanceof Error && /^(?:(?:idleKiB(?:\[[123]\])?|coldStartMs) \d+ > \d+\n?)+$/.test(e.message))
      )
        throw e
      errors.push(`round ${round ?? 1}: ${e.message}`)
    }
  }
  return errors
}

// A paired command-line comparison can affect the browser VM too. Never use
// these trials as the candidate's score or fold them into its launch samples.
export function rendererVariants() {
  const variants = {
    full: compactRenderer,
    longCalls: `${compactRenderer} --no-short-builtin-calls`,
    normalMemory: compactRenderer.replace(' --memory-saver-mode', ''),
  }
  if (new Set(Object.values(variants)).size !== 3) throw Error('渲染参数对照缺少独立变量')
  return variants
}

export async function checkWindowsSeries(candidate: Candidate) {
  const errors = await threeRounds((round) => checkBudgets({ ...candidate, round }))
  const variants = rendererVariants()
  const runs: (Awaited<ReturnType<typeof sampleDesktop>> & { key: keyof typeof variants })[] = []
  const keys = Object.keys(variants) as (keyof typeof variants)[]
  for (let block = 0; block < 3; block++) {
    for (const key of [...keys.slice(block), ...keys.slice(0, block)]) {
      const { assets, ...run } = await sampleDesktop(candidate.exe, version, [`--js-flags=${variants[key]}`])
      runs.push({ key, ...run, assets: [...new Set(assets)].sort() })
    }
  }
  const summary = keys.map((key) => {
    const selected = runs.filter((r) => r.key === key)
    return {
      key,
      coldStartMs: median(selected.map((r) => r.coldStartMs)),
      idleKiB: median(selected.map((r) => r.idleKiB)),
    }
  })
  await writeFile(
    `${candidate.artifact}.diagnostic.json`,
    JSON.stringify({ variants, runs, summary }, null, 2),
    { flag: 'wx' }
  )
  console.log('Diagnostic only', JSON.stringify(summary))
  if (errors.length) throw Error(errors.join('\n'))
}
