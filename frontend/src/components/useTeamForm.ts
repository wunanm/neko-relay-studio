import { useEffect, useReducer } from 'react';
import { DEFAULT_GPT_MODEL, family } from '../services/models';
import type { ModelCatalog } from '../types/relay';

type Roles = { planner: string; worker: string; reviewer: string; pool: string[] };
function update(state: Roles, patch: Partial<Roles>) {
  return { ...state, ...patch };
}
export function useTeamForm(catalog: ModelCatalog, solo: boolean) {
  const [state, dispatch] = useReducer(update, {
    planner: DEFAULT_GPT_MODEL,
    reviewer: DEFAULT_GPT_MODEL,
    worker: 'dsh',
    pool: [DEFAULT_GPT_MODEL, 'dsh']
  });
  useEffect(() => {
    const first = catalog.gptModels[0]?.id;
    if (!first) return;
    const pool = state.pool.map((id) =>
      family(id) === 'GPT' && !catalog.gptModels.some((g) => g.id === id) ? first : id
    );
    if (pool.some((m, i) => m !== state.pool[i])) dispatch({ pool });
  }, [catalog, state.pool]);
  // Keep preferred roles while someone is absent. Explicit edits replace the preference.
  const { pool } = state;
  const lead = pool.find((m) => !['dsh', 'acp', 'kimi'].includes(m)) || pool[0];
  const worker =
    solo || pool.includes(state.worker) ? state.worker : pool.includes('dsh') ? 'dsh' : lead;
  const planner = solo ? worker : pool.includes(state.planner) ? state.planner : lead;
  const reviewer = solo ? worker : pool.includes(state.reviewer) ? state.reviewer : lead;
  return {
    worker,
    planner,
    reviewer,
    pool,
    selectPool: (pool: string[]) => dispatch({ pool }),
    setPlanner: (planner: string) => dispatch({ planner }),
    setWorker: (worker: string) => dispatch({ worker }),
    setReviewer: (reviewer: string) => dispatch({ reviewer })
  };
}
