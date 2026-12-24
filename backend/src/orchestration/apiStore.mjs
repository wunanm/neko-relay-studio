import {channelReceipts,installChannels,linkTask,listChannels,changeChannel,prepareMessage,channel} from './channels.mjs';
import {installRecycle,recycle} from './recycle.mjs';
import {relayDiscussion} from './relayApproval.mjs';
import {createRoom,installRoom} from './room.mjs';
import {beginConsultation} from './consultation.mjs';
import {installNotifications} from './notifications.mjs';
import {installBudgets,limits,changeLimits,dailyUsage} from './dailyBudget.mjs';
import {ownership} from './ownership.mjs';
import {installFlights} from './flights.mjs';
import {installTerminalJournal} from './terminalJournal.mjs';
import { installExperience } from './experience.mjs';
import { installLedger, readLedger, recordUsage } from './ledger.mjs';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

// Read earlier review verdicts without rewriting stored events or usage.
function legacyRevision(status, failureReason) {
  return status === 'failed' && failureReason === 'REVIEW_REJECTED';
}

function parseTask(json) {
  const task = JSON.parse(json);
  const state = task.orchestration;
  if(state.status==='blocked' && state.blockedReason==='APPROVAL_REJECTED'){
    state.status=state.approvals?.at(-1)?.gate==='merge'?'rejected':'cancelled';
    if(state.status==='rejected')task.stage='REJECTED';
    delete state.blockedReason;
  }
  if (legacyRevision(state.status, state.failureReason)) {
    task.stage = 'IN_REVIEW';
    state.status = 'needs_revision';
    state.nodeStates.review.status = 'succeeded';
    delete state.failureReason;
  }
  return task;
}

// Only the orchestration API opens this database. Legacy launches need no SQLite.
export function createApiStore(file,broadcast=undefined) {
  const room=createRoom(channelId=>broadcast?.('channel_activity',{channelId}));
  let db, experience, terminal, flights, notices, owner;
  function read(id) {
    const row = db.prepare('SELECT body FROM core_tasks WHERE id = ?').get(id);
    return row && parseTask(row.body);
  }

  // The task and its retry marker are durable together. Derived data can
  // fail independently and is retried from the latest snapshot on restart.
  function refreshIndex(id) {
    try {
      db.exec('BEGIN IMMEDIATE');
      const task=read(id);
      if(task)experience.index(task);
      db.prepare('DELETE FROM core_index_queue WHERE task_id=?').run(id);
      db.exec('COMMIT');
    }catch(e){
      if(db.isTransaction)db.exec('ROLLBACK');
      console.warn('经验索引稍后重试',e.code??e.name);
    }
  }
  const indexed=new Set(['completed','needs_revision','failed','blocked','cancelled','rejected']);
  return {
    async open() {
      if (db) return;
      const { DatabaseSync } = await import('node:sqlite');
      if (db) return;
      mkdirSync(path.dirname(file), { recursive: true });
      const connection = new DatabaseSync(file);
      try {
        connection.exec(`
          PRAGMA busy_timeout=5000;
          PRAGMA journal_mode=WAL;
          PRAGMA synchronous=FULL;
          PRAGMA foreign_keys=ON;
          CREATE TABLE IF NOT EXISTS core_tasks(id TEXT PRIMARY KEY, body TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS core_index_queue(
            task_id TEXT PRIMARY KEY REFERENCES core_tasks(id) ON DELETE CASCADE
          );
          CREATE TABLE IF NOT EXISTS core_screenshots(
            task_id TEXT NOT NULL REFERENCES core_tasks(id) ON DELETE CASCADE,
            image_id TEXT NOT NULL, jpeg BLOB NOT NULL, PRIMARY KEY(task_id, image_id)
          );
          CREATE TABLE IF NOT EXISTS core_writebacks(
            task_id TEXT PRIMARY KEY REFERENCES core_tasks(id), token TEXT NOT NULL, body TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS core_commands(
            scope TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, response TEXT NOT NULL
          );
        `);
        installLedger(connection);
        installRoom(connection);
        installChannels(connection);
        installRecycle(connection);
        installBudgets(connection);
        notices=installNotifications(connection);
        terminal=installTerminalJournal(connection);
        if(file!==':memory:'){
          owner=ownership(file,DatabaseSync);
          room.recover(connection,owner);
          flights=installFlights(connection,file,owner);
        }
        experience = installExperience(connection,true);
        db = connection;
        for(const row of db.prepare('SELECT task_id FROM core_index_queue').all())refreshIndex(row.task_id);
      } catch (error) {
        connection.close();
        throw error;
      }
    },
    read,
    get notices(){return notices},
    get terminal(){return terminal},
    get flights(){return flights},
    get experience() { return experience; },
    pendingWrites(){
      return db.prepare('SELECT body FROM core_writebacks').all().map(r=>JSON.parse(r.body));
    },
    claimWrite(row){
      // A second app instance must never rewind a live writer. Compare the
      // entire old row so concurrent recoverers cannot both take ownership.
      if(owner?owner.active(row.pid,row.lease):row.pid===process.pid)return false;
      const previous=JSON.stringify(row);
      row.pid=process.pid;
      if(owner)row.lease=owner.acquire();
      return db.prepare('UPDATE core_writebacks SET body=? WHERE task_id=? AND token=? AND body=?')
        .run(JSON.stringify(row),row.id,row.token,previous).changes===1;
    },
    beginWrite(row,retry){
      const busy=()=>{throw Object.assign(Error('项目正在写回或尚未恢复。'),{status:409,code:'WRITEBACK_PENDING'})};
      db.exec('BEGIN IMMEDIATE');
      try{
        if(read(row.id)?.updatedAt!==row.input.expectedUpdatedAt)busy();
        if(retry)this.dropWrite(retry);
        const base=p=>path.resolve(p).toLowerCase()+path.sep;
        for(const other of this.pendingWrites()){
          const a=base(row.physical),b=base(other.physical);
          if(a.startsWith(b)||b.startsWith(a)||row.key===other.key)busy();
        }
        if(owner)row.lease=owner.acquire();
        db.prepare('INSERT INTO core_writebacks VALUES (?,?,?)').run(row.id,row.token,JSON.stringify(row));
        db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e}
    },
    saveWrite(row){
      const result=db.prepare('UPDATE core_writebacks SET body=? WHERE task_id=? AND token=?')
        .run(JSON.stringify(row),row.id,row.token);
      if(!result.changes)throw Error('写回记录已失效');
    },
    dropWrite(row,connection=db){
      const result=connection.prepare('DELETE FROM core_writebacks WHERE task_id=? AND token=?').run(row.id,row.token);
      if(!result.changes)throw Error('找不到原写回记录');
    },
    hasCommand(scope) {
      return Boolean(db.prepare('SELECT 1 FROM core_commands WHERE scope=?').get(scope));
    },
    budgets(input,ids){
      const policy=input?changeLimits(db,input,ids):limits(db);
      return {policy,usage:dailyUsage(db,new Date().toISOString())};
    },
    searchText(query) {
      const matches=[];
      const rows=db.prepare(`SELECT id, json_extract(body,'$.command') AS request,
        json_extract(body,'$.orchestration.documents."result.md"') AS result FROM core_tasks`);
      for(const row of rows.iterate()){
        for(const [source,raw] of [['交付',row.result],['需求',row.request]]){
          if(typeof raw!=='string')continue;
          const at=raw.toLowerCase().indexOf(query);
          if(at<0)continue;
          const start=Math.max(0,at-20),end=Math.min(raw.length,at+query.length+32);
          matches.push({id:row.id,source,snippet:(start?'…':'')+raw.slice(start,end).replace(/\s+/g,' ')+(end<raw.length?'…':'')});
          break;
        }
      }
      const found=new Set(matches.map(m=>m.id));
      for(const row of db.prepare("SELECT task_id,text FROM core_room WHERE peer='' AND task_id IS NOT NULL ORDER BY seq DESC").iterate()){
        if(found.has(row.task_id))continue;
        const at=row.text.toLowerCase().indexOf(query);
        if(at<0)continue;
        matches.push({id:row.task_id,source:'工友群',snippet:row.text.slice(Math.max(0,at-20),at+query.length+32)});
        found.add(row.task_id);
      }
      return matches;
    },
    list() {
      return db.prepare(`SELECT id, json_extract(body, '$.title') AS title,
        json_extract(body, '$.workspacePath') AS workspacePath,
        json_extract(body, '$.orchestration.teamIds') AS teamIds,
        coalesce((SELECT json_extract(h.value,'$.to') FROM json_each(core_tasks.body,'$.orchestration.handoffs') h WHERE h.key=json_extract(body, '$.orchestration.plan.nodes[0].id') LIMIT 1),
          (SELECT h.value FROM json_each(core_tasks.body,'$.orchestration.assignments') h WHERE h.key=json_extract(body, '$.orchestration.plan.nodes[0].id') LIMIT 1),
          json_extract(body, '$.orchestration.plan.nodes[0].selection.pinned'),
          CASE WHEN json_extract(body, '$.orchestration.mode') <> 'smart'
            THEN json_extract(body, '$.orchestration.selection.candidates[0]') END) AS author,
        CASE WHEN json_array_length(body, '$.orchestration.plan.nodes') > 1
          THEN coalesce((SELECT json_extract(h.value,'$.to') FROM json_each(core_tasks.body,'$.orchestration.handoffs') h WHERE h.key=json_extract(body, '$.orchestration.plan.nodes[#-1].id') LIMIT 1),
          (SELECT h.value FROM json_each(core_tasks.body,'$.orchestration.assignments') h WHERE h.key=json_extract(body, '$.orchestration.plan.nodes[#-1].id') LIMIT 1),
            json_extract(body, '$.orchestration.plan.nodes[#-1].selection.pinned')) END AS reviewer,
        CASE WHEN json_extract(body, '$.orchestration.mode')='smart' THEN 'smart'
          WHEN json_type(body, '$.orchestration.project') IS NOT NULL
          THEN json_extract(body, '$.orchestration.plan.strategy') END AS strategy,
        json_extract(body, '$.orchestration.failureReason') AS failureReason,
        CASE WHEN json_extract(body,'$.orchestration.status')='blocked' AND json_extract(body,'$.orchestration.blockedReason')='APPROVAL_REJECTED'
          THEN CASE WHEN json_extract(body,'$.orchestration.approvals[#-1].gate')='merge' THEN 'rejected' ELSE 'cancelled' END
          ELSE json_extract(body, '$.orchestration.status') END AS status, json_extract(body, '$.updatedAt') AS updatedAt
        FROM core_tasks ORDER BY updatedAt DESC`).all().map(({ failureReason,teamIds,...row }) => {
          if(teamIds)row.teamIds=JSON.parse(teamIds);
          if (legacyRevision(row.status, failureReason)) row.status = 'needs_revision';
          return row;
        });
    },
    room:(task,input,agents,cards)=>room.request(db,task,input,agents,cards),
    recycle:(body,legacy)=>recycle(db,body,legacy,room.busyIn),
    channels:()=>listChannels(db),
    lastConsultations(){
      // Only numeric receipts, never messages from other channels.
      return db.prepare(`SELECT agent_id agent,model,json_extract(snapshot,'$.profile.reasoningEffort') effort,
        json_extract(snapshot,'$.context.preset') preset,input_tokens input,output_tokens output
        FROM core_ledger WHERE json_extract(snapshot,'$.channelId') IS NOT NULL AND phase='usage_recorded'
        AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL ORDER BY rowid DESC LIMIT 100`).all();
    },
    channelSearch(query){
      const results=[];
      for(const r of db.prepare(`SELECT m.channel_id channelId,m.id,m.thread,m.text FROM core_room m
        JOIN core_channels c ON c.id=m.channel_id WHERE m.peer='' AND c.kind='group' ORDER BY seq DESC`).iterate()){
        const at=r.text.toLowerCase().indexOf(query.toLowerCase());
        if(at<0)continue;
        results.push({...r,text:r.text.slice(Math.max(0,at-16),at+query.length+26)});
        if(results.length===60)break;
      }
      return results;
    },
    changeChannel:(input,directory)=>changeChannel(db,input,directory),
    channel:id=>channel(db,id),
    channelReceipts:id=>channelReceipts(db,id),
    channelRoom(id,body,directory,cards,refresh=()=>directory){
      const req=prepareMessage(db,id,body,directory,read);
      req.group.learning=experience.stamp();
      if(body?.relay!=null&&!body.action)return relayDiscussion(db,id,body,req,refresh,read,room);
      return room.request(db,req.task,req.input,[],cards,req.group,req.agent);
    },
    channelActivity:room.activity,
    runningRelays:room.relays,
    roomBusy:room.busy,
    stopRoom:()=>room.close(),
    beginConsultation:(id,model,request,stats)=>beginConsultation(db,id,model,request,stats),
    ledger: id => readLedger(db, id),
    saveImages(id, images) {
      const insert = db.prepare('INSERT OR IGNORE INTO core_screenshots(task_id,image_id,jpeg) VALUES(?,?,?)');
      for (const [key, jpeg] of images) insert.run(id, key, jpeg);
    },
    image(id, key) {
      return db.prepare('SELECT jpeg FROM core_screenshots WHERE task_id=? AND image_id=?').get(id, key)?.jpeg;
    },
    // Synchronous transaction. Never perform provider or network I/O here.
    commit(scope, fingerprint, apply) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const prior = scope && db.prepare('SELECT * FROM core_commands WHERE scope = ?').get(scope);
        let task,reindex=false;
        if (prior) {
          if (prior.fingerprint !== fingerprint) {
            throw Object.assign(new Error('幂等键已用于其他请求'), { code: 'IDEMPOTENCY_KEY_REUSED', status: 409 });
          }
          task = parseTask(prior.response);
        } else {
          task = apply(db);
          if (!task) {
            db.exec('ROLLBACK');
            return {};
          }
          const json = JSON.stringify(task);
          reindex=indexed.has(task.orchestration.status)||indexed.has(db.prepare(
            "SELECT json_extract(body,'$.orchestration.status') AS status FROM core_tasks WHERE id=?").get(task.id)?.status);
          db.prepare('INSERT INTO core_tasks VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
            .run(task.id, json);
          linkTask(db,task,task.channelId);
          flights?.settle(task);
          recordUsage(db, task);
          if(reindex)db.prepare('INSERT OR IGNORE INTO core_index_queue VALUES(?)').run(task.id);
          if (scope) db.prepare('INSERT INTO core_commands VALUES (?, ?, ?)').run(scope, fingerprint, json);
        }
        db.exec('COMMIT');
        if(reindex)refreshIndex(task.id);
        if(!prior&&task)flights?.committed(task);
        return { task, replay: Boolean(prior) };
      } catch (error) {
        if(db.isTransaction)db.exec('ROLLBACK');
        throw error;
      }
    },
    close() {
      const stopping=experience?.close();
      flights?.close();flights=undefined;
      owner?.close();owner=undefined;
      db?.close();
      db = experience = undefined;
      return stopping;
    }
  };
}
