import {randomUUID} from 'node:crypto';
import {lstatSync,unlinkSync} from 'node:fs';
import {alive} from './inbox.mjs';

// A kernel-held SQLite lock survives a stalled event loop and is released
// even on abrupt process death. No heartbeat expiry can evict a live owner.
export function ownership(file,Database){
  const id=randomUUID();
  const location=token=>file+'.owner-'+token;
  let held;
  return {
    acquire(){
      if(!held){
        const connection=new Database(location(id));
        try{connection.exec('BEGIN EXCLUSIVE');held=connection}
        catch(error){connection.close();throw error}
      }
      return id;
    },
    active(pid,token){
      if(!pid)return false;
      if(!token)return alive(pid); // Older records have no independent lease.
      if(!/^[a-f0-9-]{36}$/.test(token))return true;
      if(held&&token===id)return true;
      let probe;
      try{
        const candidate=location(token);
        if(!lstatSync(candidate).isFile())return true;
        probe=new Database(candidate,{readOnly:true});
        probe.prepare('PRAGMA schema_version').get();
        return false;
      }catch(error){
        // Busy, permission failures and unreadable locks are never grounds
        // to seize a project. A missing lease was explicitly released.
        return error.code!=='ENOENT';
      }finally{probe?.close()}
    },
    close(){
      if(!held)return;
      held.close();
      held=undefined;
      try{unlinkSync(location(id))}catch{/* an unlocked marker is harmless */}
    }
  };
}
