// IndexedDB can retain original-image payloads across service-worker/browser restarts.
async function studioOutbox() {
  return new Promise((resolve,reject)=>{const r=indexedDB.open('studio-image-results',1);r.onupgradeneeded=()=>r.result.createObjectStore('results',{keyPath:'job_id'});r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
}
async function studioSaveResult(job_id,data) {
  const db=await studioOutbox();
  try {await new Promise((resolve,reject)=>{const tx=db.transaction('results','readwrite');tx.objectStore('results').put({job_id,data});tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});}
  finally{db.close();}
}
let studioFlushing=false;
async function studioFlushResults(post) {
  if(studioFlushing)return;studioFlushing=true;
  let db;
  try {
    db=await studioOutbox();
    const rows=await new Promise((resolve,reject)=>{const r=db.transaction('results').objectStore('results').getAll();r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
    for(const row of rows){
      if(row.orphan)continue;
      try{await post(`/jobs/${row.job_id}/result`,row.data);}
      catch(e){
        if(!String(e.message).includes('bridge_http_404'))throw e;
        // Retain an orphaned image for recovery while allowing later jobs to proceed.
        await new Promise((resolve,reject)=>{const tx=db.transaction('results','readwrite');tx.objectStore('results').put({...row,orphan:true});tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});
        continue;
      }
      await new Promise((resolve,reject)=>{const tx=db.transaction('results','readwrite');tx.objectStore('results').delete(row.job_id);tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});
    }
  }finally{db?.close();studioFlushing=false;}
}
