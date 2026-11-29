import {createHash,randomUUID} from 'node:crypto';
import {mkdir,lstat,realpath,open,opendir} from 'node:fs/promises';
import {join,resolve,dirname} from 'node:path';
const HASH=/^[a-f0-9]{64}$/;
const SEG=/^[a-f0-9-]{36}\.jsonl$/;
const MAX=2*1024*1024;
export const digest=v=>createHash('sha256').update(v).digest('hex');
const canonical=v=>JSON.stringify(v,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const tools=new Set(['bash','read','write','edit','grep','find','ls','sim_search']);
const events=new Set(['session_start','session_shutdown','agent_start','agent_end','turn_start','turn_end','tool_execution_start','tool_execution_end','user_bash','input']);
const num=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=1e12?v:null;
const hashId=v=>typeof v==='string'&&v.length>0&&v.length<=512?digest(v):null;
export function observation(type,event,session){
 if(!events.has(type)||!HASH.test(session))return null;
 const p={};
 if(type.startsWith('tool_execution_')){
  p.tool_name=tools.has(event.toolName)?event.toolName:'other'; p.tool_call_hash=hashId(event.toolCallId);
  if(type==='tool_execution_end'){p.is_error=typeof event.isError==='boolean'?event.isError:null;p.duration_ms=num(event.durationMs);}
 }
 if(type==='turn_start'||type==='turn_end')p.turn_index=num(event.turnIndex);
 return {timestamp_utc:new Date().toISOString(),session_hash:session,event_type:type,payload:p};
}
async function safe(p,kind){
 const full=resolve(p);let c=full;
 for(;;){const s=await lstat(c);if(s.isSymbolicLink()||(c===full&&!(kind==='file'?s.isFile()&&s.nlink===1:s.isDirectory())))throw Error('UNSAFE_PATH');const parent=dirname(c);if(parent===c)break;c=parent;}
 const actual=await realpath(full);if((process.platform==='win32'?actual.toLowerCase():actual)!==(process.platform==='win32'?full.toLowerCase():full))throw Error('REDIRECTED_PATH');
 return lstat(full);
}
export function writer(root,verify,{interval=1000,maxQueue=256}={}){
 let queue=[],busy=null,closed=false,failed=false,committed=0,dropped=0,uncertain=0,code=null,segment=null,head=null,sequence=0,bytes=0,rootIdentity=null,segmentIdentity=null;
 const status=()=>({state:failed?'degraded':closed?'stopped':'recording',failure_code:code,committed,dropped,uncertain,pending:queue.length,write_in_progress:!!busy});
 const flush=()=>{
  if(busy||failed||!queue.length)return busy;
  const batch=queue.splice(0,64);
  busy=(async()=>{
   let h;let started=false;try{
    await verify();await safe(dirname(root),'directory');await mkdir(root,{recursive:false}).catch(e=>{if(e.code!=='EEXIST')throw e;});const identity=await safe(root,'directory');
    if(rootIdentity&&(identity.dev!==rootIdentity.dev||identity.ino!==rootIdentity.ino))throw Error('ROOT_CHANGED');rootIdentity=identity;
    if(!segment||bytes>MAX-256*1024){segment=join(root,randomUUID()+'.jsonl');head=null;sequence=0;bytes=0;h=await open(segment,'wx');segmentIdentity=await h.stat();}
    else {const s=await safe(segment,'file');if(s.size!==bytes||s.ino!==segmentIdentity.ino||s.dev!==segmentIdentity.dev)throw Error('JOURNAL_CHANGED');h=await open(segment,'a');const t=await h.stat();if(t.ino!==s.ino||t.dev!==s.dev||t.size!==bytes)throw Error('JOURNAL_CHANGED');}
    let next=head,n=sequence;const data=batch.map(r=>{const body={schema:2,...r,sequence:++n,previous_hash:next};next=digest(canonical(body));return JSON.stringify({...body,record_hash:next})+'\n';}).join('');
    started=true;await h.writeFile(data,'utf8');await h.sync();await h.close();h=null;head=next;sequence=n;bytes+=Buffer.byteLength(data);committed+=batch.length;
   }catch(e){failed=true;code=['UNSAFE_PATH','REDIRECTED_PATH','ROOT_CHANGED','JOURNAL_CHANGED','VOLUME_IDENTITY'].includes(e?.message)?e.message:'ARCHIVE_IO_FAILED';if(started)uncertain+=batch.length;else dropped+=batch.length;dropped+=queue.length;queue=[];}
   finally{if(h)await h.close().catch(()=>{});}
  })().finally(()=>{busy=null;});return busy;
 };
 const timer=setInterval(()=>{void flush();},interval);timer.unref?.();
 return {record(r){if(!r)return;if(closed||failed||queue.length>=maxQueue){dropped++;return;}queue.push(r);},status,async close(){closed=true;clearInterval(timer);if(busy)await busy;while(queue.length&&!failed)await flush();return status();},flush};
}
function projection(r,legacy){
 const p=r.payload??{};const t=r.event_type;
 const allowed=legacy?new Set([...events,'session_initialization','native_input_origin','memory_health','interrupted_session_recovery','model_identity','session_metadata','session_transition','project_trust_state','context_resource_utilization','tool_call','tool_result']):events;
 if(!allowed.has(t))return null;
 const out={source:legacy?'legacy':'passive_v2',event_type:t,sequence:r.sequence,timestamp_utc:/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(r.timestamp_utc)?r.timestamp_utc:null,session_hash:legacy?digest(r.session_id):r.session_hash};
 if(t.startsWith('tool_')){out.tool_name=tools.has(p.tool_name)?p.tool_name:'other';out.is_error=typeof p.is_error==='boolean'?p.is_error:null;out.duration_ms=num(p.duration_ms);out.tool_call_hash=HASH.test(p.tool_call_hash??'')?p.tool_call_hash:null;}
 return out;
}
export async function search(root,legacyRoot,{query='',limit=10,session_hash,signal}={}){
 if(typeof query!=='string'||query.length>128||!Number.isInteger(limit)||limit<1||limit>20||(session_hash!==undefined&&!HASH.test(session_hash)))throw Error('SEARCH_ARGUMENTS');
 const coverage={files_scanned:0,files_skipped:0,entries_examined:0,bytes_read:0,bounded:false};const found=[];const terms=query.toLowerCase().trim().split(/\s+/).filter(Boolean);
 const candidates=[];
 for(const [dir,legacy] of [[root,false],[legacyRoot,true]]){
  try{await safe(dir,'directory');const d=await opendir(dir);try{for(;;){signal?.throwIfAborted();const e=await d.read();if(!e)break;if(++coverage.entries_examined>512){coverage.bounded=true;break;}if(e.isSymbolicLink())continue;if(legacy?!(e.isDirectory()&&HASH.test(e.name)):!(e.isFile()&&SEG.test(e.name)))continue;if(legacy&&session_hash&&e.name!==session_hash)continue;const file=legacy?join(dir,e.name,'events.jsonl'):join(dir,e.name);try{const s=await safe(file,'file');candidates.push({file,legacy,key:e.name,mtime:s.mtimeMs});}catch{coverage.files_skipped++;}}}finally{await d.close();}}catch(e){if(signal?.aborted)throw signal.reason;if(e.code!=='ENOENT')coverage.files_skipped++;}
 }
 candidates.sort((a,b)=>b.mtime-a.mtime);if(candidates.length>32)coverage.bounded=true;
 for(const c of candidates.slice(0,32)){
  signal?.throwIfAborted();let h;try{
   const s=await safe(c.file,'file');if(s.size>8*1024*1024||coverage.bytes_read+s.size>16*1024*1024){coverage.bounded=true;coverage.files_skipped++;continue;}
   h=await open(c.file,'r');const st=await h.stat();if(st.ino!==s.ino||st.dev!==s.dev||st.size!==s.size)throw Error('CHANGED');const b=Buffer.alloc(s.size);let off=0;while(off<b.length){const {bytesRead}=await h.read(b,off,b.length-off,off);if(!bytesRead)throw Error('SHORT_READ');off+=bytesRead;}
   const end=await h.stat();const pathEnd=await safe(c.file,'file');if(end.size!==s.size||end.mtimeMs!==s.mtimeMs||end.ctimeMs!==s.ctimeMs||pathEnd.ino!==s.ino||pathEnd.dev!==s.dev||pathEnd.size!==s.size||pathEnd.mtimeMs!==s.mtimeMs||pathEnd.ctimeMs!==s.ctimeMs)throw Error('CHANGED');
   coverage.bytes_read+=b.length;if(b.length&&b.at(-1)!==10)throw Error('INCOMPLETE');let prev=null,seq=0;const local=[];
   for(const line of new TextDecoder('utf-8',{fatal:true}).decode(b).split('\n').slice(0,-1)){
    signal?.throwIfAborted();if(line.length>65536)throw Error('RECORD_LIMIT');const r=JSON.parse(line);let hash,body;
    if(c.legacy){if(typeof r.session_id!=='string'||digest(r.session_id)!==c.key||r.integrity?.previous_record_hash!==prev)throw Error('CHAIN');hash=r.integrity.record_hash;body={...r,integrity:{...r.integrity}};delete body.integrity.record_hash;}
    else{if(r.schema!==2||!HASH.test(r.session_hash)||r.previous_hash!==prev)throw Error('CHAIN');hash=r.record_hash;body={...r};delete body.record_hash;}
    if(r.sequence!==++seq||!HASH.test(hash)||digest(canonical(body))!==hash)throw Error('CHAIN');prev=hash;
    const p=projection(r,c.legacy);if(p&&(!session_hash||p.session_hash===session_hash)&&terms.every(t=>JSON.stringify(p).toLowerCase().includes(t))){local.push(p);if(local.length>limit)local.shift();}
   }
   found.push(...local);coverage.files_scanned++;
  }catch(e){if(signal?.aborted)throw signal.reason;coverage.files_skipped++;}finally{if(h)await h.close().catch(()=>{});}
 }
 return {results:found.sort((a,b)=>String(b.timestamp_utc).localeCompare(String(a.timestamp_utc))).slice(0,limit),coverage,note:'Bounded metadata-only search. Legacy records use chain checks, not full legacy schema validation. No task success certification.'};
}
