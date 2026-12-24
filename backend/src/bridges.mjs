import {childEnv} from './runtimeSafety.mjs';
import { jsonLines, outputEvents } from './streams.mjs';
import { codexStream } from './codexStream.mjs';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { NEKO_MODEL_CATALOG, DEFAULT_GPT_MODEL_CATALOG, REASONING_EFFORTS } from './store.mjs';

const CODEX_MODEL = 'gpt-6.3-astra';
const MAX_CODEX_OUTPUT = 20 * 1024 * 1024;
const SAFE_MODEL_ID_REGEX = /^[a-zA-Z0-9._-]{2,64}$/;

export function isValidGptModelId(value) {
  return typeof value === 'string' && SAFE_MODEL_ID_REGEX.test(value.trim());
}

const commonEfforts = REASONING_EFFORTS.slice(0, 4);
export function supportedEfforts(entry) {
  const rows = entry?.supported_reasoning_levels;
  if (!Array.isArray(rows)) return commonEfforts;
  const levels = REASONING_EFFORTS.filter((e) => rows.some((v) => (v?.effort ?? v) === e));
  return levels.length ? levels : commonEfforts;
}
export async function checkEffort(model, effort) {
  const catalog = await loadAvailableModels();
  const selected = catalog.gptModels.find((m) => m.id === model);
  const levels = selected?.efforts ?? commonEfforts;
  if (!levels.includes(effort))
    throw Object.assign(Error(model + ' 不支持该推理强度，请选择 ' + levels.join(' / ')), {
      status: 400
    });
  return effort;
}
export async function loadAvailableModels() {
  /** @type {Map<string, {id:string, label:string, tagline:string, defaultEffort:string,
   *   efforts:string[], hidden?:boolean, contextWindow?:number}>} */
  const gptMap = new Map(
    DEFAULT_GPT_MODEL_CATALOG.map((item) => [item.id, { ...item, efforts: commonEfforts }])
  );

  try {
    const cachePath = path.join(os.homedir(), '.codex', 'models_cache.json');
    const raw = await readFile(cachePath, 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : parsed?.models || [];

    for (const entry of list) {
      const slug = String(entry?.slug || entry?.id || '').trim();
      if (!slug || slug === 'codex-auto-review' || !isValidGptModelId(slug)) {
        continue;
      }
      if (!gptMap.has(slug)) {
        gptMap.set(slug, {
          id: slug, efforts: commonEfforts,
          label: String(entry?.display_name || entry?.name || slug),
          tagline: String(entry?.description || 'Codex 可用模型'),
          defaultEffort: REASONING_EFFORTS.includes(entry?.default_reasoning_level)
            ? entry.default_reasoning_level
            : 'medium'
        });
      }
      const item = gptMap.get(slug);
      item.efforts = supportedEfforts(entry);
      item.hidden = entry.visibility === 'hide';
      if (Number.isFinite(entry?.context_window) && entry.context_window > 0) {
        const pct = Number(entry?.effective_context_window_percent);
        item.contextWindow = Math.round(
          entry.context_window * (pct > 0 && pct <= 100 ? pct / 100 : 1)
        );
      }
      if (!item.efforts.includes(item.defaultEffort)) item.defaultEffort = item.efforts[0];
    }
  } catch {
    // 若本机无 models_cache.json 则直接使用内置精选目录
  }

  return {
    nekoModels: NEKO_MODEL_CATALOG,
    gptModels: Array.from(gptMap.values()),
    reasoningEfforts: commonEfforts
  };
}

export function getBridgeHealth(env = process.env) {
  const connected = Boolean(
    env.ANTIGRAVITY_LS_ADDRESS?.trim() && env.ANTIGRAVITY_CSRF_TOKEN?.trim()
  );

  return {
    neko: {
      connected,
      mode: connected ? 'antigravity-http-rpc' : 'workspace-contract',
      lsAddress: connected ? env.ANTIGRAVITY_LS_ADDRESS.trim() : null
    },
    gpt: {
      mode: 'chatgpt-desktop-web-bridge',
      platform: process.platform,
      clipboardSupported: process.platform === 'win32'
    }
  };
}

export async function wakeNeko(task, brief, env = process.env) {
  const health = getBridgeHealth(env);

  if (!health.neko.connected) {
    return {
      connected: false,
      success: false,
      message: '已写入工作区派单书，等待猫猫读取。'
    };
  }

  const address = env.ANTIGRAVITY_LS_ADDRESS.trim();
  const token = env.ANTIGRAVITY_CSRF_TOKEN.trim();

  try {
    const base = /^https?:\/\//i.test(address) ? address : `http://${address}`;

    const url = new URL('/product.v1.ConversationService/CreateConversation', base);

    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Antigravity 服务地址无效。');
    }

    const nekoSpec =
      NEKO_MODEL_CATALOG.find((item) => item.id === task.nekoModel);
    if (!nekoSpec) return {connected:true,success:false,message:'当前目录不包含旧任务的模型，请先重新选择。'};

    const basePayload = {
      title: `[Relay · ${nekoSpec.label}] ${task.title}`,
      tags: ['neko-gpt-relay', task.id, nekoSpec.id],
      prompt: [{ text: brief }]
    };

    if (env.ANTIGRAVITY_PROJECT_ID?.trim()) {
      basePayload.projectId = env.ANTIGRAVITY_PROJECT_ID.trim();
    }

    const sendCreate = async (modelValue) => {
      const bodyObj = modelValue ? { ...basePayload, model: modelValue } : basePayload;
      return fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': token
        },
        body: JSON.stringify(bodyObj),
        signal: AbortSignal.timeout(8000),
        redirect: 'error'
      });
    };

    // A rejected request is never permission to retry with a different model.
    const response = await sendCreate(nekoSpec.rpcModel);

    await response.body?.cancel().catch(() => {});

    if (!response.ok) {
      return {
        connected: true,
        success: false,
        message: `Antigravity RPC 返回 HTTP ${response.status}，` + '已保留 .relay/NEKO_BRIEF.md。'
      };
    }

    return {
      connected: true,
      success: true,
      message: 'Antigravity 已接收创建会话请求。'
    };
  } catch (error) {
    const reason = error.name === 'TimeoutError' ? '请求超时' : '无法连接或 RPC 请求未被接受';

    return {
      connected: true,
      success: false,
      message: `Antigravity ${reason}，请通过工作区派单书继续。`
    };
  }
}

/**
 * @param {string} executable
 * @param {string[]} args
 * @param {{input?:string, timeout?:number, env?:NodeJS.ProcessEnv, windowsVerbatimArguments?:boolean,
 *   ignoreExitCode?:boolean, signal?:AbortSignal, onOutput?:(chunk:{stream:string,text:string})=>void}} [options]
 */
function runProcess(
  executable,
  args,
  {
    input = '',
    timeout = 15000,
    env = process.env,
    windowsVerbatimArguments = false,
    ignoreExitCode = false,
    onOutput,
    signal
  } = {}
) {
  return new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let stderr = '';
    let timedOut = false;
    let timer;

    function finish(error, result) {
      if (settled) return;

      settled = true;

      if (timer) {
        clearTimeout(timer);
      }

      if (error) {
        reject(error);
      } else {
        resolve(result);
      }
    }

    try {
      child = spawn(executable, args, {
        windowsHide: true,
        windowsVerbatimArguments,
        env,
        shell: false,
        stdio: ['pipe', onOutput ? 'pipe' : 'ignore', 'pipe'],
        signal
      });
    } catch (error) {
      finish(error);
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeout);

    timer.unref();

    if (onOutput && child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        try {
          onOutput({ stream: 'stdout', text: chunk });
        } catch {
          // ignore listener error
        }
      });
    }

    child.stderr.setEncoding('utf8');

    child.stderr.on('data', (chunk) => {
      if (stderr.length < 8000) {
        stderr += chunk.slice(0, 8000 - stderr.length);
      }
      if (onOutput) {
        try {
          onOutput({ stream: 'stderr', text: chunk });
        } catch {
          // ignore listener error
        }
      }
    });

    child.once('error', (error) => {
      finish(error);
    });

    child.once('close', (code, exitSignal) => {
      if (timedOut) {
        finish(new Error(`进程执行超时：${executable}`));
        return;
      }

      if (code !== 0 && !ignoreExitCode) {
        const message = stderr.trim() || `${executable} 退出码 ${code ?? exitSignal}`;

        finish(Object.assign(new Error(message.slice(0, 4000)), {exitCode: code}));
        return;
      }

      finish(null, {
        code,
        stderr: stderr.trim()
      });
    });

    child.stdin.on('error', (error) => {
      if (!('code' in error) || (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED')) {
        child.kill();
        finish(error);
      }
    });

    child.stdin.end(Buffer.from(input, 'utf8'));
  });
}

export async function copyToClipboard(text) {
  if (process.platform !== 'win32') {
    return {
      success: false,
      message: '当前平台未启用 Windows 剪贴板桥接，请手动复制交接包。'
    };
  }

  const command = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)',
    'Set-Clipboard -Value ([Console]::In.ReadToEnd())'
  ].join('; ');

  try {
    await runProcess(
      'powershell',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
      {
        input: text,
        timeout: 15000
      }
    );

    return {
      success: true,
      message: 'GPT 交接包已复制到 Windows 剪贴板。'
    };
  } catch (error) {
    return {
      success: false,
      message: `剪贴板复制失败：${error.message.slice(0, 500)}。` + '可手动复制 HANDOFF_TO_GPT.md。'
    };
  }
}

export async function launchChatGPT(target) {
  if (!['desktop', 'web'].includes(target)) {
    return {
      success: false,
      message: '不支持的 ChatGPT 启动目标。'
    };
  }

  if (process.platform !== 'win32') {
    return {
      success: false,
      message: '当前平台未启用 Windows 客户端自动启动。'
    };
  }

  const destination = target === 'desktop' ? 'chatgpt://' : 'https://chatgpt.com/';

  try {
    await runProcess('cmd.exe', ['/d', '/c', 'start', '""', `"${destination}"`], {
      windowsVerbatimArguments: true,
      ignoreExitCode: true,
      timeout: 12000
    });

    return {
      success: true,
      message:
        target === 'desktop'
          ? '已向 Windows 提交 ChatGPT 桌面端启动请求。'
          : '已向 Windows 提交 ChatGPT 网页打开请求。'
    };
  } catch (error) {
    return {
      success: false,
      message: `启动客户端失败：${error.message.slice(0, 500)}`
    };
  }
}

async function executeCodex({
  images = [],
  workspacePath,
  outputFile,
  prompt,
  model = CODEX_MODEL,
  reasoningEffort = 'high',
  meter = false,
  onOutput,
  proxyPort,
  signal
}) {
  const chosenModel = isValidGptModelId(model) ? model.trim() : CODEX_MODEL;
  const chosenEffort = REASONING_EFFORTS.includes(reasoningEffort) ? reasoningEffort : 'high';

  const args = [
    'exec',
    ...(meter ? ['--json', '--sandbox', 'read-only'] : []),
    '--ignore-user-config',
    '--skip-git-repo-check',
    '-m',
    chosenModel,
    '-c',
    `model_reasoning_effort="${chosenEffort}"`,
    ...images.flatMap(file => ['-i',file]),
    '-C',
    workspacePath,
    '-o',
    outputFile,
    '-'
  ];

  const proxy = proxyPort ? 'http://127.0.0.1:' + proxyPort : '';
  const options = {
    env: proxy
      ? {
          ...childEnv('CODEX_HOME','OPENAI_API_KEY','HTTP_PROXY','HTTPS_PROXY','NO_PROXY'),
          HTTP_PROXY: proxy,
          HTTPS_PROXY: proxy,
          NO_PROXY: '127.0.0.1,localhost,::1'
        }
      : childEnv('CODEX_HOME','OPENAI_API_KEY','HTTP_PROXY','HTTPS_PROXY','NO_PROXY'),
    input: prompt,
    timeout: 30 * 60 * 1000,
    onOutput,
    signal
  };

  if (process.platform !== 'win32') {
    await runProcess('codex', args, options);
    return;
  }

  // Windows 原生可执行文件优先；npm 安装时可能只有 codex.cmd。
  try {
    await runProcess('codex.exe', args, options);
    return;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }

  if (/["\r\n\0]/.test(workspacePath + outputFile)) {
    throw new Error('Codex 工作区或输出文件路径无效。');
  }

  // 固定命令模板，用户的提示词只通过 stdin 传输。
  // 路径通过环境变量传入，避免将工作区文本拼接进命令。
  const command =
    '"codex.cmd exec --ignore-user-config --skip-git-repo-check ' +
    (meter ? '--json --sandbox read-only ' : '') +
    `-m ${chosenModel} -c model_reasoning_effort=""${chosenEffort}"" ` +
    images.map((_,i) => '-i "%NEKO_IMAGE_' + i + '%" ').join('') +
    '-C "%RELAY_CODEX_WORKSPACE%" -o "%RELAY_CODEX_OUTPUT%" -"';

  await runProcess('cmd.exe', ['/d', '/v:off', '/s', '/c', command], {
    ...options,
    windowsVerbatimArguments: true,
    env: {
      ...options.env,
      ...Object.fromEntries(images.map((file,i) => ['NEKO_IMAGE_'+i,file])),
      RELAY_CODEX_WORKSPACE: workspacePath,
      RELAY_CODEX_OUTPUT: outputFile
    }
  });
}

/**
 * @param {{images?: string[], workspacePath:string, handoffPrompt:string, model?:string,
 *   reasoningEffort?:string, meter?:boolean, proxyPort?:number, signal?:AbortSignal,
 *   onDelta?:(event:object)=>void, onOutput?:(chunk:{stream:string,text:string})=>void}} input
 */
export async function runCodexBridge({
  images = [],
  onDelta,
  workspacePath,
  handoffPrompt,
  model = CODEX_MODEL,
  reasoningEffort = 'high',
  meter = false,
  onOutput,
  proxyPort,
  signal
}) {
  if (!handoffPrompt?.trim()) {
    throw new Error('交接包为空，无法启动 Codex。');
  }

  const chosenModel = isValidGptModelId(model) ? model.trim() : CODEX_MODEL;
  const chosenEffort = REASONING_EFFORTS.includes(reasoningEffort) ? reasoningEffort : 'high';

  if (meter && onDelta) {
    const result = await codexStream({ images, workspacePath, handoffPrompt, onDelta, signal, proxyPort,
      model: chosenModel, reasoningEffort: chosenEffort });
    if (result) return result;
  }
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'neko-gpt-codex-'));

  const outputFile = path.join(temporaryDirectory, 'codex-response.txt');

  let usage;
  const emit = outputEvents('codex', onDelta);
  const parse = jsonLines(e => {
    emit(e);
    const u = e.usage;
    if (e.type === 'turn.completed' && Number.isSafeInteger(u?.input_tokens) &&
        Number.isSafeInteger(u?.output_tokens)) {
      usage ??= { input: 0, output: 0 };
      usage.input += u.input_tokens;
      usage.output += u.output_tokens;
      if (Number.isSafeInteger(u?.cached_input_tokens) && u.cached_input_tokens >= 0) {
        usage.cached = (usage.cached || 0) + u.cached_input_tokens;
      }
    }
  });
  const count = ({ stream, text }) => { if (stream === 'stdout') parse(text); };
  try {
    await executeCodex({
      images,
      workspacePath,
      outputFile,
      prompt: handoffPrompt,
      model: chosenModel,
      reasoningEffort: chosenEffort,
      meter,
      onOutput: meter ? count : onOutput,
      proxyPort,
      signal
    });

    if (meter) parse('\n');
    if (signal?.aborted) {
      throw new Error('Codex 接力任务已取消。');
    }

    let info;

    try {
      info = await stat(outputFile);
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw new Error('Codex 已结束，但没有生成最终回复文件。');
      }

      throw error;
    }

    if (!info.isFile() || info.size === 0) {
      throw new Error('Codex 返回了空回复。');
    }

    if (info.size > MAX_CODEX_OUTPUT) {
      throw new Error('Codex 回复超过 20 MiB 限制。');
    }

    const rawResponse = await readFile(outputFile, 'utf8');

    if (!rawResponse.trim()) {
      throw new Error('Codex 回复不包含有效文本。');
    }

    return {
      model: chosenModel,
      reasoningEffort: chosenEffort,
      usage,
      rawResponse
    };
  } finally {
    await rm(temporaryDirectory, {
      recursive: true,
      force: true
    }).catch(() => {});
  }
}

export { CODEX_MODEL };
