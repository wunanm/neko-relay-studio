import {parentPort,workerData} from 'node:worker_threads';
import {trainDecision} from './decisionNetwork.mjs';

const [items,history]=workerData;
parentPort.postMessage(trainDecision(items.map(item=>JSON.parse(item.rows)),history.map(p=>JSON.parse(p.example))));
