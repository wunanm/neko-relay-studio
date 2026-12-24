import { readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = fileURLToPath(new URL('../../', import.meta.url));
const system = process.platform === 'win32' ? '.exe' : '';

function absolute(value) {
  return typeof value === 'string' && path.isAbsolute(value) &&
    !value.startsWith('\\\\') && !value.startsWith('//') ? value : undefined;
}

function file(value) {
  try { return absolute(value) && statSync(value).isFile() ? value : undefined; }
  catch { return undefined; }
}

// This profile file contains references only. Never resolve executables from a task directory.
export function localPaths(env = process.env, root = appRoot) {
  const roaming = process.platform==='win32'?absolute(env.APPDATA)??path.join(os.homedir(),'AppData','Roaming'):
    process.platform==='darwin'?path.join(os.homedir(),'Library','Application Support'):
    absolute(env.XDG_CONFIG_HOME)??path.join(os.homedir(),'.config');
  const profile = absolute(env.NEKO_HOME) ?? path.join(roaming, 'Neko Relay Studio');
  const settings = path.join(profile, 'local-paths.json');
  let paths;
  try { paths = JSON.parse(readFileSync(settings, 'utf8').replace(/^\uFEFF/, '')); }
  catch (e) {
    if (e.code !== 'ENOENT') console.warn('Neko 无法读取 local-paths.json，请检查文件格式。');
  }
  const directories = (env.PATH ?? '').split(path.delimiter).map(s => s.trim().replace(/^"|"$/g, '')).filter(absolute);
  function executable(name, override, extra) {
    if (override) return file(override);
    const binary = name + system;
    return [path.join(profile, 'bin', binary), ...extra, ...directories.map(d => path.join(d, binary)),
      path.join(root, '.relay', 'bin', binary),
      ...(name === 'agy' ? [path.join(root, 'backend', 'src', binary)] : [])
    ].find(file);
  }
  const local = absolute(env.LOCALAPPDATA);
  return {
    agy: executable('agy', env.NEKO_AGY_PATH || paths?.agy, local ? [path.join(local, 'agy', 'bin', 'agy' + system)] : []),
    gh: executable('gh', env.NEKO_GH_PATH || paths?.gh, []),
    credentials: absolute(env.NEKO_ALIYUN_CREDENTIALS || paths?.aliyunCredentials || path.join(profile, 'aliyun-credentials.json'))
  };
}

export const runtimePaths = localPaths();
