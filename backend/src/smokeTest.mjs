import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  access,
  rm
} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { createRelayServer } from './server.mjs';
import { getBridgeHealth } from './bridges.mjs';

// 本次交付遵循纯文本输出要求，未在生成回复时运行终端命令。
// 只有本脚本实际完成全部断言和清理后，才会打印通过标记。
// 测试使用隔离的数据文件，不会污染正式工作台或调用真实外部客户端。

const PREFIX = '<'.repeat(3) + 'FILE: ';
const SUFFIX = '>'.repeat(3);
const END = '<'.repeat(3) + 'END_FILE' + SUFFIX;

let assertions = 0;

/** @param {unknown} condition @param {string} message @returns {asserts condition} */
function assert(condition, message) {
  if (!condition) {
    throw new Error(`断言失败：${message}`);
  }

  assertions += 1;
}

function equal(actual, expected, message) {
  assert(
    Object.is(actual, expected),
    `${message}\n期望 ${JSON.stringify(expected)}\n实际 ${JSON.stringify(actual)}`
  );
}

function fileBlock(relative, content) {
  return [
    `${PREFIX}${relative}${SUFFIX}`,
    content,
    END
  ].join('\n');
}

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }

    throw error;
  }
}

function pass(message) {
  console.log(`  ✓ ${message}`);
}

async function run() {
  const startedAt = Date.now();

  const temporaryRoot = await mkdtemp(
    path.join(os.tmpdir(), 'neko-gpt-relay-smoke-')
  );

  const dataFile = path.join(
    temporaryRoot,
    'isolated-data',
    'tasks.json'
  );

  const projectRoot = path.join(temporaryRoot, 'bootstrap-project');
  const workspace = path.join(temporaryRoot, '中文工作区');
  const gateWorkspace = path.join(temporaryRoot, 'gate-workspace');

  /** @type {Awaited<ReturnType<typeof createRelayServer>> | undefined} */
  let server;
  let streamReader;
  let streamController;
  let baseUrl;

  async function request(
    method,
    route,
    body,
    expectedStatus = 200
  ) {
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      headers: body === undefined
        ? {}
        : { 'Content-Type': 'application/json' },
      body: body === undefined
        ? undefined
        : JSON.stringify(body),
      signal: AbortSignal.timeout(30000)
    });

    const text = await response.text();
    let data = {};

    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(
          `${method} ${route} 返回非 JSON 响应：${text.slice(0, 500)}`
        );
      }
    }

    assert(
      response.status === expectedStatus,
      `${method} ${route} 应返回 ${expectedStatus}，` +
      `实际 ${response.status}\n${text.slice(0, 1000)}`
    );

    equal(
      response.headers.get('access-control-allow-origin'),
        null,
      `${method} ${route} CORS Origin`
    );

    equal(
      response.headers.get('access-control-allow-methods'),
      'GET, POST, PATCH, DELETE, OPTIONS',
      `${method} ${route} CORS Methods`
    );

    equal(
      response.headers.get('access-control-allow-headers'),
      'Content-Type',
      `${method} ${route} CORS Headers`
    );

    return data;
  }

  async function start() {
    server = await createRelayServer({
      port: 0,
      host: '127.0.0.1',
      projectRoot,
      dataFile,
      env: {}
    });

    const address = server.address();

    assert(
      address && typeof address === 'object' && address.port > 0,
      '临时服务器应成功绑定随机端口'
    );

    baseUrl = `http://127.0.0.1:${address.port}`;
  }

  async function closeStream() {
    if (streamReader) {
      await streamReader.cancel().catch(() => {});
      streamReader = undefined;
    }

    if (streamController) {
      streamController.abort();
      streamController = undefined;
    }
  }

  async function readTaskEvent(expectedId) {
    const decoder = new TextDecoder();
    let buffer = '';

    const timer = setTimeout(() => {
      streamController?.abort();
    }, 8000);

    try {
      while (true) {
        const { done, value } = await streamReader.read();

        if (done) {
          throw new Error('SSE 在收到任务更新前已关闭。');
        }

        buffer += decoder.decode(value, { stream: true });

        let boundary;

        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const event = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);

          if (!event.includes('event: task_updated')) {
            continue;
          }

          const dataLine = event
            .split('\n')
            .find(line => line.startsWith('data: '));

          if (!dataLine) {
            continue;
          }

          const payload = JSON.parse(dataLine.slice(6));

          if (payload.task?.id === expectedId) {
            return payload.task;
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    console.log('');
    console.log('🐾 Neko × GPT Relay Studio · Backend Smoke Test');
    console.log('--------------------------------------------------');

    await mkdir(projectRoot, { recursive: true });
    await start();

    const health = await request('GET', '/api/health');

    equal(health.ok, true, '健康检查应成功');
    equal(
      health.service,
      'neko-gpt-relay-backend',
      '服务标识应符合契约'
    );
    equal(health.version, '1.0.0', '版本应符合契约');
    equal(health.bridges.neko.connected, false, '隔离测试禁用真实 RPC');
    equal(
      health.bridges.neko.mode,
      'workspace-contract',
      '未配置 RPC 时应使用工作区契约'
    );
    equal(
      health.bridges.gpt.platform,
      process.platform,
      '应正确报告当前操作系统'
    );
    equal(
      health.bridges.gpt.clipboardSupported,
      process.platform === 'win32',
      '应正确报告剪贴板支持状态'
    );

    const mockedBridge = getBridgeHealth({
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
      ANTIGRAVITY_CSRF_TOKEN: 'smoke-test-placeholder'
    });

    equal(mockedBridge.neko.connected, true, 'RPC 环境变量识别');
    equal(
      mockedBridge.neko.mode,
      'antigravity-http-rpc',
      'RPC 模式识别'
    );

    assert(
      !JSON.stringify(mockedBridge).includes('smoke-test-placeholder'),
      '健康检查不得泄露 CSRF Token'
    );

    pass('健康检查与桥接环境识别');

    await request('OPTIONS', '/api/tasks', undefined, 204);
    await request('GET', '/api/not-found', undefined, 404);

    pass('CORS 预检与错误响应');

    const initial = await request('GET', '/api/tasks');

    assert(Array.isArray(initial.tasks), 'tasks 应为数组');

    const seed = initial.tasks.find(
      task => task.id === 'task-bootstrap-001'
    );

    assert(seed, '应自动创建自举种子任务');

    equal(
      seed.title,
      '自举任务 #001：打造 Neko × GPT 双姝接力工坊',
      '种子任务标题'
    );

    equal(seed.stage, 'IN_REVIEW', '种子任务应位于终审台');
    equal(
      seed.workspacePath,
      path.resolve(projectRoot),
      '种子任务工作区应为项目绝对路径'
    );

    for (const artifact of [
      'ARCHITECTURE.md',
      'API_CONTRACT.md',
      'frontend/src/App.tsx',
      'backend/src/server.mjs',
      'backend/src/smokeTest.mjs'
    ]) {
      assert(
        seed.artifacts.some(item => item.path === artifact),
        `种子任务应包含 ${artifact}`
      );
    }

    assert(await exists(dataFile), '应自动建立持久化文件');

    pass('首次启动种子化与终审台初始化');

    streamController = new AbortController();

    const streamResponse = await fetch(`${baseUrl}/api/events`, {
      signal: streamController.signal
    });

    equal(streamResponse.status, 200, 'SSE 应连接成功');

    assert(
      streamResponse.headers.get('content-type')?.includes('text/event-stream'),
      'SSE Content-Type 正确'
    );

    streamReader = streamResponse.body.getReader();

    const created = await request(
      'POST',
      '/api/tasks',
      {
        title: '自动化冒烟测试 · 中文与文件落盘',
        command: '创建一个导出中文字符串的 Node.js 模块。',
        workspacePath: workspace,
        handoffMode: 'auto',
        needsFrontend: false,
        gptTarget: 'web'
      },
      201
    );

    const taskId = created.task.id;
    const taskRoute = `/api/tasks/${encodeURIComponent(taskId)}`;

    assert(taskId.startsWith('task-'), '新任务应具有有效 ID');

    equal(
      created.task.stage,
      'NEKO_WORKING',
      '创建任务后应进入猫猫阶段'
    );

    equal(
      created.task.needsFrontend,
      false,
      '应保留无需前端的配置'
    );

    const brief = await readFile(
      path.join(workspace, '.relay', 'NEKO_BRIEF.md'),
      'utf8'
    );

    assert(
      brief.includes('创建一个导出中文字符串的 Node.js 模块。'),
      '派单书应完整保存中文需求'
    );

    assert(
      brief.includes(taskId),
      '派单书应包含任务 ID'
    );

    pass('创建临时工作区、中文派单书与任务持久化');

    const eventTask = await readTaskEvent(taskId);

    equal(eventTask.stage, 'NEKO_WORKING', 'SSE 应携带最新任务状态');

    await closeStream();

    pass('SSE task_updated 实时广播');

    const patched = await request(
      'PATCH',
      taskRoute,
      {
        handoffMode: 'auto',
        needsFrontend: true,
        gptTarget: 'desktop',
        reviewChecklist: [
          {
            id: 'smoke',
            label: '检查中文与语法',
            checked: false
          }
        ]
      }
    );

    equal(patched.task.needsFrontend, true, 'PATCH 前端开关');
    equal(patched.task.gptTarget, 'desktop', 'PATCH GPT 目标端');
    equal(
      patched.task.reviewChecklist[0].label,
      '检查中文与语法',
      'PATCH 验收清单'
    );

    await request(
      'PATCH',
      taskRoute,
      { stage: 'APPROVED' },
      400
    );

    pass('任务配置更新与禁止直接篡改阶段');

    const fence = '`'.repeat(3);

    const rawResponse = [
      '以下为完整交付文件。',
      '',
      fileBlock(
        'src/hello.mjs',
        [
          `${fence}javascript`,
          "export const greeting = '你好，猫猫与 GPT！';",
          fence
        ].join('\n')
      ),
      '',
      fileBlock(
        'src/math.js',
        'const answer = 40 + 2;\nconsole.log(answer);'
      ),
      '',
      fileBlock(
        'docs/README.md',
        '# 接力测试\n\n中文内容已成功写入。'
      )
    ].join('\r\n');

    const applied = await request(
      'POST',
      `${taskRoute}/gpt-apply`,
      {
        rawResponse,
        gptSummary: '已交付三个测试文件。',
        runSmokeCheck: true
      }
    );

    equal(applied.task.stage, 'IN_REVIEW', '落盘后应进入终审');
    equal(applied.writtenFiles.length, 3, '应写入三个文件');
    equal(applied.smokeCheckPassed, true, '有效 JS 应通过语法检查');
    equal(applied.smokeChecks.length, 2, '仅检查 JS 和 MJS 文件');

    assert(
      applied.task.artifacts.some(
        item => item.path === 'src/hello.mjs' && item.author === 'gpt'
      ),
      '落盘文件应登记为 GPT 产物'
    );

    const helloFile = await readFile(
      path.join(workspace, 'src', 'hello.mjs'),
      'utf8'
    );

    assert(helloFile.includes('你好，猫猫与 GPT！'), 'UTF-8 内容应完整');

    assert(
      !helloFile.includes(fence),
      '文件内部的外层 Markdown 围栏应被剥离'
    );

    const preview = await request(
      'GET',
      `${taskRoute}/file?path=${encodeURIComponent('src/hello.mjs')}`
    );

    equal(preview.path, 'src/hello.mjs', '文件预览路径');
    equal(preview.content, helloFile, '文件预览内容');

    pass('多文件解包、Markdown 围栏剥离、中文落盘与 node --check');

    const evilFile = path.join(temporaryRoot, 'evil.js');

    await request(
      'POST',
      `${taskRoute}/gpt-apply`,
      {
        rawResponse: fileBlock('../evil.js', 'console.log("escape");'),
        runSmokeCheck: true
      },
      400
    );

    assert(
      !(await exists(evilFile)),
      '路径穿越文件不得出现在工作区外'
    );

    await request(
      'POST',
      `${taskRoute}/gpt-apply`,
      {
        rawResponse: [
          fileBlock('src/should-not-exist.js', 'console.log(1);'),
          fileBlock('..\\evil.js', 'console.log(2);')
        ].join('\n')
      },
      400
    );

    assert(
      !(await exists(path.join(workspace, 'src', 'should-not-exist.js'))),
      '整批校验失败时不得提前写入合法文件'
    );

    await request(
      'POST',
      `${taskRoute}/gpt-apply`,
      {
        rawResponse: fileBlock('C:\\outside\\evil.js', 'console.log(3);')
      },
      400
    );

    await request(
      'POST',
      `${taskRoute}/gpt-apply`,
      {
        rawResponse: fileBlock('src/\0evil.js', 'console.log(4);')
      },
      400
    );

    await request(
      'GET',
      `${taskRoute}/file?path=${encodeURIComponent('../evil.js')}`,
      undefined,
      400
    );

    await request(
      'GET',
      `${taskRoute}/file?path=${encodeURIComponent('missing.txt')}`,
      undefined,
      404
    );

    await request(
      'POST',
      `${taskRoute}/gpt-apply`,
      {
        rawResponse: '这是一段没有文件标记的回复。'
      },
      400
    );

    pass('路径穿越、Windows 绝对路径、空字节与非法回复拦截');

    const approved = await request(
      'POST',
      `${taskRoute}/review`,
      {
        decision: 'approve',
        expectedUpdatedAt: applied.task.updatedAt,
        checklist: applied.task.reviewChecklist.map(item => ({...item, checked:true})),
        note: '冒烟测试终审通过。'
      }
    );

    equal(approved.task.stage, 'APPROVED', '终审通过状态');
    equal(
      approved.task.reviewNote,
      '冒烟测试终审通过。',
      '终审意见应持久化'
    );

    pass('终审批准与意见保存');

    const gated = await request(
      'POST',
      '/api/tasks',
      {
        title: '阶段审批模式测试',
        command: '根据架构和接口文档完成第二棒。',
        workspacePath: gateWorkspace,
        handoffMode: 'gate',
        needsFrontend: false,
        gptTarget: 'web'
      },
      201
    );

    const gateRoute = `/api/tasks/${gated.task.id}`;

    await writeFile(
      path.join(gateWorkspace, 'ARCHITECTURE.md'),
      '# 架构说明\n\n采用 Node.js 原生模块。',
      'utf8'
    );

    await writeFile(
      path.join(gateWorkspace, 'API_CONTRACT.md'),
      '# 接口契约\n\nGET /api/health',
      'utf8'
    );

    const completed = await request(
      'POST',
      `${gateRoute}/neko-complete`,
      {
        nekoSummary: '已完成架构与接口文档。',
        needsFrontend: false,
        artifacts: [
          {
            path: 'ARCHITECTURE.md',
            kind: 'doc',
            summary: '架构说明'
          },
          {
            path: 'API_CONTRACT.md',
            kind: 'doc',
            summary: '接口契约'
          }
        ],
        autoLaunchGpt: false
      }
    );

    equal(
      completed.task.stage,
      'WAITING_HANDOFF_APPROVAL',
      '阶段审批模式应停在交接卡点'
    );

    assert(
      completed.task.handoffPrompt.includes('采用 Node.js 原生模块。'),
      '交接包应包含架构文档摘录'
    );

    assert(
      completed.task.handoffPrompt.includes('GET /api/health'),
      '交接包应包含接口契约摘录'
    );

    assert(
      completed.task.handoffPrompt.includes(PREFIX),
      '交接包应包含 FILE 输出协议'
    );

    const handoffFile = await readFile(
      path.join(gateWorkspace, 'HANDOFF_TO_GPT.md'),
      'utf8'
    );

    equal(
      handoffFile,
      completed.task.handoffPrompt,
      '磁盘交接包应与任务内容一致'
    );

    const handedOff = await request(
      'POST',
      `${gateRoute}/handoff-to-gpt`,
      {
        launchClient: false,
        copyToClipboard: false,
        target: 'web'
      }
    );

    equal(handedOff.task.stage, 'GPT_WORKING', '批准后进入 GPT 阶段');
    equal(handedOff.copied, false, '测试不得修改系统剪贴板');
    equal(handedOff.launched, false, '测试不得打开外部客户端');

    pass('阶段审批、文档摘录、目录树与交接包生成');

    const invalidSyntax = await request(
      'POST',
      `${gateRoute}/gpt-apply`,
      {
        rawResponse: fileBlock('broken.mjs', 'export const broken = ;'),
        gptSummary: '语法失败分支测试',
        runSmokeCheck: true
      }
    );

    equal(
      invalidSyntax.smokeCheckPassed,
      false,
      '语法错误必须被检测出来'
    );

    equal(
      invalidSyntax.task.stage,
      'IN_REVIEW',
      '语法检查失败后应保留交付记录供终审处理'
    );

    assert(
      invalidSyntax.smokeChecks[0].message.length > 0,
      '语法失败应返回诊断信息'
    );

    const rejectedGpt = await request(
      'POST',
      `${gateRoute}/review`,
      {
        decision: 'reject_to_gpt',
        note: '请修复 broken.mjs 的语法错误。'
      }
    );

    equal(
      rejectedGpt.task.stage,
      'GPT_WORKING',
      '退回 GPT 应进入 GPT_WORKING'
    );

    assert(
      rejectedGpt.task.handoffPrompt
        .slice(0, 150)
        .includes('请修复 broken.mjs 的语法错误。'),
      'GPT 返工意见应置顶'
    );

    const fixed = await request(
      'POST',
      `${gateRoute}/gpt-apply`,
      {
        rawResponse: fileBlock('broken.mjs', 'export const fixed = true;'),
        gptSummary: '已修复语法错误。',
        runSmokeCheck: true
      }
    );

    equal(fixed.smokeCheckPassed, true, '修复后语法检查应通过');

    const rejectedNeko = await request(
      'POST',
      `${gateRoute}/review`,
      {
        decision: 'reject_to_neko',
        note: '请补充架构文档。'
      }
    );

    equal(
      rejectedNeko.task.stage,
      'NEKO_WORKING',
      '退回猫猫应进入 NEKO_WORKING'
    );

    const revisedBrief = await readFile(
      path.join(gateWorkspace, '.relay', 'NEKO_BRIEF.md'),
      'utf8'
    );

    assert(
      revisedBrief.includes('请补充架构文档。'),
      '返工意见应同步写入猫猫派单书'
    );

    pass('语法失败诊断、GPT 返工与猫猫返工');

    const listed = await request('GET', '/api/tasks');

    equal(listed.tasks.length, 3, '隔离数据应包含种子及两个临时任务');

    for (let index = 1; index < listed.tasks.length; index += 1) {
      assert(
        listed.tasks[index - 1].updatedAt >= listed.tasks[index].updatedAt,
        '任务列表应按 updatedAt 倒序排列'
      );
    }

    await server.shutdown();
    server = undefined;

    await start();

    const restored = await request('GET', '/api/tasks');

    equal(restored.tasks.length, 3, '重启后不应重复创建种子任务');

    const restoredApproved = restored.tasks.find(
      task => task.id === taskId
    );

    equal(
      restoredApproved?.stage,
      'APPROVED',
      '服务重启后应恢复已批准任务'
    );

    equal(
      restoredApproved?.reviewNote,
      '冒烟测试终审通过。',
      '服务重启后应恢复终审意见'
    );

    const persisted = JSON.parse(await readFile(dataFile, 'utf8'));

    assert(
      Array.isArray(persisted) && persisted.length === 3,
      '磁盘 JSON 应合法且包含全部任务'
    );

    pass('任务倒序、JSON 持久化与服务重启恢复');
  } finally {
    await closeStream();

    if (server) {
      await server.shutdown();
    }

    await rm(temporaryRoot, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 150
    });
  }

  assert(
    !(await exists(temporaryRoot)),
    '测试临时目录应清理完成'
  );

  const duration = Date.now() - startedAt;

  console.log('--------------------------------------------------');
  console.log(`[SMOKE TEST PASSED] ${assertions} assertions · ${duration} ms`);
  console.log('✓ 临时服务器已关闭，测试工作区已清理。');
  console.log('✓ 正式 data/tasks.json 未被修改。');
  console.log('✓ 未调用真实 Antigravity RPC、剪贴板或 Codex 客户端。');
  console.log('');
}

run().catch(error => {
  console.error('');
  console.error('[SMOKE TEST FAILED]');
  console.error(error.stack || error.message || error);
  process.exitCode = 1;
});
