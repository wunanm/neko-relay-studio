import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  readdir,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  createLogHub,
  ensureGitBaseline,
  createIsolatedLaneWorkspace,
  computeUnifiedDiff,
  adoptLaneToMain,
  formatInlineCommentsForPrompt,
} from './orcaEngine.mjs';

const execFileAsync = promisify(execFile);

async function git(workspacePath, args) {
  const env = { ...process.env };

  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_NAMESPACE',
  ]) {
    delete env[key];
  }

  const { stdout } = await execFileAsync(
    'git',
    ['-C', workspacePath, ...args],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...env,
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
      },
    },
  );

  return stdout.trim();
}

async function put(root, relativePath, content) {
  const absolutePath = path.join(root, relativePath);

  await mkdir(path.dirname(absolutePath), {
    recursive: true,
  });

  await writeFile(absolutePath, content);
}

async function read(root, relativePath) {
  return readFile(path.join(root, relativePath), 'utf8');
}

async function exists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }

    throw error;
  }
}

function findFile(diff, relativePath) {
  const file = diff.files.find(
    (entry) => entry.path === relativePath,
  );

  assert.ok(
    file,
    `Expected ${relativePath} in diff: ${JSON.stringify(diff.summary)}`,
  );

  return file;
}

function allLines(file) {
  return file.hunks.flatMap((hunk) => hunk.lines);
}

function step(message) {
  console.log(`[ORCA] ${message}`);
}

function testLogHub() {
  const received = [];

  const hub = createLogHub({
    maxPerKey: 4,
    onLog(entry) {
      received.push(entry);
    },
  });

  const system = hub.append('task-1', 'system', '赛马开始');

  const laneA = hub.append(
    'task-1',
    'stdout',
    'lane-a started',
    'lane-a',
  );

  const laneB = hub.append(
    'task-1',
    'stderr',
    'lane-b warning',
    'lane-b',
  );

  assert.equal(received.length, 3);
  assert.equal(received[0], system);
  assert.equal(received[1], laneA);
  assert.equal(received[2], laneB);

  assert.equal(system.taskId, 'task-1');
  assert.equal(system.laneId, null);
  assert.equal(system.stream, 'system');
  assert.ok(system.id);
  assert.ok(!Number.isNaN(Date.parse(system.timestamp)));

  assert.deepEqual(
    hub.list('task-1'),
    [system, laneA, laneB],
  );

  assert.deepEqual(
    hub.list('task-1', 'lane-a'),
    [system, laneA],
  );

  assert.deepEqual(
    hub.list('task-1', 'lane-b'),
    [system, laneB],
  );

  assert.deepEqual(
    hub.list('task-1', 'lane-c'),
    [system],
  );

  assert.deepEqual(
    hub.list('task-1', undefined),
    [system, laneA, laneB],
  );

  const longEntry = hub.append(
    'task-1',
    'stdout',
    '鲸🐋猫🐾'.repeat(3000),
    'lane-a',
  );

  assert.ok(Buffer.byteLength(longEntry.text, 'utf8') <= 8192);
  assert.equal(longEntry.text.includes('\uFFFD'), false);

  const newest = hub.append(
    'task-1',
    'system',
    '最新公共日志',
  );

  assert.deepEqual(
    hub.list('task-1'),
    [laneA, laneB, longEntry, newest],
  );

  const isolated = hub.append('task-2', 'stdout', 'independent');

  assert.deepEqual(hub.list('task-2'), [isolated]);

  hub.clear('task-1');

  assert.deepEqual(hub.list('task-1'), []);
  assert.deepEqual(hub.list('task-2'), [isolated]);

  assert.throws(
    () => hub.append('task-2', 'unknown', 'invalid'),
    (error) => error instanceof Error && 'status' in error && error.status === 400,
  );

  step('Log hub callback, filtering, UTF-8 truncation and ring buffer passed');
}

async function testBaseline(base) {
  const original = [
    'export const port = 3000;',
    'export const mode = "base";',
    'export const enabled = true;',
    '',
  ].join('\n');

  await put(base, 'src/index.mjs', original);
  await put(base, 'src/obsolete.mjs', 'export const obsolete = true;\n');
  await put(base, 'src/deleted-in-stage1.mjs', 'old\n');
  await put(base, 'README.md', '# Orca\n');
  await put(base, 'node_modules/demo/index.js', 'ignore me\n');
  await put(base, 'dist/bundle.js', 'ignore me\n');
  await put(base, '.relay/state.json', '{}\n');

  const baseline = await ensureGitBaseline(base);

  assert.equal(baseline.ok, true);
  assert.equal(baseline.initialized, true);
  assert.match(baseline.head, /^[0-9a-f]{40,64}$/);

  assert.equal(
    await git(base, ['rev-parse', 'HEAD']),
    baseline.head,
  );

  assert.equal(
    await git(base, ['config', '--local', 'user.name']),
    'Relay Studio',
  );

  assert.equal(
    await git(base, ['config', '--local', 'user.email']),
    'relay@localhost',
  );

  assert.equal(
    await read(base, '.gitignore'),
    'node_modules/\ndist/\n.relay/\n.relay-write-*.tmp\n',
  );

  assert.equal(
    await git(base, ['status', '--porcelain']),
    '',
  );

  const repeated = await ensureGitBaseline(base);

  assert.equal(repeated.ok, true);
  assert.equal(repeated.initialized, false);
  assert.equal(repeated.head, baseline.head);

  const cleanDiff = await computeUnifiedDiff(base);

  assert.equal(cleanDiff.isGitRepo, true);

  assert.deepEqual(cleanDiff.summary, {
    filesChanged: 0,
    additions: 0,
    deletions: 0,
  });

  step('Git initialization and idempotent baseline passed');

  return { original, head: baseline.head };
}

async function testUnbornRepository(tempRoot) {
  const unborn = path.join(tempRoot, 'unborn');

  await mkdir(unborn, { recursive: true });

  await git(unborn, ['init']);

  await git(unborn, [
    'config',
    '--local',
    'user.name',
    'Existing Developer',
  ]);

  await put(unborn, 'example.txt', 'unborn repository\n');

  const baseline = await ensureGitBaseline(unborn);

  assert.equal(baseline.ok, true);
  assert.equal(baseline.initialized, false);
  assert.ok(baseline.head);

  assert.equal(
    await git(unborn, ['config', '--local', 'user.name']),
    'Existing Developer',
  );

  assert.equal(
    await git(unborn, ['config', '--local', 'user.email']),
    'relay@localhost',
  );

  assert.equal(
    await git(unborn, ['status', '--porcelain']),
    '',
  );

  step('Unborn HEAD initialization and existing identity preservation passed');
}

async function testLanes(base, original, originalHead) {
  await put(
    base,
    'ARCHITECTURE.md',
    '# Architecture\nStage-1 snapshot\n',
  );

  await put(
    base,
    'API_CONTRACT.md',
    '# API Contract\nGET /api/tasks\n',
  );

  await put(
    base,
    'frontend/app.mjs',
    'export const stage = 1;\n',
  );

  await put(base, 'README.md', '# Orca Stage-1\n');

  await rm(
    path.join(base, 'src/deleted-in-stage1.mjs'),
  );

  await assert.rejects(
    createIsolatedLaneWorkspace({
      baseWorkspacePath: base,
      taskId: 'task-1234567890',
      laneId: '../escape',
    }),
    (error) => error instanceof Error && 'status' in error && error.status === 400,
  );

  await assert.rejects(
    createIsolatedLaneWorkspace({
      baseWorkspacePath: base,
      taskId: 'task-1234567890',
      laneId: 'a'.repeat(41),
    }),
    (error) => error instanceof Error && 'status' in error && error.status === 400,
  );

  const [laneA, laneB] = await Promise.all([
    createIsolatedLaneWorkspace({
      baseWorkspacePath: base,
      taskId: 'task-1234567890',
      laneId: 'lane-a',
    }),
    createIsolatedLaneWorkspace({
      baseWorkspacePath: base,
      taskId: 'task-1234567890',
      laneId: 'lane-b',
    }),
  ]);

  assert.equal(laneA.mode, 'git-worktree');
  assert.equal(laneB.mode, 'git-worktree');

  assert.equal(laneA.branch, 'relay/1234567890-lane-a');
  assert.equal(laneB.branch, 'relay/1234567890-lane-b');

  assert.notEqual(
    laneA.laneWorkspacePath,
    laneB.laneWorkspacePath,
  );

  for (const lane of [laneA, laneB]) {
    const root = lane.laneWorkspacePath;

    assert.equal(
      await git(root, ['branch', '--show-current']),
      lane.branch,
    );

    assert.equal(
      await git(root, ['log', '-1', '--format=%s']),
      'lane baseline',
    );

    assert.equal(
      await read(root, 'ARCHITECTURE.md'),
      '# Architecture\nStage-1 snapshot\n',
    );

    assert.equal(
      await read(root, 'API_CONTRACT.md'),
      '# API Contract\nGET /api/tasks\n',
    );

    assert.equal(
      await read(root, 'frontend/app.mjs'),
      'export const stage = 1;\n',
    );

    assert.equal(
      await read(root, 'README.md'),
      '# Orca Stage-1\n',
    );

    assert.equal(
      await exists(path.join(root, 'src/deleted-in-stage1.mjs')),
      false,
    );

    assert.equal(
      await exists(path.join(root, 'node_modules')),
      false,
    );

    assert.deepEqual(await readdir(path.join(root, '.relay')), ['lane-base.json']);

    assert.equal(
      await exists(path.join(root, 'dist')),
      false,
    );

    const diff = await computeUnifiedDiff(root);

    assert.deepEqual(diff.summary, {
      filesChanged: 0,
      additions: 0,
      deletions: 0,
    });
  }

  const codeA = [
    'export const port = 4000;',
    'export const mode = "base";',
    'export const enabled = true;',
    'export const winner = "lane-a";',
    '',
  ].join('\n');

  const codeB = [
    'export const port = 5000;',
    'export const mode = "lane-b";',
    'export const enabled = false;',
    '',
  ].join('\n');

  await Promise.all([
    put(laneA.laneWorkspacePath, 'src/index.mjs', codeA),
    put(laneB.laneWorkspacePath, 'src/index.mjs', codeB),
  ]);

  await put(
    laneA.laneWorkspacePath,
    'src/new-feature.mjs',
    'export const feature = true;\nexport const version = 1;\n',
  );

  await put(
    laneB.laneWorkspacePath,
    'src/lane-b-only.mjs',
    'export const other = true;\n',
  );

  assert.equal(
    await read(laneA.laneWorkspacePath, 'src/index.mjs'),
    codeA,
  );

  assert.equal(
    await read(laneB.laneWorkspacePath, 'src/index.mjs'),
    codeB,
  );

  assert.equal(await read(base, 'src/index.mjs'), original);

  assert.equal(
    await exists(
      path.join(laneA.laneWorkspacePath, 'src/lane-b-only.mjs'),
    ),
    false,
  );

  assert.equal(
    await exists(
      path.join(laneB.laneWorkspacePath, 'src/new-feature.mjs'),
    ),
    false,
  );

  assert.equal(
    await git(base, ['rev-parse', 'HEAD']),
    originalHead,
  );

  step('Parallel Git Worktrees and Stage-1 snapshot isolation passed');

  return { laneA, laneB, codeA, codeB };
}

async function testDiff(laneA) {
  const root = laneA.laneWorkspacePath;

  const diff = await computeUnifiedDiff(root);

  assert.equal(diff.isGitRepo, true);
  assert.equal(diff.branch, laneA.branch);

  assert.deepEqual(diff.summary, {
    filesChanged: 2,
    additions: 4,
    deletions: 1,
  });

  const modified = findFile(diff, 'src/index.mjs');

  assert.equal(modified.status, 'M');
  assert.equal(modified.additions, 2);
  assert.equal(modified.deletions, 1);
  assert.equal(modified.hunks.length, 1);

  assert.match(
    modified.hunks[0].header,
    /^@@ -1,3 \+1,4 @@/,
  );

  const lines = allLines(modified);

  assert.deepEqual(lines, [
    {
      type: 'del',
      oldLine: 1,
      newLine: null,
      content: 'export const port = 3000;',
    },
    {
      type: 'add',
      oldLine: null,
      newLine: 1,
      content: 'export const port = 4000;',
    },
    {
      type: 'context',
      oldLine: 2,
      newLine: 2,
      content: 'export const mode = "base";',
    },
    {
      type: 'context',
      oldLine: 3,
      newLine: 3,
      content: 'export const enabled = true;',
    },
    {
      type: 'add',
      oldLine: null,
      newLine: 4,
      content: 'export const winner = "lane-a";',
    },
  ]);

  const added = findFile(diff, 'src/new-feature.mjs');

  assert.equal(added.status, 'A');
  assert.equal(added.additions, 2);
  assert.equal(added.deletions, 0);
  assert.equal(added.hunks[0].header, '@@ -0,0 +1,2 @@');

  assert.deepEqual(allLines(added), [
    {
      type: 'add',
      oldLine: null,
      newLine: 1,
      content: 'export const feature = true;',
    },
    {
      type: 'add',
      oldLine: null,
      newLine: 2,
      content: 'export const version = 1;',
    },
  ]);

  // 验证暂存后的新增文件依旧能参与 HEAD Diff。
  await git(root, ['add', '--', 'src/new-feature.mjs']);

  const staged = await computeUnifiedDiff(root);

  assert.deepEqual(staged.summary, diff.summary);
  assert.equal(findFile(staged, 'src/new-feature.mjs').status, 'A');

  step('Tracked modifications, staged additions and exact line numbers passed');
}

async function testDiffEdgeCases(laneB) {
  const root = laneB.laneWorkspacePath;

  await rm(path.join(root, 'src/obsolete.mjs'));

  await put(root, 'HANDOFF_TO_GPT.md', 'internal handoff\n');
  await put(root, '.relay-write-example.tmp', 'temporary\n');
  await put(root, '.relay/runtime.log', 'ignored\n');
  await put(root, 'node_modules/demo.js', 'ignored\n');
  await put(root, 'dist/output.js', 'ignored\n');

  await put(
    root,
    'binary.dat',
    Buffer.from([0x41, 0x00, 0x42, 0x43]),
  );

  await put(
    root,
    'src/中文 文件.mjs',
    'const text = "你好";\r\nexport default text;',
  );

  await put(
    root,
    'large.txt',
    'x'.repeat(256 * 1024 + 1),
  );

  await put(root, 'empty.txt', '');

  const diff = await computeUnifiedDiff(root);

  const deleted = findFile(diff, 'src/obsolete.mjs');

  assert.equal(deleted.status, 'D');
  assert.equal(deleted.additions, 0);
  assert.equal(deleted.deletions, 1);

  assert.deepEqual(allLines(deleted), [
    {
      type: 'del',
      oldLine: 1,
      newLine: null,
      content: 'export const obsolete = true;',
    },
  ]);

  const unicode = findFile(diff, 'src/中文 文件.mjs');

  assert.equal(unicode.status, 'A');
  assert.equal(unicode.additions, 2);

  assert.deepEqual(
    allLines(unicode).map((line) => line.content),
    [
      'const text = "你好";',
      'export default text;',
    ],
  );

  const large = findFile(diff, 'large.txt');

  assert.equal(large.additions, 1);
  assert.equal(large.hunks.length, 1);
  assert.equal(large.hunks[0].lines.length, 1);
  assert.match(large.hunks[0].lines[0].content, /256 KB/);

  const empty = findFile(diff, 'empty.txt');

  assert.equal(empty.status, 'A');
  assert.equal(empty.additions, 0);
  assert.deepEqual(empty.hunks, []);

  const visible = new Set(diff.files.map((file) => file.path));

  for (const ignored of [
    'HANDOFF_TO_GPT.md',
    '.relay-write-example.tmp',
    '.relay/runtime.log',
    'node_modules/demo.js',
    'dist/output.js',
    'binary.dat',
  ]) {
    assert.equal(
      visible.has(ignored),
      false,
      `Unexpected diff entry: ${ignored}`,
    );
  }

  step('Deletion, Unicode, CRLF, binary filtering and large-file summary passed');
}

async function testNonGitDiff(tempRoot) {
  const root = path.join(tempRoot, 'plain-directory');

  await mkdir(root, { recursive: true });

  await put(root, 'plain.txt', 'first\nsecond\n');
  await put(root, 'nested/example.mjs', 'export default 42;');
  await put(root, 'dist/ignored.js', 'ignored\n');
  await put(root, 'binary.bin', Buffer.from([1, 0, 2]));

  const diff = await computeUnifiedDiff(root);

  assert.equal(diff.isGitRepo, false);
  assert.equal(diff.branch, null);

  assert.deepEqual(diff.summary, {
    filesChanged: 2,
    additions: 3,
    deletions: 0,
  });

  assert.equal(findFile(diff, 'plain.txt').status, 'U');
  assert.equal(findFile(diff, 'nested/example.mjs').status, 'U');

  step('Non-Git workspace fallback passed');
}

async function testAdoption(base, laneA, laneB, codeA, codeB) {
  const root = laneA.laneWorkspacePath;

  await put(base, 'HANDOFF_TO_GPT.md', 'main handoff\n');
  await put(base, '.relay/state.json', '{"owner":"main"}\n');
  await put(base, 'main-only.txt', 'preserve me\n');

  await put(root, 'HANDOFF_TO_GPT.md', 'lane handoff\n');
  await put(root, '.relay/state.json', '{"owner":"lane"}\n');
  await put(root, 'node_modules/test.js', 'do not adopt\n');
  await put(root, 'dist/output.js', 'do not adopt\n');

  const beforeHead = await git(base, ['rev-parse', 'HEAD']);

  const result = await adoptLaneToMain({
    baseWorkspacePath: base,
    laneWorkspacePath: root,
  });

  assert.ok(Array.isArray(result.adoptedFiles));

  assert.ok(result.adoptedFiles.includes('src/index.mjs'));
  assert.ok(result.adoptedFiles.includes('src/new-feature.mjs'));

  assert.equal(
    result.adoptedFiles.includes('HANDOFF_TO_GPT.md'),
    false,
  );

  assert.equal(
    result.adoptedFiles.some((file) =>
      /^(?:\.git|\.relay|dist|node_modules)\//.test(file)
    ),
    false,
  );

  assert.equal(
    await read(base, 'src/index.mjs'),
    codeA,
    'Winning lane must replace main workspace code',
  );

  assert.equal(
    await read(root, 'src/index.mjs'),
    codeA,
    'Adoption must never modify the winning lane',
  );

  assert.equal(
    await read(base, 'src/new-feature.mjs'),
    'export const feature = true;\nexport const version = 1;\n',
  );

  assert.equal(
    await read(laneB.laneWorkspacePath, 'src/index.mjs'),
    codeB,
  );

  assert.equal(
    await exists(path.join(base, 'src/lane-b-only.mjs')),
    false,
  );

  assert.equal(
    await read(base, 'HANDOFF_TO_GPT.md'),
    'main handoff\n',
  );

  assert.equal(
    await read(base, '.relay/state.json'),
    '{"owner":"main"}\n',
  );

  assert.equal(
    await read(base, 'main-only.txt'),
    'preserve me\n',
  );

  assert.equal(
    await git(base, ['rev-parse', 'HEAD']),
    beforeHead,
  );

  await assert.rejects(
    adoptLaneToMain({
      baseWorkspacePath: base,
      laneWorkspacePath: base,
    }),
    (error) => error instanceof Error && 'status' in error && error.status === 400,
  );

  const adoptedDiff = await computeUnifiedDiff(base);

  assert.equal(
    findFile(adoptedDiff, 'src/index.mjs').status,
    'M',
  );

  step('Winner adoption, metadata preservation and workspace separation passed');
}

async function testSymlinkProtection(tempRoot) {
  const base = path.join(tempRoot, 'secure-main');
  const lane = path.join(tempRoot, 'secure-lane');
  const outside = path.join(tempRoot, 'outside');

  await Promise.all([
    mkdir(base, { recursive: true }),
    mkdir(lane, { recursive: true }),
    mkdir(outside, { recursive: true }),
  ]);

  await put(outside, 'protected.txt', 'must remain unchanged\n');
  await put(lane, 'nested/protected.txt', 'unsafe overwrite\n');

  const link = path.join(base, 'nested');

  try {
    await symlink(
      outside,
      link,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
      step(`Symlink test skipped by filesystem restrictions (${error.code})`);
      return;
    }

    throw error;
  }

  await assert.rejects(
    adoptLaneToMain({
      baseWorkspacePath: base,
      laneWorkspacePath: lane,
    }),
    (error) => error instanceof Error && 'status' in error && error.status === 400,
  );

  assert.equal(
    await read(outside, 'protected.txt'),
    'must remain unchanged\n',
  );

  step('Destination symlink escape protection passed');
}

function testInlineComments() {
  assert.equal(formatInlineCommentsForPrompt(), '');
  assert.equal(formatInlineCommentsForPrompt([]), '');

  const single = formatInlineCommentsForPrompt([
    {
      path: 'src/app.mjs',
      line: 18,
      comment: '请把端口改为 4000',
    },
  ]);

  assert.equal(
    single,
    '### 📌 代码行级审查批注\n' +
    '- `src/app.mjs:L18`：请把端口改为 4000',
  );

  const multiple = formatInlineCommentsForPrompt([
    {
      path: 'src\\app.mjs',
      line: 18,
      content: 'const port = 3000;',
      comment: '请把端口改为 4000',
    },
    {
      path: 'frontend/app.mjs',
      line: 32,
      comment: '补充加载状态',
    },
  ]);

  assert.match(multiple, /`src\/app\.mjs:L18`/);
  assert.match(multiple, /原始代码：const port = 3000;/);
  assert.match(multiple, /`frontend\/app\.mjs:L32`/);
  assert.match(multiple, /补充加载状态/);

  step('Inline review comment formatting passed');
}

async function main() {
  const tempRoot = await mkdtemp(
    path.join(os.tmpdir(), 'orca-engine-smoke-'),
  );

  const base = path.join(tempRoot, 'project');

  const lanePaths = [
    path.join(tempRoot, 'project.lanes', 'lane-a'),
    path.join(tempRoot, 'project.lanes', 'lane-b'),
  ];

  let testError = null;

  try {
    await mkdir(base, { recursive: true });

    const gitVersion = await git(base, ['--version']);

    step(gitVersion);
    step(`Temporary workspace: ${tempRoot}`);

    testLogHub();

    const { original, head } = await testBaseline(base);

    await testUnbornRepository(tempRoot);

    const {
      laneA,
      laneB,
      codeA,
      codeB,
    } = await testLanes(base, original, head);

    await testDiff(laneA);
    await testDiffEdgeCases(laneB);
    await testNonGitDiff(tempRoot);

    await testAdoption(base, laneA, laneB, codeA, codeB);

    await testSymlinkProtection(tempRoot);

    testInlineComments();
  } catch (error) {
    testError = error;
  } finally {
    try {
      if (await exists(path.join(base, '.git'))) {
        for (const lanePath of lanePaths) {
          if (await exists(lanePath)) {
            await git(base, [
              'worktree',
              'remove',
              '--force',
              lanePath,
            ]).catch(() => {});
          }
        }

        await git(base, ['worktree', 'prune']);
      }
    } catch (error) {
      testError ??= error;
    }

    try {
      await rm(tempRoot, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });

      assert.equal(
        await exists(tempRoot),
        false,
        'Temporary workspace cleanup failed',
      );

      step('Git Worktree prune and temporary directory cleanup passed');
    } catch (error) {
      testError ??= error;
    }
  }

  if (testError) {
    throw testError;
  }

  console.log('[ORCA ENGINE SMOKE TEST PASSED]');
  process.exitCode = 0;
}

main().catch((error) => {
  console.error('[ORCA ENGINE SMOKE TEST FAILED]');
  console.error(error?.stack ?? error);
  process.exitCode = 1;
});
