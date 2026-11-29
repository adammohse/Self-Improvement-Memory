import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import {homedir} from 'node:os';
import {join,isAbsolute,resolve} from 'node:path';
import {mkdir,lstat,realpath} from 'node:fs/promises';
import {digest,observation,writer,search} from './archive.mjs';
const configured=process.env.SIM_ARCHIVE_ROOT;
const base=configured ?? join(homedir(),'.pi-sim');
const root=join(base,'passive-v2');
const legacy=join(base,'sessions');
let identity:{dev:number,ino:number}|null=null;
async function verify(_force=false){
 if(!isAbsolute(base))throw Error('ARCHIVE_PATH_INVALID');
 if(!configured)await mkdir(base,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
 const s=await lstat(base);
 const normalize=(p:string)=>process.platform==='win32'?p.toLowerCase():p;
 if(!s.isDirectory()||s.isSymbolicLink()||normalize(await realpath(base))!==normalize(resolve(base)))throw Error('UNSAFE_PATH');
 if(identity&&(identity.dev!==s.dev||identity.ino!==s.ino))throw Error('ROOT_CHANGED');
 identity={dev:s.dev,ino:s.ino};
}
export default function(pi:ExtensionAPI){
 const w=writer(root,verify);let reading=false,closed=false,observationErrors=0;
 const status=()=>({...w.status(),observation_errors:observationErrors,mode:'passive_archive',model_write_tools:0,autonomous_inference:false});
 const capture=(type:string,event:any,ctx:any)=>{try{if(!ctx.isProjectTrusted())return;const id=ctx.sessionManager.getSessionId();if(typeof id==='string'&&id.length>0&&id.length<=512)w.record(observation(type,event,digest(id)));}catch{observationErrors++;}};
 pi.on('session_start',(e,c)=>{capture('session_start',e,c);});
 pi.on('input',(e,c)=>{capture('input',e,c);});
 pi.on('agent_start',(e,c)=>{capture('agent_start',e,c);});
 pi.on('agent_end',(e,c)=>{capture('agent_end',e,c);});
 pi.on('turn_start',(e,c)=>{capture('turn_start',e,c);});
 pi.on('turn_end',(e,c)=>{capture('turn_end',e,c);});
 pi.on('tool_execution_start',(e,c)=>{capture('tool_execution_start',e,c);});
 pi.on('tool_execution_end',(e,c)=>{capture('tool_execution_end',e,c);});
 pi.on('user_bash',(e,c)=>{capture('user_bash',e,c);});
 pi.on('session_shutdown',async(e,c)=>{capture('session_shutdown',e,c);closed=true;await w.close();});
 pi.registerCommand('sim-status',{description:'Show passive SIM archive status',handler:async(_args,c)=>{if(c.hasUI)c.ui.notify(JSON.stringify(status()),'info');}});
 pi.registerTool({name:'sim_search',label:'SIM historical observations',description:'Read bounded privacy-filtered historical event metadata. No raw commands, prompts, outputs, or task certification. Search by event type, tool name, or session hash.',parameters:Type.Object({query:Type.String({maxLength:128}),limit:Type.Optional(Type.Integer({minimum:1,maximum:20})),session_hash:Type.Optional(Type.String({pattern:'^[a-f0-9]{64}$'}))},{additionalProperties:false}),annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},async execute(_id,p,signal,_update,c){
  const error=()=>({content:[{type:'text' as const,text:'SIM_READ_UNAVAILABLE'}],details:{status:'unavailable'},isError:true});
  if(closed||reading||!c.isProjectTrusted()||signal?.aborted)return error();reading=true;
  try{const session=c.sessionManager.getSessionId();await verify(true);const result=await search(root,legacy,{...p,signal});await verify(true);if(closed||signal?.aborted||!c.isProjectTrusted()||session!==c.sessionManager.getSessionId())return error();return {content:[{type:'text' as const,text:JSON.stringify(result)}],details:result,isError:false};}catch{return error();}finally{reading=false;}
 }});
}
