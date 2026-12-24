import path from 'node:path';
import {readJson,writeJson} from './profileStore.mjs';

function ids(body){
  if(body===null)return null;
  if(typeof body?.task!=='string'||!/^core-[\da-f-]{36}$/.test(body.task)||
     typeof body.call!=='string'||!/^([\da-f-]{36}|latest)?$/.test(body.call))
    throw Error('无效的终端位置');
  return {task:body.task,call:body.call};
}

// One bookmark per desktop profile. Never store command text or PTY data.
// Serialize atomic replacements so a slow earlier write cannot win a race.
export function terminalPosition(profile){
  const file=path.join(profile,'terminal-position.json');
  let pending=Promise.resolve();
  return function position(body){
    if(body===undefined)return pending.then(async()=>{
      try{return ids(await readJson(file))}catch{return undefined}
    });
    const value=ids(body);
    const saved=pending.then(()=>writeJson(file,value));
    pending=saved.catch(()=>{});
    return saved;
  };
}
