import {constants,chmod,copyFile,lstat,mkdir,mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import {loadBaseline} from './baseline.mjs';
import {initializeLocalGit} from './localGit.mjs';
import {scanManifest} from './manifest.mjs';
import {handle,publish} from './journal.mjs';
import {checkName,contains,fail,localDirectory,policyVersion} from './policy.mjs';

function relativeName(name) {
  for (const part of name.split('/')) {
    if (!part || /^\.git$/i.test(part)) fail('INVALID_NAME','无效基线路径。');
    checkName(part);
  }
  return name;
}

export function workspacePolicy({policy},root) {
  if (policy.version!==policyVersion) fail('POLICY_MISMATCH','当前版本不支持此基线策略。');
  return {
    includeOutputs:policy.includeOutputs,
    protectedPaths:policy.protectedRelative.map(name=>path.join(root,relativeName(name)))
  };
}

export async function checkRoots(project,store,workspaces) {
  const roots=await Promise.all([project,store,workspaces].map(localDirectory));
  if (roots.some((a,i)=>roots.some((b,j)=>i!==j && contains(a,b))))
    fail('WORKSPACE_OVERLAP','原项目、基线存储和成员目录必须互相独立。');
  // A Git-less fallback must not discover a parent repository.
  for (let dir=roots[2];;dir=path.dirname(dir)) {
    const metadata=await lstat(path.join(dir,'.git')).catch(error=>{
      if (error.code!=='ENOENT') throw error;
    });
    if (metadata) fail('WORKSPACE_IN_REPO','成员目录不能嵌套在其他仓库内。');
    if (dir===path.dirname(dir)) break;
  }
  return roots;
}

// The host supplies private, existing roots. Only publish the returned handle after verification.
export async function createMemberWorkspace(options) {
  return materialize(options,null);
}

/**
 * @typedef {{project:string, store:string, workspaces:string,
 *   receipt: Awaited<ReturnType<typeof import('./baseline.mjs').captureBaseline>>,
 *   git?: string | null, signal?: AbortSignal, taskId?: string, memberId?: string}} Materialization
 */
/**
 * @overload
 * @param {Materialization} options
 * @param {object | null} previous
 * @param {true} preview
 * @returns {Promise<{cwd: string, preview: true, dispose(): Promise<void>}>}
 */
/**
 * @overload
 * @param {Materialization} options
 * @param {object | null} previous
 * @param {false} [preview]
 * @returns {Promise<ReturnType<typeof handle>>}
 */
export async function materialize({project,store,workspaces,receipt,git,signal,taskId=null,memberId=null},previous,preview=false) {
  signal?.throwIfAborted();
  const [source,base,pool]=await checkRoots(project,store,workspaces);
  const baseline=await loadBaseline(base,receipt,{signal});
  const root=await mkdtemp(path.join(pool,preview?'view-':'w-'));
  let ready=false;
  try {
    const options=workspacePolicy(baseline,root);
    for (const [name,entry] of Object.entries(baseline.files)) {
      signal?.throwIfAborted();
      const dest=path.join(root,relativeName(name));
      await mkdir(path.dirname(dest),{recursive:true});
      await copyFile(path.join(base,baseline.id,'objects',entry.sha256),dest,constants.COPYFILE_EXCL);
      if (process.platform!=='win32') await chmod(dest,entry.executable?0o700:0o600);
    }
    const {baselineHash}=baseline;
    const baseCommit=await initializeLocalGit(root,baselineHash,{git,signal});
    const actual=await scanManifest(root,{...options,signal});
    signal?.throwIfAborted();
    if (actual.baselineHash!==baselineHash ||
        actual.excluded.some(e=>e.path!=='.git'))
      fail('MATERIALIZATION_MISMATCH','工作区文件与基线不一致。');
    const folder=path.basename(root);
    const record={
      ...(previous??{id:folder,source,pool,taskId,memberId,original:receipt}),
      folder,baseCommit,mode:baseCommit?'local-git':'manifest',
      revision:previous ? previous.revision+1 : 0, checkpoint:receipt,
      action:previous?'restore':'create',createdAt:new Date().toISOString(),
      inode:String((await lstat(root,{bigint:true})).ino)
    };
    if(preview){
      // Only remove the exact temporary directory created by this invocation.
      // Never follow a substituted directory or a replaced pool.
      ready=true;
      return {cwd:root,preview:true,async dispose(){
        try{
          if(await localDirectory(pool)!==pool||await localDirectory(root)!==root||
            String((await lstat(root,{bigint:true})).ino)!==record.inode)return;
          await rm(root,{recursive:true,force:true,maxRetries:6,retryDelay:200});
        }catch{} // A locked preview may be retained. Never touch the original.
      }};
    }
    await publish(base,record,signal);
    ready=true;
    return handle(record);
  } finally {
    if (!ready) await rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:150});
  }
}
