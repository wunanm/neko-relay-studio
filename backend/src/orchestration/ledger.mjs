import { createHash } from 'node:crypto';
import { estimate } from './settlement.mjs';
import { bindBailian, bailianModel as modelId } from '../team.mjs';

// Beijing public peak rates, micro-CNY/token. Estimates ignore discounts and cache hits.
// https://help.aliyun.com/zh/model-studio/deepseek-v4-1-flash
const rates = { input: 2, output: 8, currency: 'CNY', source: 'bailian-beijing-2026-12-16' };
const micro = 1_000_000;

export async function bailianResources(env) {
  const client = await bindBailian(env, modelId);
  if (!client) return;
  const account = { providerId: 'bailian', connectionId: 'dsh-direct', accountKey: client.accountKey,
    configVersion: createHash('sha256').update(modelId + rates.source).digest('hex') };
  return {
    accounts: [account], allowedKinds: ['unknown_quota'],
    direct: { modelId, invoke: client.invoke, builtin:true },
    verifyGrant(db, scope, kind, capId, budgets) {
      const c = scope.connection;
      const authorized = kind === 'unknown_quota' && scope.providerId === account.providerId &&
        c.accountKey === account.accountKey && c.configVersion === account.configVersion &&
        c.connectionId === account.connectionId && scope.resourceKeys.length === 1 &&
        scope.resourceKeys[0] === modelId && budgets.maxCost?.currency === 'CNY' && budgets.maxCost.amount > 0;
      return { authorized };
    },
    releaseUnused(db, taskId, grantId) {
      // An active invocation owns its reservation through settlement.
      return !db.prepare("SELECT 1 FROM core_ledger WHERE task_id=? AND grant_id=? AND phase='held'").get(taskId, grantId);
    }
  };
}

export function quote(command, budgets, imageCount = 0, ceiling = 4096) {
  // Reserve for images before launch. Settlement uses the provider's actual prompt tokens.
  const imageAllowance = imageCount * 4096;
  const inputLimit = Buffer.byteLength(command, 'utf8') + 256 + imageAllowance;
  const available = Math.floor((budgets.maxCost?.amount ?? 0) * micro);
  const outputLimit = Math.min(ceiling, (budgets.maxTokens ?? ceiling + inputLimit) - inputLimit,
    Math.floor((available - inputLimit * rates.input) / rates.output));
  if (budgets.maxCost?.currency !== 'CNY' || outputLimit < 1) return;
  return { rates, inputLimit, outputLimit, ...(imageCount && {imageCount,imageAllowance}), reservedMicros: inputLimit * rates.input + outputLimit * rates.output };
}

// Tool calls hold their full quote even when the actual reply is tiny.
// Keep room for follow-up turns without buying unusable fragments.
export function toolQuote(command,budgets,roundsLeft,retry=false,required=1){
  const amount=budgets.maxCost?.amount;
  if(!Number.isFinite(amount)||amount<=0)return;
  const price=(share,limit)=>quote(command,{...budgets,maxCost:{...budgets.maxCost,amount:share}},0,limit);
  const normal=price(amount/roundsLeft,retry?4096:2048);
  if(normal?.outputLimit>=512)return normal;
  // Borrow from optional future rounds only, preserving current sibling shares.
  const minimum=price(amount/required,512);
  if(minimum?.outputLimit===512)return minimum;
}

export function installLedger(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS core_ledger (
    invocation_id TEXT PRIMARY KEY, task_id TEXT REFERENCES core_tasks(id),
    grant_id TEXT, agent_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
    phase TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER,
    reserved_micros INTEGER, estimate_micros INTEGER, receipt TEXT, snapshot TEXT NOT NULL, updated_at TEXT NOT NULL,
    CHECK(task_id IS NOT NULL OR (json_extract(snapshot,'$.kind') IS 'consultation' AND json_type(snapshot,'$.channelId') IS 'text'))
  );
  CREATE TABLE IF NOT EXISTS core_receipts (key TEXT PRIMARY KEY, invocation_id TEXT NOT NULL, body TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS ledger_by_task ON core_ledger(task_id);
  CREATE INDEX IF NOT EXISTS ledger_by_phase_date ON core_ledger(phase,updated_at);
  CREATE INDEX IF NOT EXISTS ledger_by_provider_receipt ON core_ledger(provider,receipt);`);
}

// The task, idempotent command and per-invocation journal share the SQLite transaction.
// A cumulative CLI receipt can cover several interrupted turns. Keep the group
// separate from per-call billing and subtract any later manual reconciliation.
export function sessionRemainders(calls) {
  const groups=new Map(),result=new Map();
  for(const c of calls){
    const n=c.native;
    if(!n?.threadId||!n.key||c.providerCallState==='definitely_not_executed')continue;
    const id=JSON.stringify([n.key,n.threadId]);
    let group=groups.get(id);
    if(!group)groups.set(id,group={input:0,output:0,missing:0});
    if(c.usage){
      group.input+=c.usage.input;
      group.output+=c.usage.output;
    } else group.missing++;
    const total=n.totals;
    if(!total||!n.checkpointId||!group.missing)continue;
    const input=total.input-group.input,output=total.output-group.output;
    if(![input,output].every(v=>Number.isSafeInteger(v)&&v>=0)||!input&&!output)continue;
    result.set(c.id,{input,output,turns:group.missing});
    Object.assign(group,{input:total.input,output:total.output,missing:0});
  }
  return result;
}
export function recordUsage(db, task) {
  const groups=sessionRemainders(task.orchestration.invocations);
  for (const call of task.orchestration.invocations) {
    const usage = call.usage;
    const holds = (task.orchestration.reservations ?? []).filter(r => r.invocationId === call.id);
    const unresolved = holds.some(r => r.status === 'unresolved');
    const pending = holds.some(r => ['pending_settlement','unresolved'].includes(r.status));
    const phase = call.providerCallState === 'definitely_not_executed' ? 'released' :
      !call.providerCallStartedAt ? (call.status === 'cancelled' ? 'released' : 'held') :
      call.status === 'running' ? 'started' : unresolved ? 'unresolved' :
      call.status === 'unknown' || (pending && !usage && call.billedMicros == null) ? 'pending_usage' :
      pending ? (call.billedMicros == null ? 'pending_bill' : 'pending_usage') :
      call.settlements || (call.kind==='tool'&&call.billedMicros===0) ? 'reconciled' : usage ? 'usage_recorded' : 'pending_usage';
    const snapshot = { kind:call.kind, ...(call.contextPreset&&{preset:call.contextPreset}), ...(call.profile&&{profile:call.profile}), parentId:call.parentId,operationId:call.operationId, reservedAt:call.reservedAt??call.providerCallStartedAt??call.startedAt,connection: call.connection, quote: call.quote, billedMicros:call.billedMicros,
      requestId:call.requestId, settlements:call.settlements, usage, sessionRemainder:groups.get(call.id),
      resolveBy:holds.find(r => ['pending_settlement','unresolved'].includes(r.status))?.resolveBy };
    db.prepare(`INSERT INTO core_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(invocation_id) DO UPDATE SET phase=excluded.phase, input_tokens=excluded.input_tokens,
      output_tokens=excluded.output_tokens, estimate_micros=excluded.estimate_micros, receipt=excluded.receipt,
      updated_at=excluded.updated_at, snapshot=excluded.snapshot
      WHERE core_ledger.phase <> excluded.phase OR core_ledger.snapshot <> excluded.snapshot`)
      .run(call.id, task.id, call.grantIds?.[0] ?? null, call.agentId, call.providerId, call.modelId,
        phase, usage?.input ?? null, usage?.output ?? null, call.quote?.reservedMicros ?? null,
        estimate(call), call.receipt ?? null, JSON.stringify(snapshot), task.updatedAt);
  }
}

export function readLedger(db, taskId) {
  return db.prepare('SELECT * FROM core_ledger WHERE task_id=? ORDER BY rowid').all(taskId).map(row => {
    const { billedMicros, requestId, settlements, resolveBy, usage, sessionRemainder, kind, parentId, operationId } = JSON.parse(row.snapshot);
    return {
    invocationId: row.invocation_id, ...(kind&&{kind}),...(parentId&&{parentId,operationId}), agentId: row.agent_id, providerId: row.provider, modelId: row.model,
    phase: row.phase, sessionRemainder, cachedInputTokens:usage?.cached??null, cacheReadTokens:usage?.cacheRead??null, inputTokens: row.input_tokens, outputTokens: row.output_tokens,
    reservedCny: row.reserved_micros == null ? null : row.reserved_micros / micro,
    estimatedCny: row.estimate_micros == null ? null : row.estimate_micros / micro,
    billedCny: billedMicros == null ? null : billedMicros / micro,
    receipt: row.receipt, requestId, settlements, resolveBy, updatedAt: row.updated_at
    };
  });
}
