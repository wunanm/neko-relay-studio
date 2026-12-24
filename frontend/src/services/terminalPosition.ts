// A killed Electron process can lose its latest localStorage writes.
// Read the desktop bookmark before mounting the task list. Web stays per origin.
const key='neko:last-terminal';
const historyKey=(id:string)=>'neko:history:'+id;

export async function restoreTerminalPosition(){
  try{
    const saved=await window.desktopAPI?.terminalPosition?.();
    if(saved===undefined)return;
    if(!saved){localStorage.removeItem(key);return}
    localStorage.setItem(key,saved.task);
    if(saved.call)localStorage.setItem(historyKey(saved.task),saved.call);
    else localStorage.removeItem(historyKey(saved.task));
  }catch{/* Keep the browser's own last position when the desktop is unavailable. */}
}
function persist(){
  const task=localStorage.getItem(key);
  const position=task?{task,call:localStorage.getItem(historyKey(task))||''}:null;
  void window.desktopAPI?.terminalPosition?.(position).catch(()=>{});
}
export function rememberTerminal(task:string){
  if((localStorage.getItem(key)||'')===task)return;
  if(task)localStorage.setItem(key,task);
  else localStorage.removeItem(key);
  persist();
}
export function rememberHistory(task:string,call:string){
  const k=historyKey(task);
  if((localStorage.getItem(k)||'')===call)return;
  if(call)localStorage.setItem(k,call);
  else localStorage.removeItem(k);
  if(localStorage.getItem(key)===task)persist();
}
