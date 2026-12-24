import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {appendFile,mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fail} from './policy.mjs';

const run=promisify(execFile);

// Spawn from the host, never search for git.exe inside the copied project.
// Do not inherit Git's repository selectors, injected config, hooks or author identity.
/**
 * @param {string} root
 * @param {string} baselineHash
 * @param {{git?: string | null, signal?: AbortSignal}} [options]
 */
export async function initializeLocalGit(root,baselineHash,{git='git',signal}={}) {
  if (git===null) return null;
  if (git!=='git' && !path.isAbsolute(git)) fail('INVALID_GIT','Git 程序需使用绝对路径。');
  const env={
    GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',
    GIT_ATTR_NOSYSTEM:'1', GIT_TERMINAL_PROMPT:'0', LC_ALL:'C'
  };
  for (const name of ['PATH','SystemRoot','WINDIR','TEMP','TMP','TMPDIR','PATHEXT'])
    if (process.env[name]) env[name]=process.env[name];
  const command=async (...args)=>{
    signal?.throwIfAborted();
    const {stdout}=await run(git,['-C',root,...args],{
      env,windowsHide:true,signal,timeout:120000,maxBuffer:4*1024*1024
    });
    return stdout.trim();
  };
  try { await command('--version'); }
  catch (error) {
    if (error.code==='ENOENT') return null;
    throw error;
  }
  await command('-c','core.longpaths=true','init','--quiet','--template=','--initial-branch=main');
  await appendFile(path.join(root,'.git','config'),`
[core]
    longpaths = true
    autocrlf = false
    safecrlf = false
    hooksPath = .git/hooks
[commit]
    gpgSign = false
[gc]
    auto = 0
[user]
    name = Neko Workspace
    email = workspace@neko.invalid
`);
  // Local overrides preserve the disk representation even with nested .gitattributes.
  const info=path.join(root,'.git','info');
  await mkdir(info,{recursive:true});
  await writeFile(path.join(info,'attributes'),
    '* -text -crlf -ident -filter -working-tree-encoding !eol\n',{flag:'wx'});
  // The B0 admission policy, not .gitignore, decides which originals must survive reset.
  await command('add','-f','--all','--','.');
  await command('commit','--quiet','--allow-empty','-m','Neko baseline '+baselineHash);
  const commit=await command('rev-parse','--verify','HEAD');
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) ||
      await command('status','--porcelain','--untracked-files=all'))
    fail('GIT_BASE_INVALID','独立 Git 初始提交未通过检查。');
  return commit;
}
