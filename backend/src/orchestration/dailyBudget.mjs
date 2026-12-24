import {catSeat} from '../store.mjs';
import {committedMicros} from './settlement.mjs';

export function installBudgets(db){
  db.exec('CREATE TABLE IF NOT EXISTS core_limits (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, body TEXT NOT NULL)');
}
function check(ok){
  if(!ok)throw Object.assign(Error('预算应为正整数调用次数或非负人民币金额。'),{status:400,code:'INVALID_BUDGET'});
}
function cap(input){
  check(input&&typeof input==='object'&&!Array.isArray(input)&&Object.keys(input).every(k=>['calls','cny'].includes(k)));
  const {calls,cny}=input;
  check(calls===undefined||Number.isSafeInteger(calls)&&calls>0);
  check(cny===undefined||Number.isFinite(cny)&&cny>=0&&cny<=1e8);
  return {calls,cny};
}
export function limits(db){
  const row=db.prepare('SELECT version,body FROM core_limits WHERE id=1').get();
  return row?{...JSON.parse(row.body),version:row.version}:{version:0,day:{},members:{}};
}
export function changeLimits(db,{day,members,version},ids){
  check(members&&typeof members==='object'&&!Array.isArray(members)&&Object.keys(members).length<=128);
  const next={day:cap(day),members:Object.fromEntries(Object.entries(members).map(([id,value])=>{
    check(ids.includes(id));return [id,cap(value)];
  }))};
  db.exec('BEGIN IMMEDIATE');
  try{
    if(limits(db).version!==version)throw Object.assign(Error('预算设置已更新，请重新读取。'),{status:409,code:'LIMIT_CONFLICT'});
    db.prepare('INSERT OR REPLACE INTO core_limits VALUES (1,?,?)').run(version+1,JSON.stringify(next));
    db.exec('COMMIT');
    return {...next,version:version+1};
  }catch(e){db.exec('ROLLBACK');throw e}
}
function add(bucket,micros){
  bucket.calls++;
  if(micros==null)bucket.unknown++;
  else bucket.micros+=micros;
}
const empty=()=>({calls:0,micros:0,unknown:0});
export function dailyUsage(db,now,task){
  const day=empty(),members=Object.create(null),date=now.slice(0,10);
  const record=(id,amount)=>{
    add(day,amount);
    add(members[catSeat(id)]??=empty(),amount);
  };
  // Include a whole pending wave from the live transaction, replacing the persisted task.
  for(const row of db.prepare(`SELECT agent_id, reserved_micros, estimate_micros,
    json_extract(snapshot,'$.billedMicros') billed FROM core_ledger WHERE phase!='released'
    AND (task_id!=? OR json_extract(snapshot,'$.kind')='consultation') AND substr(coalesce(json_extract(snapshot,'$.reservedAt'),updated_at),1,10)=?`).all(task?.id??'',date)){
    record(row.agent_id,row.billed??(row.reserved_micros==null?null:Math.max(row.reserved_micros,row.estimate_micros??0)));
  }
  for(const c of task?.orchestration.invocations??[]){
    if(c.providerCallState==='definitely_not_executed'||c.status==='cancelled'&&!c.providerCallStartedAt)continue;
    if((c.reservedAt??c.providerCallStartedAt??c.startedAt??now).slice(0,10)===date)
      record(c.agentId,c.billedMicros==null&&!c.quote?null:committedMicros(c));
  }
  return {day,members,date};
}
export function budgetIssue(db,task,now,agentId,pricing){
  if(!db?.prepare)return;
  const policy=limits(db);
  const seat=catSeat(agentId),member=policy.members[seat];
  if(!member&&!Object.keys(policy.day).length)return;
  const usage=dailyUsage(db,now,task);
  for(const [cap,used] of [[policy.day,usage.day],[member,usage.members[seat]??empty()]]){
    if(!cap)continue;
    if(used.calls>=cap.calls)return 'DAILY_CALL_LIMIT';
    if(cap.cny===undefined)continue;
    if(used.unknown||pricing?.reservedMicros==null)return 'DAILY_COST_UNKNOWN';
    if(used.micros+pricing.reservedMicros>Math.floor(cap.cny*1e6))return 'DAILY_COST_LIMIT';
  }
}
