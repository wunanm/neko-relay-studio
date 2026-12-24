import {execFileSync} from 'node:child_process';
import {writeFile,copyFile,readdir,mkdir,mkdtemp,realpath,rm} from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
const desktop=path.resolve(import.meta.dirname,'..');
const dist=path.join(desktop,'node_modules/electron/dist');
const root=path.resolve(process.argv[2]||path.dirname(desktop));
const mobile=process.argv[4]==='--mobile';
const cloudwave=process.argv[4]==='--cloudwave';
const output=path.resolve(process.argv[3]||path.join(desktop,'build'));
await mkdir(path.join(desktop,'build'),{recursive:true});
const build=await realpath(path.join(desktop,'build'));
const dir=await mkdtemp(path.join(build,'check-project-'));
try{
  const app=path.join(dir,'resources','app');
  await mkdir(app,{recursive:true});
  await mkdir(path.join(dir,'locales'));
  for(const name of await readdir(dist)){
    if(/^(?:electron\.exe|icudtl.dat|vk_swiftshader_icd\.json)$|\.(?:dll|bin|pak)$/i.test(name))
      await copyFile(path.join(dist,name),path.join(dir,name));
  }
  for(const name of ['en-US.pak','zh-CN.pak'])await copyFile(path.join(dist,'locales',name),path.join(dir,'locales',name));
  await copyFile(path.join(import.meta.dirname,mobile?'verify-mobile.mjs':cloudwave?'verify-cloudwave.mjs':'verify-project.mjs'),path.join(app,'main.mjs'));
  await writeFile(path.join(app,'package.json'),JSON.stringify({name:'neko-acceptance',main:'main.mjs',type:'module'}));
  const out=execFileSync(path.join(dir,'electron.exe'),['--no-first-run',root,output],{encoding:'utf8',windowsHide:true,timeout:125000});
  console.log(out);
  assert.match(out,mobile?/PASS mobile/:cloudwave?/Cloudwave 8 \/ 8/:/PASS npm build/);
}finally{
  if(path.dirname(await realpath(dir))!==build||!path.basename(dir).startsWith('check-project-'))throw Error('验收临时目录异常');
  await rm(dir,{recursive:true,force:true,maxRetries:4});
}
