import {gitArgs,childEnv,redact} from './runtimeSafety.mjs';
import {createError,statOrNull,isWithin,normalizeComparablePath,safeResolve,assertSafeComponents,
  fingerprint,commitBatch} from './workspaceFiles.mjs';
export {fingerprint,commitBatch};
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_LOG_BYTES = 8 * 1024;
const MAX_UNTRACKED_BYTES = 256 * 1024;
const MAX_GIT_BUFFER = 128 * 1024 * 1024;

const EXCLUDED_DIRECTORIES = new Set(['.git', '.relay', 'node_modules', 'dist']);

const DEFAULT_GITIGNORE = 'node_modules/\ndist/\n.relay/\n.relay-write-*.tmp\n';

const GIT_IDENTITY = ['-c', 'user.name=Relay Studio', '-c', 'user.email=relay@localhost'];

const baselineLocks = new Map();
const laneLocks = new Map();


async function withLock(locks, key, operation) {
  const previous = locks.get(key) ?? Promise.resolve();

  const current = previous.catch(() => {}).then(operation);

  locks.set(key, current);

  try {
    return await current;
  } finally {
    if (locks.get(key) === current) {
      locks.delete(key);
    }
  }
}

function gitEnvironment() {
  const env = childEnv('GIT_AUTHOR_NAME','GIT_AUTHOR_EMAIL','GIT_COMMITTER_NAME','GIT_COMMITTER_EMAIL');

  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_NAMESPACE'
  ]) {
    delete env[key];
  }

  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    LC_ALL: 'C'
  };
}

async function git(workspacePath, args, options = {}) {
  const { stdout } = await execFileAsync('git', gitArgs(['-C', workspacePath, ...args]), {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: MAX_GIT_BUFFER,
    env: gitEnvironment(),
    ...options
  });

  return stdout;
}

async function tryGit(workspacePath, args) {
  try {
    return await git(workspacePath, args);
  } catch {
    return null;
  }
}


function isExcluded(relativePath, excludeHandoff = true) {
  const parts = relativePath.split('/');

  if (parts.some((part) => EXCLUDED_DIRECTORIES.has(part.toLowerCase()))) {
    return true;
  }

  const name = parts.at(-1);

  if (/^\.relay-write-.*\.tmp$/i.test(name)) {
    return true;
  }

  return excludeHandoff && name.toLowerCase() === 'handoff_to_gpt.md';
}

function splitNullTerminated(output) {
  return output.split('\0').filter((item) => item.length > 0);
}

async function assertDirectoryRoot(directory) {
  const absolutePath = path.resolve(directory);
  const stat = await lstat(absolutePath);

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw createError(`Unsafe workspace directory: ${absolutePath}`, 400);
  }

  return realpath(absolutePath);
}


async function walkRegularFiles(root, { excludeHandoff = true, rejectSymlinks = false } = {}) {
  const files = [];

  async function walk(directory, prefix = '') {
    const entries = await readdir(directory, {
      withFileTypes: true
    });

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;

      if (isExcluded(relativePath, excludeHandoff)) {
        continue;
      }

      const absolutePath = safeResolve(root, relativePath);
      const stat = await lstat(absolutePath);

      if (stat.isSymbolicLink()) {
        if (rejectSymlinks) {
          throw createError(`Symbolic link rejected: ${relativePath}`, 400);
        }

        continue;
      }

      if (stat.isDirectory()) {
        await walk(absolutePath, relativePath);
      } else if (stat.isFile()) {
        files.push(relativePath);
      }
    }
  }

  await walk(root);

  return files;
}

async function copyRegularFile(sourceRoot, targetRoot, relativePath) {
  const sourcePath = await assertSafeComponents(sourceRoot, relativePath);

  const sourceStat = await lstat(sourcePath);

  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
    throw createError(`Invalid source file: ${relativePath}`, 400);
  }

  const destinationPath = await assertSafeComponents(targetRoot, relativePath, {
    createParents: true
  });

  const destinationStat = await statOrNull(destinationPath);

  if (destinationStat && !destinationStat.isFile()) {
    throw createError(`Destination is not a regular file: ${relativePath}`, 400);
  }

  // 先复制到同目录临时文件，再原子替换目标文件。
  // 避免直接覆盖目标硬链接所指向的其他文件。
  const tempPath = path.join(path.dirname(destinationPath), `.relay-write-${randomUUID()}.tmp`);

  try {
    await copyFile(sourcePath, tempPath, 1);

    await assertSafeComponents(targetRoot, relativePath);

    await rename(tempPath, destinationPath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

async function isGitWorkspace(workspacePath) {
  const result = await tryGit(workspacePath, ['rev-parse', '--is-inside-work-tree']);

  return result?.trim() === 'true';
}

async function getGitHead(workspacePath) {
  const result = await tryGit(workspacePath, ['rev-parse', '--verify', 'HEAD']);

  return result?.trim() || null;
}

async function getGitBranch(workspacePath) {
  const result = await tryGit(workspacePath, ['symbolic-ref', '--quiet', '--short', 'HEAD']);

  return result?.trim() || null;
}

async function isGitRoot(workspacePath) {
  const topLevel = await tryGit(workspacePath, ['rev-parse', '--show-toplevel']);

  if (!topLevel) {
    return false;
  }

  const [root, workspace] = await Promise.all([realpath(topLevel.trim()), realpath(workspacePath)]);

  return normalizeComparablePath(root) === normalizeComparablePath(workspace);
}

async function configureIdentity(workspacePath, force = false) {
  const fields = [
    ['user.name', 'Relay Studio'],
    ['user.email', 'relay@localhost']
  ];

  for (const [key, value] of fields) {
    const configured = force
      ? null
      : await tryGit(workspacePath, ['config', '--local', '--get', key]);

    if (!configured?.trim()) {
      await git(workspacePath, ['config', '--local', key, value]);
    }
  }
}

async function getProjectFiles(workspacePath, hasGit) {
  if (!hasGit) {
    return walkRegularFiles(workspacePath, {
      excludeHandoff: false
    });
  }

  const output = await git(workspacePath, [
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
    '--',
    '.'
  ]);

  const files = [];

  for (const relativePath of new Set(splitNullTerminated(output))) {
    if (isExcluded(relativePath, false)) {
      continue;
    }

    let absolutePath;

    try {
      absolutePath = await assertSafeComponents(workspacePath, relativePath);
    } catch (error) {
      if (error.status === 400) {
        continue;
      }

      throw error;
    }

    const stat = await statOrNull(absolutePath);

    if (stat?.isFile() && !stat.isSymbolicLink()) {
      files.push(relativePath);
    }
  }

  return files.sort();
}

async function synchronizeLaneSnapshot(baseRoot, laneRoot, files, worktree) {
  if (worktree) {
    // 同步主工作区尚未提交的删除，避免 HEAD 中的旧文件重新出现。
    const trackedFiles = splitNullTerminated(await git(laneRoot, ['ls-files', '-z', '--cached']));

    const expected = new Set(files);
    const emptyDirectoryCandidates = new Set();

    for (const relativePath of trackedFiles) {
      if (isExcluded(relativePath, false) || expected.has(relativePath)) {
        continue;
      }

      const absolutePath = safeResolve(laneRoot, relativePath);
      const stat = await statOrNull(absolutePath);

      if (!stat || stat.isDirectory()) {
        continue;
      }

      // 仅清理隔离工作树中的文件，不跟随符号链接。
      const parent = path.dirname(absolutePath);
      const canonicalParent = await realpath(parent);

      if (!isWithin(laneRoot, canonicalParent)) {
        throw createError(`Unsafe lane path: ${relativePath}`, 400);
      }

      await rm(absolutePath, { force: true });

      let current = parent;

      while (current !== laneRoot && isWithin(laneRoot, current)) {
        emptyDirectoryCandidates.add(current);
        current = path.dirname(current);
      }
    }

    const directories = [...emptyDirectoryCandidates].sort((a, b) => b.length - a.length);

    for (const directory of directories) {
      const stat = await statOrNull(directory);

      if (
        stat?.isDirectory() &&
        !stat.isSymbolicLink() &&
        (await readdir(directory)).length === 0
      ) {
        const { rmdir } = await import('node:fs/promises');
        await rmdir(directory).catch((error) => {
          if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) {
            throw error;
          }
        });
      }
    }
  }

  for (const relativePath of files) {
    await copyRegularFile(baseRoot, laneRoot, relativePath);
  }
}

function truncateUtf8(text, maxBytes) {
  const buffer = Buffer.from(String(text), 'utf8');

  if (buffer.length <= maxBytes) {
    return buffer.toString('utf8');
  }

  let end = maxBytes;

  while (end > 0 && (buffer[end] & 0xc0) === 0x80) {
    end -= 1;
  }

  return buffer.subarray(0, end).toString('utf8');
}

/**
 * 创建按任务隔离的内存环形日志中心。
 */
export function createLogHub({ maxPerKey = 400, onLog = _entry => {} } = {}) {
  if (!Number.isSafeInteger(maxPerKey) || maxPerKey < 1) {
    throw new RangeError('maxPerKey must be a positive safe integer');
  }

  if (typeof onLog !== 'function') {
    throw new TypeError('onLog must be a function');
  }

  const slots = new Map();

  function append(taskId, stream, text, laneId = null) {
    if (!['stdout', 'stderr', 'system'].includes(stream)) {
      throw createError(`Invalid log stream: ${stream}`, 400);
    }

    const key = String(taskId);

    let slot = slots.get(key);

    if (!slot) {
      slot = {
        entries: [],
        start: 0,
        size: 0
      };

      if(slots.size>=64)slots.delete(slots.keys().next().value);
      slots.set(key, slot);
    }

    const entry = Object.freeze({
      id: randomUUID(),
      taskId: key,
      laneId: laneId == null ? null : String(laneId),
      stream,
      text: truncateUtf8(redact(text), MAX_LOG_BYTES),
      timestamp: new Date().toISOString()
    });

    if (slot.size < maxPerKey) {
      slot.entries.push(entry);
      slot.size += 1;
    } else {
      slot.entries[slot.start] = entry;
      slot.start = (slot.start + 1) % maxPerKey;
    }

    onLog(entry);

    return entry;
  }

  function list(taskId, laneId = null) {
    const slot = slots.get(String(taskId));

    if (!slot) {
      return [];
    }

    const result = [];
    const filter = laneId == null ? null : String(laneId);

    for (let index = 0; index < slot.size; index += 1) {
      const entry = slot.entries[(slot.start + index) % maxPerKey];

      if (filter === null || entry.laneId === null || entry.laneId === filter) {
        result.push(entry);
      }
    }

    return result;
  }

  function clear(taskId) {
    slots.delete(String(taskId));
  }

  return { append, list, clear };
}

/**
 * 确保工作区具有可用的 Git HEAD。
 * 同一路径的并发初始化请求串行执行。
 */
export async function ensureGitBaseline(workspacePath, message = 'relay: baseline snapshot') {
  const root = path.resolve(workspacePath);
  const key = normalizeComparablePath(root);

  return withLock(baselineLocks, key, async () => {
    let initialized = false;

    try {
      await mkdir(root, { recursive: true });

      const inside = await isGitWorkspace(root);

      if (!inside) {
        const gitMetadata = await statOrNull(path.join(root, '.git'));

        if (gitMetadata?.isSymbolicLink()) {
          throw createError('Unsafe .git symbolic link', 400);
        }

        await git(root, ['init']);

        initialized = true;

        await configureIdentity(root, true);

        try {
          await writeFile(path.join(root, '.gitignore'), DEFAULT_GITIGNORE, {
            encoding: 'utf8',
            flag: 'wx'
          });
        } catch (error) {
          if (error.code !== 'EEXIST') {
            throw error;
          }
        }
      }

      let head = await getGitHead(root);

      if (!head) {
        // 避免在父级仓库中意外提交整个项目树。
        if (!(await isGitRoot(root))) {
          return {
            ok: false,
            head: null,
            initialized
          };
        }

        if (!initialized) {
          await configureIdentity(root);
        }

        await git(root, ['add', '-A']);

        await git(root, [
          '-c',
          'commit.gpgSign=false',
          'commit',
          '--allow-empty',
          '-m',
          String(message)
        ]);

        head = await getGitHead(root);
      }

      return {
        ok: Boolean(head),
        head,
        initialized
      };
    } catch {
      return {
        ok: false,
        head: null,
        initialized
      };
    }
  });
}

/**
 * 创建横向赛道工作区。
 * 优先使用 Git Worktree，无法创建时降级为独立目录复制。
 */
export async function createIsolatedLaneWorkspace({ baseWorkspacePath, taskId, laneId }) {
  if (typeof laneId !== 'string' || !/^[a-zA-Z0-9_-]{1,40}$/.test(laneId)) {
    throw createError('laneId must match [a-zA-Z0-9_-]{1,40}', 400);
  }

  const basePath = path.resolve(baseWorkspacePath);

  if (basePath === path.parse(basePath).root) {
    throw createError('A filesystem root cannot be a workspace', 400);
  }

  const lanesRoot = path.join(path.dirname(basePath), `${path.basename(basePath)}.lanes`);

  const lanePath = path.join(lanesRoot, laneId);

  const branch = `relay/${String(taskId)
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(-10)}-${laneId}`;

  const lockKey = normalizeComparablePath(lanePath);

  return withLock(laneLocks, lockKey, async () => {
    const baseline = await ensureGitBaseline(basePath);
    const baseRoot = await assertDirectoryRoot(basePath);

    const parentStat = await statOrNull(lanesRoot);

    if (parentStat && (parentStat.isSymbolicLink() || !parentStat.isDirectory())) {
      throw createError('Unsafe lanes directory', 400);
    }

    await mkdir(lanesRoot, { recursive: true });

    const canonicalLanesRoot = await assertDirectoryRoot(lanesRoot);
    const canonicalBaseParent = await realpath(path.dirname(basePath));

    if (
      normalizeComparablePath(path.dirname(canonicalLanesRoot)) !==
      normalizeComparablePath(canonicalBaseParent)
    ) {
      throw createError('Lanes directory escapes its parent', 400);
    }

    if (isWithin(baseRoot, canonicalLanesRoot) || isWithin(canonicalLanesRoot, baseRoot)) {
      throw createError('Workspace and lanes must be disjoint', 400);
    }

    const existing = await statOrNull(lanePath);

    if (existing) throw createError('赛道目录已存在，保留原始成果。', 409);

    const hasGit = baseline.ok && (await isGitRoot(baseRoot));

    const files = await getProjectFiles(baseRoot, await isGitWorkspace(baseRoot));

    let worktreeCreated = false;

    if (hasGit) {
      try {
        await git(baseRoot, ['worktree', 'add', '-B', branch, lanePath, 'HEAD']);

        worktreeCreated = true;
      } catch {
        // 清理可能由失败的 worktree add 留下的目录和注册信息。
        await tryGit(baseRoot, ['worktree', 'remove', '--force', lanePath]);

        const partial = await statOrNull(lanePath);

        if (partial?.isSymbolicLink()) {
          throw createError('Unsafe partial lane directory', 400);
        }

        await rm(lanePath, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 100
        });
      }
    }

    if (worktreeCreated) {
      try {
        const laneRoot = await assertDirectoryRoot(lanePath);

        await synchronizeLaneSnapshot(baseRoot, laneRoot, files, true);

        await git(laneRoot, ['add', '-A']);

        await git(laneRoot, [
          ...GIT_IDENTITY,
          '-c',
          'commit.gpgSign=false',
          'commit',
          '--allow-empty',
          '-m',
          'lane baseline'
        ]);

        return {
          laneWorkspacePath: lanePath,
          branch,
          baselineHash: await snapshotLane(laneRoot),
          mode: 'git-worktree'
        };
      } catch (error) {
        // 基线同步失败时不返回一个看似成功、实际不完整的赛道。
        await tryGit(baseRoot, ['worktree', 'remove', '--force', lanePath]);

        throw error;
      }
    }

    await mkdir(lanePath, { recursive: true });

    const laneRoot = await assertDirectoryRoot(lanePath);

    await synchronizeLaneSnapshot(baseRoot, laneRoot, files, false);

    // 防止复制目录被其父级 Git 仓库吸收。
    if ((await isGitWorkspace(laneRoot)) && !(await isGitRoot(laneRoot))) {
      await git(laneRoot, ['init']);
    }

    await ensureGitBaseline(laneRoot);

    return {
      laneWorkspacePath: lanePath,
      branch: null,
      baselineHash: await snapshotLane(laneRoot),
      mode: 'copy-isolation'
    };
  });
}

function createFileDiff(relativePath, status) {
  return {
    path: relativePath,
    status,
    additions: 0,
    deletions: 0,
    hunks: []
  };
}

function parseUnifiedPatch(relativePath, status, patch) {
  const file = createFileDiff(relativePath, status);

  let hunk = null;
  let oldLine = 0;
  let newLine = 0;

  for (const rawLine of patch.split('\n')) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)$/.exec(rawLine);

    if (match) {
      oldLine = Number(match[1]);
      newLine = Number(match[3]);

      hunk = {
        header: rawLine.replace(/\r$/, ''),
        lines: []
      };

      file.hunks.push(hunk);
      continue;
    }

    if (!hunk) {
      continue;
    }

    if (rawLine.startsWith('\\ No newline at end of file')) {
      continue;
    }

    const prefix = rawLine[0];
    const content = rawLine.slice(1).replace(/\r$/, '');

    if (prefix === '+') {
      hunk.lines.push({
        type: 'add',
        oldLine: null,
        newLine,
        content
      });

      file.additions += 1;
      newLine += 1;
    } else if (prefix === '-') {
      hunk.lines.push({
        type: 'del',
        oldLine,
        newLine: null,
        content
      });

      file.deletions += 1;
      oldLine += 1;
    } else if (prefix === ' ') {
      hunk.lines.push({
        type: 'context',
        oldLine,
        newLine,
        content
      });

      oldLine += 1;
      newLine += 1;
    }
  }

  return file;
}

async function inspectTextFile(absolutePath) {
  const stat = await statOrNull(absolutePath);

  if (!stat?.isFile() || stat.isSymbolicLink()) {
    return null;
  }

  const handle = await open(absolutePath, 'r');

  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const chunks = [];

    let bytes = 0;
    let lineCount = 0;
    let lastByte = null;
    let oversized = false;

    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);

      if (bytesRead === 0) {
        break;
      }

      const chunk = buffer.subarray(0, bytesRead);

      if (chunk.includes(0)) {
        return null;
      }

      for (let index = 0; index < bytesRead; index += 1) {
        if (chunk[index] === 10) {
          lineCount += 1;
        }
      }

      bytes += bytesRead;
      lastByte = chunk[bytesRead - 1];

      if (!oversized && bytes <= MAX_UNTRACKED_BYTES) {
        chunks.push(Buffer.from(chunk));
      } else {
        oversized = true;
        chunks.length = 0;
      }
    }

    if (bytes > 0 && lastByte !== 10) {
      lineCount += 1;
    }

    return {
      bytes,
      lineCount,
      oversized,
      text: oversized ? null : Buffer.concat(chunks).toString('utf8')
    };
  } finally {
    await handle.close();
  }
}

async function createNewFileDiff(root, relativePath, status) {
  const absolutePath = await assertSafeComponents(root, relativePath);

  const info = await inspectTextFile(absolutePath);

  if (!info) {
    return null;
  }

  const file = createFileDiff(relativePath, status);

  file.additions = info.lineCount;

  if (info.oversized) {
    file.hunks.push({
      header: `@@ -0,0 +1,${info.lineCount} @@`,
      lines: [
        {
          type: 'context',
          oldLine: null,
          newLine: null,
          content:
            `[文件过大，已省略正文：${info.bytes} bytes，` +
            `共 ${info.lineCount} 行，预览上限 256 KB]`
        }
      ]
    });

    return file;
  }

  if (info.lineCount === 0) {
    return file;
  }

  const lines = info.text.split('\n');

  if (lines.at(-1) === '') {
    lines.pop();
  }

  file.hunks.push({
    header: `@@ -0,0 +1,${lines.length} @@`,
    lines: lines.map((content, index) => ({
      type: 'add',
      oldLine: null,
      newLine: index + 1,
      content: content.replace(/\r$/, '')
    }))
  });

  return file;
}

async function trackedFileIsBinary(root, relativePath, status, prefix) {
  if (status !== 'D') {
    const absolutePath = await assertSafeComponents(root, relativePath);
    const stat = await statOrNull(absolutePath);

    if (stat && !stat.isFile()) {
      return true;
    }

    if (stat && !(await inspectTextFile(absolutePath))) {
      return true;
    }
  }

  if (status !== 'A') {
    const objectName = `HEAD:${prefix}${relativePath}`;

    const objectType = await tryGit(root, ['cat-file', '-t', objectName]);

    if (objectType?.trim() !== 'blob') {
      return true;
    }

    const original = await git(root, ['cat-file', 'blob', objectName], { encoding: 'buffer' });

    if (!Buffer.isBuffer(original)) throw createError('Git 未返回原始文件内容。');
    if (original.includes(0)) {
      return true;
    }
  }

  return false;
}

function finalizeDiff(isGitRepo, branch, files) {
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const summary = {
    filesChanged: files.length,
    additions: 0,
    deletions: 0
  };

  for (const file of files) {
    summary.additions += file.additions;
    summary.deletions += file.deletions;
  }

  return {
    isGitRepo,
    branch,
    summary,
    files
  };
}

/**
 * 计算当前工作区相对 HEAD 的结构化 Unified Diff。
 * 同时包含暂存区、工作树和未追踪文本文件。
 */
export async function computeUnifiedDiff(workspacePath) {
  const root = await assertDirectoryRoot(workspacePath);

  const isGitRepo = await isGitWorkspace(root);
  const files = [];

  if (!isGitRepo) {
    const paths = await walkRegularFiles(root);

    for (const relativePath of paths) {
      const file = await createNewFileDiff(root, relativePath, 'U');

      if (file) {
        files.push(file);
      }
    }

    return finalizeDiff(false, null, files);
  }

  const [branch, head] = await Promise.all([getGitBranch(root), getGitHead(root)]);

  const seen = new Set();

  if (head) {
    const prefix = (await git(root, ['rev-parse', '--show-prefix'])).replace(/\r?\n$/, '');

    // 使用 NUL 分隔的状态清单，避免空格、中文和特殊文件名被误解析。
    const statusOutput = await git(root, [
      'diff',
      'HEAD',
      '--name-status',
      '-z',
      '--no-renames',
      '--relative',
      '--no-ext-diff',
      '--no-color',
      '--',
      '.'
    ]);

    const tokens = splitNullTerminated(statusOutput);

    for (let index = 0; index < tokens.length; index += 2) {
      const rawStatus = tokens[index];
      const relativePath = tokens[index + 1];

      if (!relativePath || isExcluded(relativePath) || seen.has(relativePath)) {
        continue;
      }

      seen.add(relativePath);

      const status = ['A', 'D', 'M', 'U'].includes(rawStatus[0]) ? rawStatus[0] : 'M';

      try {
        if (await trackedFileIsBinary(root, relativePath, status, prefix)) {
          continue;
        }
      } catch (error) {
        if (error.status === 400 || error.code === 'ENOENT') {
          continue;
        }

        throw error;
      }

      // 每个文件独立解析，避免依赖 diff --git 的文件名转义规则。
      const patch = await git(root, [
        '--literal-pathspecs',
        'diff',
        'HEAD',
        '--unified=3',
        '--no-color',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--relative',
        '--text',
        '--',
        relativePath
      ]);

      files.push(parseUnifiedPatch(relativePath, status, patch));
    }
  }

  // unborn HEAD 时，暂存文件和未追踪文件均视作新增文件。
  const untrackedArgs = ['ls-files', '-z', '--others', '--exclude-standard'];

  if (!head) {
    untrackedArgs.push('--cached');
  }

  untrackedArgs.push('--', '.');

  const untrackedOutput = await git(root, untrackedArgs);

  for (const relativePath of splitNullTerminated(untrackedOutput)) {
    if (isExcluded(relativePath) || seen.has(relativePath)) {
      continue;
    }

    seen.add(relativePath);

    try {
      const file = await createNewFileDiff(root, relativePath, 'A');

      if (file) {
        files.push(file);
      }
    } catch (error) {
      if (error.status === 400 || error.code === 'ENOENT') {
        continue;
      }

      throw error;
    }
  }

  return finalizeDiff(true, branch, files);
}

/**
 * 将获胜赛道的普通项目文件覆盖同步回主工作区。
 * 保留主工作区独有文件，不隐式删除主工作区数据。
 */

async function manifest(root) {
  /** @type {[string,string][]} */
  const entries = [];
  for (const rel of (await walkRegularFiles(root, { rejectSymlinks: true })).sort()) {
    entries.push([rel, await fingerprint(await assertSafeComponents(root, rel))]);
  }
  return entries;
}

const baselineName = '.relay/lane-base.json';
async function snapshotLane(root) {
  const dest = await assertSafeComponents(root, baselineName, { createParents: true });
  await writeFile(dest, JSON.stringify(await manifest(root)), { flag: 'wx' });
  return fingerprint(dest);
}

export async function laneChanges(root, baselineHash) {
  const file = await assertSafeComponents(root, baselineName);
  const digest = await fingerprint(file);
  if (!digest) throw createError('缺失赛道基线，请重新派发。', 400);
  const raw = await readFile(file);
  if (createHash('sha256').update(raw).digest('hex') !== (baselineHash || digest)) {
    throw createError('赛道基线已改变，请重新派发。', 409);
  }
  const before = new Map(JSON.parse(raw.toString('utf8')));
  const after = new Map(await manifest(root));
  const changes = [];
  for (const rel of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(rel) ?? null;
    const hash = after.get(rel) ?? null;
    if (old !== hash) changes.push({ path: rel, old, hash });
  }
  return changes;
}


export async function adoptLaneToMain({
  baseWorkspacePath,
  laneWorkspacePath,
  baselineHash = undefined,
  expected = undefined,
  transaction = undefined,
  validate = undefined
}) {
  const base = await assertDirectoryRoot(baseWorkspacePath);
  const lane = await assertDirectoryRoot(laneWorkspacePath);
  if (isWithin(base, lane) || isWithin(lane, base)) throw createError('工作区不可重叠', 400);
  const changes = await laneChanges(lane, baselineHash);
  if (expected && JSON.stringify(expected) !== JSON.stringify(changes)) {
    throw createError('赛道交付后内容发生变化，请重新派发。', 409);
  }
  const conflicts = [],
    edits = [];
  for (const change of changes) {
    const rel = change.path;
    if (validate) await validate(rel);
    const current = await fingerprint(await assertSafeComponents(base, rel));
    if (current === change.hash) continue;
    if (current !== change.old) conflicts.push(rel);
    else edits.push({ ...change, source: await assertSafeComponents(lane, rel) });
  }
  if (conflicts.length) throw createError('主目录存在冲突，未合并：' + conflicts.join('、'), 409);
  await commitBatch(base, edits, transaction);
  return { adoptedFiles: changes.map((c) => c.path).sort(), changes };
}

/**
 * 将行级批注格式化为可注入 Agent Prompt 的 Markdown。
 */
export function formatInlineCommentsForPrompt(comments = []) {
  if (!Array.isArray(comments) || comments.length === 0) {
    return '';
  }

  const lines = ['### 📌 代码行级审查批注'];

  for (const item of comments) {
    if (!item || typeof item !== 'object') {
      continue;
    }

    const filePath = String(item.path ?? '')
      .replace(/\\/g, '/')
      .replace(/[\r\n]+/g, ' ')
      .trim();

    const line = Number(item.line);
    const comment = String(item.comment ?? '').trim();

    if (!filePath || !Number.isSafeInteger(line) || line < 1 || !comment) {
      continue;
    }

    const location = `${filePath}:L${line}`;
    const ticks = location.match(/`+/g) ?? [];
    const fence = '`'.repeat(Math.max(1, ...ticks.map((value) => value.length + 1)));

    lines.push(`- ${fence}${location}${fence}：` + comment.replace(/\r?\n/g, '\n  '));

    if (item.content != null && String(item.content).length > 0) {
      const content = String(item.content).replace(/\r\n/g, '\n').replace(/\n/g, '\n  > ');

      lines.push(`  > 原始代码：${content}`);
    }
  }

  return lines.length > 1 ? lines.join('\n') : '';
}
