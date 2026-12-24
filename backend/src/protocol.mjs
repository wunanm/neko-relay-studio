import { spawn } from 'node:child_process';
import { runtimePaths } from './localPaths.mjs';
import path from 'node:path';
import { statSync } from 'node:fs';
import { runNeko } from './agents.mjs';
import { runKimi } from './kimi.mjs';
import { httpError } from './store.mjs';

export const nekoAcpReady = () => !!runtimePaths.agy;
function configuration() {
  const file = process.env.RELAY_ACP_EXE;
  if (!file || !path.isAbsolute(file) || !statSync(file, { throwIfNoEntry: false })?.isFile())
    throw Error('未配置本地 ACP 程序');
  const args = JSON.parse(process.env.RELAY_ACP_ARGS || '[]');
  if (!Array.isArray(args) || args.some((x) => typeof x !== 'string'))
    throw Error('ACP 参数需要字符串数组');
  return { file, args };
}
export function acpReady() {
  try {
    configuration();
    return true;
  } catch {
    return false;
  }
}

// One temporary session per request. Only a trusted, locally configured executable is allowed.
export async function acpText({ onDelta, workspacePath, signal, handoffPrompt, model=undefined, program=undefined, probe=false }) {
  const { file, args } = program ?? (
    model === 'neko-acp'
      ? { file: runtimePaths.agy, args: ['acp', '--disable-telemetry'] }
      : configuration());
  if (!file) throw Error('未找到猫猫 agy，请在本机安装或配置 NEKO_AGY_PATH。');
  const stop = AbortSignal.any([signal, AbortSignal.timeout(180000)]);
  stop.throwIfAborted();
  const child = spawn(file, args, {
    cwd: workspacePath,
    env:program?.env,
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'ignore']
  });
  let id = 0,
    pending,
    failure,
    session,
    text = '',
    buffer = '',
    usage;
  const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  function fail(error) {
    failure = error;
    pending?.reject(error);
    child.kill();
  }
  function abort() {
    fail(stop.reason);
  }
  stop.addEventListener('abort', abort, { once: true });
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.on('close', () => fail(Error('ACP 进程已结束')));
  function rpc(method, params) {
    if (failure) throw failure;
    return new Promise((resolve, reject) => {
      pending = { resolve, reject, id: ++id };
      send({ id, method, params });
    });
  }
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    try {
      buffer += chunk;
      if (buffer.length > 4000000) throw Error();
      let n;
      while ((n = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, n).trim();
        buffer = buffer.slice(n + 1);
        if (!line) continue;
        const m = JSON.parse(line);
        if (m.jsonrpc !== '2.0') throw Error();
        if (m.method && m.id != null) {
          send(
            m.method === 'session/request_permission'
              ? { id: m.id, result: { outcome: { outcome: 'cancelled' } } }
              : { id: m.id, error: { code: -32601, message: 'Unsupported' } }
          );
        } else if (m.method === 'session/update' && session && m.params?.sessionId === session) {
          const u = m.params.update;
          if (
            u.sessionUpdate === 'agent_message_chunk' &&
            u.content?.type === 'text' &&
            typeof u.content.text === 'string'
          )
          {
            text += u.content.text;
            onDelta?.({ type: 'message_delta', textDelta: u.content.text });
          }
          if (text.length > 2000000) throw Error();
        } else if (pending && m.id === pending.id) {
          if (m.error) pending.reject(Error('ACP 请求失败 ' + Number(m.error.code)));
          else pending.resolve(m.result);
          pending = null;
        }
      }
    } catch {
      fail(Error('ACP 数据格式或长度异常'));
    }
  });
  try {
    const init = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
    if (init?.protocolVersion !== 1) throw Error('需要 ACP v1');
    if(probe)return {name:String(init.agentInfo?.name||'已连接').slice(0,80)};
    session = (await rpc('session/new', { cwd: workspacePath, mcpServers: [] }))?.sessionId;
    if (typeof session !== 'string' || !session) throw Error('未创建 ACP 会话');
    const result = await rpc('session/prompt', {
      sessionId: session,
      prompt: [{ type: 'text', text: handoffPrompt }]
    });
    if (result?.stopReason !== 'end_turn') throw Error('ACP 未正常完成本轮');
    if (result.usage)
      usage = { input: result.usage.inputTokens, output: result.usage.outputTokens };
    return { rawResponse: text, usage };
  } finally {
    stop.removeEventListener('abort', abort);
    child.stdin.end();
    child.kill();
  }
}

export function agentPort({ executeModel, worker, neko = runNeko, kimi = runKimi, acp = acpText }) {
  const routes = [
    ['dsh', (m) => m === 'dsh', worker],
    ['moonshot', (m) => m === 'kimi', kimi],
    ['antigravity', (m) => m === 'neko' || m.startsWith('neko:'), neko],
    ['acp', (m) => m === 'acp' || m === 'neko-acp', acp],
    ['codex', () => true, executeModel]
  ];
  return async (request) => {
    request.signal.throwIfAborted();
    const [provider, , run] = routes.find(([, accept]) => accept(request.model));
    if (!run) throw Error('未配置 ' + provider);
    const answer = await run(request);
    request.signal.throwIfAborted();
    if (typeof answer?.rawResponse !== 'string' || !answer.rawResponse.trim())
      throw Error(provider + ' 未返回文本');
    const u = answer.usage;
    const usage = [u?.input, u?.output].every((n) => Number.isSafeInteger(n) && n >= 0)
      ? { input: u.input, output: u.output }
      : undefined;
    return { provider, model: request.model, rawResponse: answer.rawResponse, usage };
  };
}

export function budget(team, defaultModel) {
  const n = new Set(
    team.members || [team.planner || defaultModel, team.worker, team.reviewer || defaultModel]
  ).size;
  const meeting = !team.solo && team.meeting && n > 1 ? n : 0;
  const fixes = team.maxFixes * 2;
  const base = 3 + meeting + fixes;
  const reserve = team.difficulty === 'hard' ? 2 : 1;
  const limit = team.cap ?? null;
  if (limit !== null && (!Number.isSafeInteger(limit) || limit < base))
    throw httpError(400, '本轮至少需要 ' + base + ' 次调用，手动上限须为整数');
  return { base, meeting, fixes, estimate: base + reserve, limit };
}
// Older tasks used a generated numeric limit. Only an explicit cap is binding.
export const callLimit = (team) => team.cap ?? Infinity;
