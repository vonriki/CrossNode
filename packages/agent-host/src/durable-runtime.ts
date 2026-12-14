import * as fs from 'node:fs';
import {verifiedRuntimeCgroup, type RuntimeCgroupBinding} from './runtime-cgroup.ts';
import path from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import { readAntigravityPromptAnchor,readClaudePromptAnchor,readCodexPromptAnchor,readGrokPromptAnchor,readHermesPromptAnchor,readMinimaxPromptAnchor,readZcodePromptAnchor, runtimeContextReceiptSchema,type RuntimeContextReceipt } from './runtime-context-receipt.ts';
import { promptSha256 } from './native-fork.ts';
import { atomicRenameSync, samePlatformPath, windowsCurrentProcessIdentity } from './windows-control-platform.ts';

export const durableJournalFilename=(digest:string)=>{
  if(!/^[a-f0-9]{64}$/.test(digest))throw new Error('Invalid durable journal identity.');
  return 'runtime-events-'+digest+'.jsonl';
};
export const durableOwnerFilename='runtime-durable-owner.json';
export const durableMaxFrameBytes=10*1024*1024;
export interface DurableCursor {seq:number;offset:number}
export interface DurableFrame {version:1;lease_sha256:string;seq:number;offset:number;frame:Record<string,unknown>}
export interface DurableRuntimeJournalOptions {
  /** Max wait (ms) before flushing buffered rebuildable streaming deltas. 0 disables group commit. Default: 12. */
  groupCommitMaxWaitMs?: number;
  /** Max buffered bytes before flushing rebuildable streaming deltas immediately. Default: 32768. */
  groupCommitMaxBytes?: number;
  /** Max buffered frames before flushing rebuildable streaming deltas immediately. Default: 64. */
  groupCommitMaxFrames?: number;
  /** Optional error hook when a timer-driven flush fails. */
  onFlushError?: (error: unknown) => void;
}
export interface DurableRuntimeJournalStats {
  appended_frames: number;
  critical_frames: number;
  rebuildable_frames: number;
  flushes: number;
  batched_flushes: number;
  pending_frames: number;
  pending_bytes: number;
}
const CLAUDE_REBUILDABLE_DELTAS = new Set(['text_delta', 'thinking_delta', 'input_json_delta', 'signature_delta']);
const CODEX_REBUILDABLE_METHODS = new Set([
  'item/agentMessage/delta',
  'item/plan/delta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
  'item/commandExecution/outputDelta',
  'item/fileChange/outputDelta',
]);
const ACP_REBUILDABLE_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk']);
const DSH_REBUILDABLE_CHUNKS = new Set(['text-delta', 'reasoning-delta', 'tool-call-delta']);

/** Only high-frequency rebuildable streaming deltas may share a short group-commit
 * window. All lifecycle, acceptance, control, tool, completion, error and prompt-anchor
 * frames flush synchronously with fdatasync before returning. */
export function isRebuildableDurableFrame(frame: Record<string, unknown>): boolean {
  if (frame.type === 'crossnode.runtime.stderr') return true;
  if (frame.type !== 'crossnode.runtime.event') return false;
  const event = frame.event;
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  const record = event as Record<string, unknown>;
  // Claude streaming content deltas (excludes message_delta which carries usage/stop_reason).
  if (record.type === 'stream_event') {
    const inner = record.event;
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      const innerRec = inner as Record<string, unknown>;
      if (innerRec.type === 'content_block_delta') {
        const delta = innerRec.delta;
        if (delta && typeof delta === 'object' && !Array.isArray(delta)) {
          return typeof (delta as Record<string, unknown>).type === 'string' &&
            CLAUDE_REBUILDABLE_DELTAS.has((delta as Record<string, unknown>).type as string);
        }
      }
    }
    return false;
  }
  const method = record.method;
  if (typeof method !== 'string') return false;
  if (CODEX_REBUILDABLE_METHODS.has(method)) return true;
  if (method === 'session/update') {
    const crossnode = record.crossnode;
    if (crossnode && typeof crossnode === 'object' && (crossnode as Record<string, unknown>).replay === true) return false;
    const params = record.params;
    const update = params && typeof params === 'object' ? (params as Record<string, unknown>).update : undefined;
    if (update && typeof update === 'object' && !Array.isArray(update)) {
      const kind = (update as Record<string, unknown>).sessionUpdate;
      return typeof kind === 'string' && ACP_REBUILDABLE_UPDATES.has(kind);
    }
    return false;
  }
  if (method === 'crossnode/assistantStream') {
    const params = record.params;
    const streamFrame = params && typeof params === 'object' ? (params as Record<string, unknown>).frame : undefined;
    if (streamFrame && typeof streamFrame === 'object' && !Array.isArray(streamFrame)) {
      const sf = streamFrame as Record<string, unknown>;
      if (sf.type === 'chunk' && sf.chunk && typeof sf.chunk === 'object' && !Array.isArray(sf.chunk)) {
        const chunkType = (sf.chunk as Record<string, unknown>).type;
        return typeof chunkType === 'string' && DSH_REBUILDABLE_CHUNKS.has(chunkType);
      }
    }
    return false;
  }
  return false;
}
export const durableLeaseDigest=(lease:string)=>{
  if(!/^[a-f0-9]{48}$/.test(lease))throw new Error('Invalid durable runtime lease.');
  return createHash('sha256').update(lease).digest('hex');
};
export function readDurableBootstrap(filename:string,expectedDigest?:string):{
  runtime_directory:string;control_lease:string;durable:true;parent_stdin:false;protocol_version:3;command_file:string;
}{
  const stat=fs.lstatSync(filename);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>16384||
     (process.platform!=='win32'&&(stat.mode&0o077))||(process.getuid&&stat.uid!==process.getuid()))throw new Error('Invalid durable runtime bootstrap.');
  const value=JSON.parse(fs.readFileSync(filename,'utf8'));
  if(value.durable!==true||value.parent_stdin!==false||value.protocol_version!==3||
     !path.isAbsolute(value.runtime_directory)||!samePlatformPath(path.dirname(filename),value.runtime_directory)||
     !samePlatformPath(path.dirname(value.command_file),value.runtime_directory)||
     expectedDigest&&durableLeaseDigest(value.control_lease)!==expectedDigest)throw new Error('Durable runtime ownership changed.');
  durableLeaseDigest(value.control_lease);return value;
}
function privateRecord(directory:string,name:string,value:unknown){
  const file=path.join(directory,name),tmp=file+'.'+randomBytes(8).toString('hex')+'.tmp';
  const fd=fs.openSync(tmp,'wx',0o600);
  try{fs.writeFileSync(fd,JSON.stringify(value)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  let primaryError: unknown;
  try { atomicRenameSync(tmp, file); } catch (error) { primaryError = error; }
  try { fs.unlinkSync(tmp); } catch (error) { if (primaryError === undefined && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (primaryError !== undefined) throw primaryError;
}
/** One journal writer owns one worker lease. A second process cannot restart
 * the same worker or replay its accepted commands after an ambiguous launch. */
export class DurableRuntimeJournal {
  readonly digest:string;
  private readonly leaseJson:string;
  private fd:number;
  private seq=0;
  private offset=0;
  private closed=false;
  private owner:Record<string,unknown>;
  private currentCommand?: {id:string;provider:'claude'|'codex'|'antigravity'|'minimax'|'zcode'|'grok'|'hermes';prompt_sha256:string;native_session_id?:string;goal_id?:string};
  private directory:string;
  private readonly groupCommitMaxWaitMs:number;
  private readonly groupCommitMaxBytes:number;
  private readonly groupCommitMaxFrames:number;
  private readonly onFlushError?:(error:unknown)=>void;
  private pendingBuffers:Buffer[]=[];
  private pendingBytes=0;
  private pendingFrames=0;
  private flushTimer?:ReturnType<typeof setTimeout>;
  private flushError?:unknown;
  private appendedFrames=0;
  private criticalFrames=0;
  private rebuildableFrames=0;
  private flushes=0;
  private batchedFlushes=0;
  constructor(directory:string,lease:string,options:DurableRuntimeJournalOptions={}){
    this.directory=directory;
    this.digest=durableLeaseDigest(lease);
    this.leaseJson=JSON.stringify(this.digest);
    this.groupCommitMaxWaitMs=options.groupCommitMaxWaitMs===undefined?12:Math.max(0,Math.min(250,Math.trunc(options.groupCommitMaxWaitMs)));
    this.groupCommitMaxBytes=options.groupCommitMaxBytes===undefined?32*1024:Math.max(1,Math.min(durableMaxFrameBytes,Math.trunc(options.groupCommitMaxBytes)));
    this.groupCommitMaxFrames=options.groupCommitMaxFrames===undefined?64:Math.max(1,Math.min(1024,Math.trunc(options.groupCommitMaxFrames)));
    this.onFlushError=options.onFlushError;
    const stat=fs.lstatSync(directory);
    if(!stat.isDirectory()||stat.isSymbolicLink()||(process.platform!=='win32'&&(stat.mode&0o077))||
       (process.getuid&&stat.uid!==process.getuid()))throw new Error('Invalid durable runtime directory.');
    this.fd=fs.openSync(path.join(directory,durableJournalFilename(this.digest)),'wx',0o600);
    let start_ticks:string|undefined,boot_id:string|undefined,user_sid:string|undefined;
    let cgroup:RuntimeCgroupBinding|undefined;
    if(process.platform==='linux'){
      const value=fs.readFileSync('/proc/self/stat','utf8');
      start_ticks=value.slice(value.lastIndexOf(')')+2).trim().split(/\s+/)[19];
      boot_id=fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
      cgroup=verifiedRuntimeCgroup(this.digest,process.getuid!());
    }else if(process.platform==='win32'){
      const winId=windowsCurrentProcessIdentity();
      start_ticks=winId.start_ticks;user_sid=winId.user_sid;
    }
    this.owner={version:1,lease_sha256:this.digest,pid:process.pid,start_ticks,boot_id,...(cgroup?{cgroup}:{}),...(user_sid?{user_sid}:{}),state:'running',created_at:new Date().toISOString()};
    privateRecord(directory,durableOwnerFilename,this.owner);
  }
  private encodeFrame(seq:number,frame:Record<string,unknown>):{bytes:Buffer;offset:number}{
    // Serialize the frame payload once, then solve the exact byte offset
    // convergence in pure arithmetic without re-stringifying the payload.
    const frameJson=JSON.stringify(frame);
    if(frameJson===undefined)throw new Error('Durable runtime frame must serialize to JSON.');
    const prefix=`{"version":1,"lease_sha256":${this.leaseJson},"seq":${seq},"frame":${frameJson},"offset":`;
    const baseLen=Buffer.byteLength(prefix)+2;
    let offset=this.offset+baseLen+1;
    for(;;){
      const next=this.offset+baseLen+String(offset).length;
      if(next===offset)break;
      offset=next;
    }
    return {bytes:Buffer.from(prefix+String(offset)+'}\n'),offset};
  }
  flush():void{
    if(this.flushError!==undefined)throw this.flushError;
    if(this.flushTimer!==undefined){clearTimeout(this.flushTimer);this.flushTimer=undefined;}
    if(this.pendingBuffers.length===0)return;
    if(this.closed)throw new Error('Durable journal is closed.');
    const buffers=this.pendingBuffers;
    const frames=this.pendingFrames;
    this.pendingBuffers=[];
    this.pendingBytes=0;
    this.pendingFrames=0;
    const chunk=buffers.length===1?buffers[0]!:Buffer.concat(buffers);
    try{
      let written=0;
      while(written<chunk.length)written+=fs.writeSync(this.fd,chunk,written,chunk.length-written);
      fs.fdatasyncSync(this.fd);
    }catch(error){
      this.flushError=error;
      throw error;
    }
    this.flushes++;
    if(frames>1)this.batchedFlushes++;
  }
  stats():DurableRuntimeJournalStats{
    return {
      appended_frames:this.appendedFrames,
      critical_frames:this.criticalFrames,
      rebuildable_frames:this.rebuildableFrames,
      flushes:this.flushes,
      batched_flushes:this.batchedFlushes,
      pending_frames:this.pendingFrames,
      pending_bytes:this.pendingBytes,
    };
  }
  append(frame:Record<string,unknown>):DurableFrame {
    if(this.closed)throw new Error('Durable journal is closed.');
    if(this.flushError!==undefined)throw this.flushError;
    const seq=this.seq+1;
    const {bytes,offset}=this.encodeFrame(seq,frame);
    const rebuildable=this.groupCommitMaxWaitMs>0&&isRebuildableDurableFrame(frame);
    this.pendingBuffers.push(bytes);
    this.pendingBytes+=bytes.length;
    this.pendingFrames++;
    this.seq=seq;
    this.offset=offset;
    this.appendedFrames++;
    if(!rebuildable){
      // Critical frames (and any prompt anchor) flush all prior buffered deltas
      // plus themselves to stable disk before returning or updating owner state.
      this.criticalFrames++;
      this.flush();
      // This bounded stop receipt does not declare completion or advance the
      // Host cursor. The matching native anchor has already reached stable disk.
      const current = this.currentCommand;
      if (current && frame.type === 'crossnode.runtime.event' && frame.id === current.id) {
        const anchor = current.provider==='codex'?readCodexPromptAnchor(frame.event):current.provider==='antigravity'?readAntigravityPromptAnchor(frame.event):current.provider==='minimax'?readMinimaxPromptAnchor(frame.event):current.provider==='zcode'?readZcodePromptAnchor(frame.event):current.provider==='grok'?readGrokPromptAnchor(frame.event):current.provider==='hermes'?readHermesPromptAnchor(frame.event):readClaudePromptAnchor(frame.event);
        const existing=this.owner.context as RuntimeContextReceipt|undefined;
        const ownedGoal=current.provider==='codex'&&current.goal_id&&
          (frame.event as {params?:{goal_id?:unknown}})?.params?.goal_id===current.goal_id;
        if (anchor && anchor.prompt_sha256 === current.prompt_sha256 &&
            (!current.goal_id||ownedGoal)&&
            (!current.native_session_id || anchor.native_session_id === current.native_session_id)&&
            (!existing||ownedGoal&&anchor.native_session_id===existing.native_session_id)) {
          const context = runtimeContextReceiptSchema.parse({version:1,lease_sha256:this.digest,
            command_id:current.id,...anchor,anchor_seq:this.seq,...(current.provider==='codex'||current.provider==='antigravity'||current.provider==='minimax'||current.provider==='zcode'||current.provider==='grok'||current.provider==='hermes'?{provider:current.provider}:{})});
          this.owner = {...this.owner,context};
          privateRecord(this.directory,durableOwnerFilename,this.owner);
        }
      }
    }else{
      this.rebuildableFrames++;
      if(this.pendingBytes>=this.groupCommitMaxBytes||this.pendingFrames>=this.groupCommitMaxFrames){
        this.flush();
      }else if(this.flushTimer===undefined){
        this.flushTimer=setTimeout(()=>{
          this.flushTimer=undefined;
          try{this.flush();}
          catch(error){if(this.onFlushError)this.onFlushError(error);else throw error;}
        },this.groupCommitMaxWaitMs);
      }
    }
    return {version:1 as const,lease_sha256:this.digest,seq,offset,frame};
  }
  claim(commandId:string,input:unknown):boolean {
    if(this.closed)throw new Error('Durable journal is closed.');
    if(this.flushError!==undefined)throw this.flushError;
    if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(commandId))throw new Error('Invalid durable command ID.');
    // Ensure any prior rebuildable deltas reach stable disk before admitting
    // a new command or replacing owner context metadata.
    this.flush();
    const hash=createHash('sha256').update(commandId).digest('hex');
    let fd:number;
    try{fd=fs.openSync(path.join(this.directory,'runtime-accepted-'+this.digest+'-'+hash+'.json'),'wx',0o600);}
    catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')return false;throw error;}
    try{fs.writeFileSync(fd,JSON.stringify({version:1,lease_sha256:this.digest,id:commandId,
      request_sha256:createHash('sha256').update(JSON.stringify(input)).digest('hex')})+'\n');fs.fsyncSync(fd);}
    finally{fs.closeSync(fd);}
    // A duplicate claim never clears the current receipt; a new accepted
    // command cannot inherit a prior command's context before its own anchor.
    delete this.owner.context;
    this.currentCommand = undefined;
    const command = input && typeof input === 'object' ? (input as {input?:unknown}).input : undefined;
    if (command && typeof command === 'object') {
      const value = command as {provider?:unknown;prompt?:unknown;resume?:unknown;native_goal?:unknown;native_goal_id?:unknown;control?:unknown};
      if ((value.provider === 'claude'||value.provider==='codex'||value.provider==='antigravity'||value.provider==='minimax'||value.provider==='zcode'||value.provider==='grok'||value.provider==='hermes') && !value.control && typeof value.prompt === 'string')
        this.currentCommand = {id:commandId,provider:value.provider,prompt_sha256:promptSha256(typeof value.native_goal === 'string' ? '/goal ' + value.native_goal : value.prompt),
          ...(value.provider==='codex'&&typeof value.native_goal==='string'&&typeof value.native_goal_id==='string'?{goal_id:value.native_goal_id}:{}),
          ...(typeof value.resume === 'string' ? {native_session_id:value.resume} : {})};
    }
    privateRecord(this.directory,durableOwnerFilename,this.owner);
    return true;
  }
  close(){
    if(this.closed)return;
    try{
      this.flush();
    }finally{
      this.closed=true;
      if(this.flushTimer!==undefined){clearTimeout(this.flushTimer);this.flushTimer=undefined;}
      fs.closeSync(this.fd);
    }
    privateRecord(this.directory,durableOwnerFilename,{...this.owner,state:'closed',seq:this.seq,offset:this.offset,closed_at:new Date().toISOString()});
  }
}

export function parseDurableFrame(line:string,digest:string,cursor:DurableCursor,knownByteLength?:number):DurableFrame {
  const byteLength=knownByteLength??Buffer.byteLength(line);
  if(byteLength>durableMaxFrameBytes)throw new Error('Durable runtime frame exceeds its bound.');
  const value=JSON.parse(line);
  if(value.version!==1||value.lease_sha256!==digest||!Number.isSafeInteger(value.seq)||
    value.seq!==cursor.seq+1||!Number.isSafeInteger(value.offset)||value.offset<=cursor.offset||
    value.offset-cursor.offset!==byteLength+1||!value.frame||typeof value.frame!=='object'||Array.isArray(value.frame))
    throw new Error('Invalid durable runtime event cursor.');
  return value;
}
