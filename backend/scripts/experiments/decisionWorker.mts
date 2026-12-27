import { required } from '../../src/required.mts'
import { parentPort, workerData } from 'node:worker_threads'
import { trainDecision } from './decisionNetwork.mts'

const [items, history] = workerData
required(parentPort, 'parentPort').postMessage(
  trainDecision(
    items.map((item: { rows: string }) => JSON.parse(item.rows)),
    history.map((p: { example: string }) => JSON.parse(p.example))
  )
)
