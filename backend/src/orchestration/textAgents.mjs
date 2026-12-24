import { createHash } from 'node:crypto';
import { completion, runKimi, kimiReady } from '../kimi.mjs';
import { bailian, bailianModel } from '../team.mjs';
import {fishTurn} from './fishTools.mjs';

// The host selects endpoints and credentials. Tasks can only name a registered agent.
function textAgent({ agentId, providerId, modelId, displayName, connection, invoke, current=undefined, metered }) {
  const vision = providerId === 'bailian' && modelId === bailianModel;
  return {
    agentId, providerId, modelId, displayName, connection, connectionId: connection.connectionId, metered, current,
    health: { status: 'available' },
    ...(providerId==='bailian'&&connection.connectionId==='dsh-direct'&&{
      functionCalling:true,runNative:request=>fishTurn(invoke,request)
    }),
    capabilities: { tags: ['text'], inputTypes: vision ? ['text','image'] : ['text'], tools: [], skills: [], streaming: false, cancelMode: 'best_effort' },
    async run({ prompt, images=[], signal, reasoningEffort=undefined, quote, onRequestId=undefined, onFinalReceipt=undefined }) {
      try {
        const { rawResponse, usage, receipt, billedMicros, truncated } = await invoke({
          handoffPrompt: prompt, ...(agentId==='dsh'&&reasoningEffort&&{reasoningEffort}), ...(vision && images?.length && {images}), signal, maxOutputTokens: quote?.outputLimit, onRequestId, onFinalReceipt });
        const valid = !truncated && typeof rawResponse === 'string' && rawResponse.trim() && rawResponse.length <= 2000000;
        return { status: valid ? 'succeeded' : 'failed', summary: valid ? rawResponse : undefined,
          usage, receipt, billedMicros, reason: truncated ? 'OUTPUT_LIMIT' : valid ? undefined : 'INVALID_MODEL_OUTPUT' };
      } catch {
        // A disconnect does not establish that the upstream execution stopped.
        return { status: 'unknown', reason: 'EXTERNAL_OUTCOME_UNKNOWN' };
      }
    }
  };
}

export function textAgents(env, accounts = [], direct) {
  /** @type {(ReturnType<typeof textAgent> & {endpoint?:string, priced?:boolean})[]} */
  const agents = [];
  const model = env.NEKO_LOCAL_MODEL?.trim();
  const port = Number(env.NEKO_LOCAL_PORT || 11434);
  if (model && Number.isInteger(port) && port > 0 && port <= 65535) {
    const endpoint = 'http://127.0.0.1:' + port + '/v1/chat/completions';
    const configVersion = createHash('sha256').update(endpoint + ':' + model).digest('hex');
    agents.push({endpoint:endpoint.replace('/chat/completions',''),...textAgent({
      agentId: 'local-text', providerId: 'local', displayName: '本机模型', modelId: model, metered: false,
      connection: { connectionId: 'local-text', configVersion, accountKey: 'local' },
      invoke: request => completion(endpoint, 'local', model, request, '本机模型')
    })});
  }

  // Cloud accounts come from the host's resource service, never the request body.
  for (const { providerId, connectionId, configVersion, accountKey } of accounts) {
    const connection = { connectionId, configVersion, accountKey };
    if (!connectionId || configVersion == null || !accountKey) continue;
    // Legacy adapters read one process credential per provider. Never guess
    // which account owns it when multiple bindings are configured.
    if (accounts.filter(a => a.providerId === providerId).length !== 1) continue;
    if (providerId === 'moonshot' && kimiReady()) {
      const key = process.env.MOONSHOT_API_KEY;
      const modelId = process.env.KIMI_MODEL;
      agents.push(textAgent({ agentId: 'kimi', providerId, displayName: 'Kimi',
        modelId, connection, invoke: runKimi, metered: true,
        current: () => key === process.env.MOONSHOT_API_KEY && modelId === process.env.KIMI_MODEL }));
    }
    if (providerId === 'bailian' && direct) {
      agents.push({ ...textAgent({ agentId: 'dsh', providerId, displayName: '大肥鱼',
        modelId: direct.modelId, connection, invoke: direct.invoke, metered: true, current: () => true }), priced: true });
    } else if (providerId === 'bailian' && process.env.BAILIAN_API_KEY) {
      const key = process.env.BAILIAN_API_KEY;
      agents.push(textAgent({ agentId: 'dsh', providerId, displayName: '大肥鱼',
        modelId: bailianModel, connection, invoke: bailian, metered: true,
        current: () => key === process.env.BAILIAN_API_KEY }));
    }
  }
  return agents;
}
