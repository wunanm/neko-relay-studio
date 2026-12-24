// IndexedDB uses structured cloning. Never stringify entire conversations on a keystroke.
let opening:Promise<IDBDatabase>|undefined;
function database(){
  if(!opening){
    opening=new Promise<IDBDatabase>((resolve,reject)=>{
      const request=indexedDB.open('neko-local-history',1);
      request.onupgradeneeded=()=>request.result.createObjectStore('records');
      request.onerror=()=>reject(request.error);
      request.onsuccess=()=>{
        const db=request.result;
        db.onversionchange=()=>{db.close();opening=undefined};
        resolve(db);
      };
    });
    opening.catch(()=>{opening=undefined});
  }
  return opening;
}

export async function saveRecord(key:string,value:unknown){
  const db=await database();
  await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction('records','readwrite');
    tx.oncomplete=()=>resolve();
    tx.onabort=()=>reject(tx.error);
    tx.objectStore('records').put(value,key);
  });
  // A legacy copy is removed only after the replacement is durable.
  try{localStorage.removeItem(key)}catch{/* storage blocked */}
}

export async function loadRecord<T>(key:string):Promise<T|undefined>{
  const db=await database();
  // A migration is a read-if-absent and an insert in one transaction.
  // If the user made a newer selection, the IndexedDB copy always wins.
  let legacy:string|null=null;
  try{legacy=localStorage.getItem(key)}catch{/* restricted browser storage */}
  const value=await new Promise<T|undefined>((resolve,reject)=>{
    const tx=db.transaction('records',legacy===null?'readonly':'readwrite');
    const store=tx.objectStore('records');
    const req=store.get(key);
    let result:T|undefined;
    req.onsuccess=()=>{
      result=req.result;
      if(result!==undefined||legacy===null)return;
      try{
        result=JSON.parse(legacy) as T;
        store.add(result,key);
      }catch(error){tx.abort();reject(error)}
    };
    tx.oncomplete=()=>resolve(result);
    tx.onabort=()=>reject(tx.error);
  });
  if(legacy!==null){
    try{if(localStorage.getItem(key)===legacy)localStorage.removeItem(key)}catch{/* keep legacy copy */}
  }
  return value;
}
