import path from 'node:path';
import {readdir} from 'node:fs/promises';
import {profileStore,readJson,writeJson,exists} from './profileStore.mjs';
import {compare,feedAddress,updateStore,installOnExit,checkSetup} from './updates.mjs';

export function maintenance({profile,version,config,origin,exe,pick,confirm,idle,shutdown,relaunch,quit,openFolder,
  install=installOnExit}){
  const store=profileStore(profile,version);
  const settings=path.join(store.root,'settings.json');
  const updates=updateStore({root:store.root,version,config,origin});
  let state={},candidate,selected,busy=false,timer,booting=false,finished=false,progress='';
  async function persist(patch){
    const next={...state,...patch};
    await writeJson(settings,next);
    state=next;
  }
  async function beforeStart(){
    state=await exists(settings)?await readJson(settings):{source:config?.feed||'',auto:!!config?.feed};
    // An older installer may have been cancelled after preparing the previous
    // task database. Do not open that database in the still-installed version.
    booting=await store.recover(!!state.pending?.prepared&&state.pending.target!==version);
    if(state.pending){
      const {target,source,backup,restore,from,installed}=state.pending;
      if(target===version){
        if(restore&&!booting){
          try{
            await store.swap(restore);
            booting=await store.recover();
          }catch(e){
            await store.recover(true);
            await persist({pending:null,message:'版本已切换，对应任务备份恢复失败。'+e.message});
            throw Error('回退数据失败，已保留当前任务库。请重新安装 v'+from+' 或检查备份。'+e.message);
          }
        }
        await persist({installed,previous:source?{version:from,source,backup}:undefined,pending:null,
          message:'已切换到 v'+version+(restore?'，已恢复对应任务备份。':'。')});
      }else await persist({pending:null,message:'安装未完成，仍在运行 v'+version+'。原任务备份已保留。'});
    }else if(!booting&&state.version!==version&&await exists(store.live)&&(await readdir(store.live)).length){
      await store.save('before-upgrade');
    }
  }
  async function ready(){
    if(booting)await store.finish();
    if(state.version!==version)await persist({version});
    const poll=async()=>{
      if(!config||busy||finished||!state.auto||!state.source||candidate||Date.now()-(state.checkedAt||0)<6*3600000)return;
      try{await run({action:'check'})}catch{}
    };
    timer=setInterval(poll,5*60000);
    timer.unref();
    void poll();
  }
  async function failed(){if(booting)await store.recover(true)}
  async function view(){
    return {version,mode:config?.mode||'unsigned',auto:!!state.auto,source:state.source||'',
      previous:state.previous?.version,checkedAt:state.checkedAt,message:state.message,
      candidate:candidate?.release.version,canRestore:!!candidate?.restore,cached:!!candidate?.file,
      progress,selected,backups:await store.list()};
  }
  async function check(source,manual=false,restore){
    if(!config)throw Error('源码和未签名构建无法使用安装更新。');
    if(!source)throw Error('请先指定更新目录或 HTTPS 清单。');
    progress='正在核验更新清单';
    candidate=undefined;
    const next=await updates.load(source);
    const direction=compare(next.release.version,version);
    if(!direction&&manual&&!restore){
      const file=await updates.stage(next);
      await persist({installed:next.release.sha256,checkedAt:Date.now(),message:'已核验并缓存当前版本，可用于下次升级后的回退。'});
      return;
    }
    if(!direction||direction<0&&!manual){
      await persist({checkedAt:Date.now(),message:direction?'更新源版本较旧，未自动降级。':'已是当前通道的最新版本。'});
      return;
    }
    if(restore)await store.verify(restore);
    progress='正在下载安装包并校验签名';
    const file=await updates.stage(next);
    candidate={...next,file,restore};
    await persist({checkedAt:Date.now(),message:'已核验 v'+next.release.version+'，确认后重启安装。'});
  }
  async function change(input){
    const {action}=input;
    if(action==='backup'){
      const result=await store.save();
      await persist({message:'已创建备份，包含 '+result.tasks+' 个任务。'});
    }else if(action==='import'){
      const dir=await pick('data');
      if(dir)selected=await store.importData(dir);
    }else if(action==='open'){
      await openFolder(store.root);
    }else if(action==='feed'||action==='folder'){
      if(!config)throw Error('当前构建没有更新公钥。');
      const folder=action==='folder'&&await pick('folder');
      if(action==='folder'&&!folder)return;
      const source=folder?path.join(folder,'latest.json'):feedAddress(input.url);
      await updates.load(source);
      candidate=undefined;
      await persist({source,checkedAt:0,message:'已验证更新源。'});
    }else if(action==='auto'){
      if(!state.source)throw Error('请先设置更新源。');
      await persist({auto:input.enabled===true,checkedAt:0});
    }else if(action==='check'){
      try{await check(state.source)}
      catch(e){await persist({message:'更新检查失败。'+e.message,checkedAt:Date.now()});throw e}
    }else if(action==='package'){
      const file=await pick('package');
      if(file)await check(file,true);
    }else if(action==='previous'){
      if(!state.previous)throw Error('没有可用的旧安装包。');
      await check(state.previous.source,true,state.previous.backup);
    }else if(action==='dismiss'){
      candidate=undefined;selected=undefined;await persist({message:'已取消待确认的操作。'});
    }else if(action==='restore'||action==='install'){
      const data=action==='restore'?await store.verify(input.id):null;
      let source;
      if(!data){
        if(!candidate?.file||input.version!==candidate.release.version)throw Error('请重新检查更新。');
        await checkSetup(candidate.file,candidate.release);
        if(candidate.restore)await store.verify(candidate.restore);
        try{source=await updates.previous(state.installed)}catch{}
      }
      await idle();
      const detail=data?'将当前任务和项目记忆替换为所选备份，包含 '+data.tasks+' 个任务。':
        '准备安装 v'+candidate.release.version+'。'+(candidate.restore?'同时恢复当时的任务备份。':'')+
        (process.platform!=='win32'?'将打开系统安装界面。请手动完成安装并重新启动应用。':'')+
        (source?'已缓存当前版本，可从此处回退。':'找不到当前安装包及签名清单，请保留原安装包以便手动回退。');
      if(!await confirm(detail))return;
      await idle();
      finished=true;
      clearInterval(timer);
      try{
        await shutdown();
        if(data){
          await store.swap(data.id);
          await persist({message:'已恢复备份，原数据已另存。'});
          relaunch();
        }else{
          const backup=await store.save('before-install');
          if(backup.busy)throw Error('仍有未结束的任务。');
          // Versions before 3.0 reject data/native when swapping databases.
          // Prepare the legacy-compatible switch journal now. The old build
          // will boot the staged data and finish the switch once it is ready.
          const prepared=!!candidate.restore&&compare(candidate.release.version,'3.0.0')<0&&await exists(path.join(store.live,'native'));
          await persist({pending:{from:version,target:candidate.release.version,installed:candidate.release.sha256,source,backup:backup.id,restore:candidate.restore,prepared}});
          if(prepared)await store.swap(candidate.restore);
          await install(candidate.file,candidate.release,exe);
          quit();
        }
      }catch(e){
        if(data||state.pending?.prepared)await store.recover(true);
        await persist({pending:null,message:'切换失败，已保留原数据。'+e.message}).catch(()=>{});
        relaunch();
      }
    }else throw Error('未知维护操作。');
  }
  async function run(input){
    if(input.action==='status')return view();
    if(busy||finished)throw Error('另一项维护操作正在进行。');
    busy=true;
    try{await change(input)}
    finally{progress='';busy=false}
    return view();
  }
  return {beforeStart,ready,failed,run,close(){clearInterval(timer)}};
}
