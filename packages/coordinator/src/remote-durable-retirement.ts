import {RuntimeStopVerificationError, waitForRemoteRuntimeStop, type VerifyRemoteRuntimeStop} from './remote-runtime-stop-verification.ts';
export {RETIREMENT_POLL_BACKOFF_MS, retirementBackoffMs} from './remote-runtime-stop-verification.ts';
import type {ClientChannel} from 'ssh2';
import {CrossnodeError} from '../../contracts/src/error.ts';
import type {DurableCursor} from '../../agent-host/src/durable-runtime.ts';
import {Nodes,durableNodeRuntimeMatches,remoteCommand,windowsFramedNodeStdinCommand} from './nodes.ts';
import type {RemoteDurableRuntimeRecord} from './remote-durable-runtime.ts';

/** Executed as the recorded execution user. The guard and publication have no
 * async gap; a saved terminal cursor cannot authorize stopping a newer input.
 * No raw lease, process arguments, message body or arbitrary error is returned. */
export const remoteDurableIdleRetireScript=String.raw`
const fs=require('fs'),path=require('path'),crypto=require('crypto'),cp=require('child_process');
const arg=process.argv[1]==='-'?process.argv[2]:process.argv[1],q=JSON.parse(Buffer.from(arg,'base64').toString()),root=q.runtime_directory,win=process.platform==='win32';
const deny=code=>{throw Object.assign(Error(code),{safeCode:code});};
const samePath=(a,b)=>win?path.win32.resolve(a).toLowerCase()===path.win32.resolve(b).toLowerCase():a===b;
try{
 const ds=fs.lstatSync(root);if(!ds.isDirectory()||ds.isSymbolicLink()||(!win&&(ds.uid!==process.getuid()||(ds.mode&0o077))))deny('RUNTIME_OWNER_UNVERIFIED');
 const read=(name,max,optional=false)=>{try{
  if(path.basename(name)!==name)deny('RUNTIME_OWNER_UNVERIFIED');
  const file=path.join(root,name),s=fs.lstatSync(file);
  if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||(!win&&(s.uid!==process.getuid()||(s.mode&0o077)))||s.size>max)deny('RUNTIME_OWNER_UNVERIFIED');
  return {file,stat:s,value:JSON.parse(fs.readFileSync(file,'utf8'))};
 }catch(e){if(optional&&e.code==='ENOENT')return null;throw e;}};
 const bootstrap=read('runtime-bootstrap.json',16384),b=bootstrap.value,owned=read('runtime-durable-owner.json',8192),o=owned.value;
 if(b.durable!==true||b.parent_stdin!==false||b.protocol_version!==3||!samePath(b.runtime_directory,root)||
  !/^[a-f0-9]{48}$/.test(b.control_lease)||crypto.createHash('sha256').update(b.control_lease).digest('hex')!==q.lease_sha256||
  !samePath(b.command_file,path.join(root,'runtime-command-'+b.control_lease+'.json'))||o.version!==1||o.lease_sha256!==q.lease_sha256||
  !Number.isSafeInteger(o.pid)||o.pid<1||!['running','closed'].includes(o.state))deny('RUNTIME_OWNER_UNVERIFIED');
 const alive=()=>{
  if(win){
   try{process.kill(o.pid,0);}catch(e){if(e.code==='ESRCH')return false;if(e.code!=='EPERM')throw e;}
   if(typeof o.start_ticks==='string'&&/^\d+$/.test(o.start_ticks)){
    const ps=path.win32.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const r=cp.spawnSync(ps,['-NoLogo','-NoProfile','-NonInteractive','-Command',"$ProgressPreference='SilentlyContinue';$ErrorActionPreference='Stop';try{$p=[Diagnostics.Process]::GetProcessById("+o.pid+");try{Write-Output('TICKS|'+$p.StartTime.ToFileTimeUtc())}catch{$s=[wmisearcher]('SELECT CreationDate FROM Win32_Process WHERE ProcessId="+o.pid+"');$rows=@($s.Get());if($rows.Count -eq 0){Write-Output 'DEAD'}elseif($rows[0].CreationDate){Write-Output('WMI|'+[Management.ManagementDateTimeConverter]::ToDateTime($rows[0].CreationDate).ToFileTime())}else{Write-Output 'ALIVE'}}}catch [ArgumentException]{Write-Output 'DEAD'}catch{Write-Output 'ALIVE'}"],{encoding:'utf8',windowsHide:true,timeout:10000});
    if(!r.error&&r.status===0){
     const out=r.stdout.trim();
     if(out==='DEAD')return false;
     if(out.startsWith('TICKS|'))return out.slice(6)===o.start_ticks;
     if(out.startsWith('WMI|')){const v=out.slice(4);if(/^\d+$/.test(v)){const d=BigInt(v)-BigInt(o.start_ticks);return d>=-10000000n&&d<=10000000n;}}
    }
   }
   return true;
  }
  try{
  const dir='/proc/'+o.pid,s=fs.statSync(dir),v=fs.readFileSync(dir+'/stat','utf8');
  return s.uid===process.getuid()&&v.slice(v.lastIndexOf(')')+2).trim().split(/\s+/)[19]===o.start_ticks&&
   fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim()===o.boot_id;
 }catch(e){if(['ENOENT','ESRCH'].includes(e.code))return false;throw e;}};
 if(o.state==='closed'||!alive()){console.log(JSON.stringify({ok:true,state:'stopped_or_exiting'}));}
 else {
  const name='runtime-events-'+q.lease_sha256+'.jsonl',file=path.join(root,name),s=fs.lstatSync(file);
  if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||(!win&&(s.uid!==process.getuid()||(s.mode&0o077))))deny('RUNTIME_OWNER_UNVERIFIED');
  if(!Number.isSafeInteger(q.cursor.seq)||q.cursor.seq<1||!Number.isSafeInteger(q.cursor.offset)||q.cursor.offset<1||q.cursor.offset>s.size||s.size-q.cursor.offset>2097152)deny('RUNTIME_IDLE_UNCONFIRMED');
  const fd=fs.openSync(file,'r');let after,terminal,interruptRequest,interruptProof;
  try{
   // A confirmed Claude interruption can name many cancelled input UUIDs.
   const start=Math.max(0,q.cursor.offset-262144),tail=Buffer.alloc(q.cursor.offset-start);fs.readSync(fd,tail,0,tail.length,start);
   if(tail[tail.length-1]!==10)deny('RUNTIME_IDLE_UNCONFIRMED');
   const previous=tail.lastIndexOf(10,tail.length-2),line=tail.subarray(previous+1,tail.length-1).toString('utf8');
   terminal=JSON.parse(line);
   if(terminal.version!==1||terminal.lease_sha256!==q.lease_sha256||terminal.seq!==q.cursor.seq||terminal.offset!==q.cursor.offset||
    terminal.frame?.type!=='crossnode.runtime.done'||terminal.frame.id!==q.session_id||terminal.frame.reusable!==true)deny('RUNTIME_IDLE_UNCONFIRMED');
   if(terminal.frame.status==='cancelled'){
    const frame=terminal.frame,identity=value=>typeof value==='string'&&value.length>0&&value.length<=200;
    if(!identity(q.expected_native_session_id))deny('RUNTIME_IDLE_UNCONFIRMED');
    if((q.provider==='claude'||q.provider==='antigravity'||q.provider==='minimax'||q.provider==='zcode'||q.provider==='grok'||q.provider==='hermes')&&!frame.codex_interrupt_receipt){
      const proof=frame.interrupt_receipt;
      if(!proof||!identity(proof.native_input_id)||!Array.isArray(proof.cancelled_message_ids)||
        proof.cancelled_message_ids.length>1000||!proof.cancelled_message_ids.every(identity))deny('RUNTIME_IDLE_UNCONFIRMED');
      interruptProof=proof;
    }else if(q.provider==='codex'&&!frame.interrupt_receipt){
      const proof=frame.codex_interrupt_receipt;
      if(!proof||!identity(proof.native_turn_id)||proof.interrupted!==true)deny('RUNTIME_IDLE_UNCONFIRMED');
      interruptProof=proof;
    }else deny('RUNTIME_IDLE_UNCONFIRMED');
    if(interruptProof.native_session_id!==q.expected_native_session_id||
      typeof interruptProof.request_id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(interruptProof.request_id))deny('RUNTIME_IDLE_UNCONFIRMED');
    interruptRequest=read('runtime-interrupt-'+q.lease_sha256.slice(0,32)+'.json',4096,true);
    const request=interruptRequest?.value;
    if(!request||request.version!==1||request.action!=='interrupt'||request.lease!==b.control_lease||
      request.session_id!==q.session_id||request.id!==interruptProof.request_id)deny('RUNTIME_IDLE_UNCONFIRMED');
   }else if(terminal.frame.status!=='completed')deny('RUNTIME_IDLE_UNCONFIRMED');
   after=Buffer.alloc(s.size-q.cursor.offset);fs.readSync(fd,after,0,after.length,q.cursor.offset);
  }finally{fs.closeSync(fd);}
  let seq=q.cursor.seq,offset=q.cursor.offset;
  for(const line of after.toString('utf8').split('\n')){
   if(!line)continue;const event=JSON.parse(line);
   const frame=event.frame;
   // Completed read-only control queries may arrive after done. Their id is
   // the query correlation id; session_id and lease bind the owning turn.
   const readonlyReply=['crossnode.runtime.native_metadata','crossnode.runtime.model_catalog','crossnode.runtime.mcp_status','crossnode.runtime.quota_read'].includes(frame?.type)&&
    frame.lease===b.control_lease&&frame.session_id===q.session_id&&typeof frame.id==='string'&&frame.id.length>0;
   const stoppedReply=!!interruptProof&&frame?.type==='crossnode.runtime.interrupt_receipt'&&
    frame.lease===b.control_lease&&frame.session_id===q.session_id&&frame.id===interruptProof.request_id&&
    frame.result?.status==='stopped'&&frame.result.reusable===true&&frame.result.native_session_id===q.expected_native_session_id;
   if(event.version!==1||event.lease_sha256!==q.lease_sha256||event.seq!==seq+1||event.offset!==offset+Buffer.byteLength(line)+1||
    !(frame?.type==='crossnode.runtime.dashboard'&&frame.id===q.session_id||readonlyReply||stoppedReply))deny('RUNTIME_IDLE_UNCONFIRMED');
   seq=event.seq;offset=event.offset;
  }
  const inbox=read(path.basename(b.command_file),67108864,true);
  if(inbox&&(inbox.value.id!==q.session_id||inbox.value.input?.dsh_lease_id!==b.control_lease))deny('RUNTIME_IDLE_UNCONFIRMED');
  // The coordinator also fences this saved candidate against active admissions.
  // Recheck filesystem identity immediately before the single close publication.
  const same=(a,c)=>a.dev===c.dev&&a.ino===c.ino&&a.size===c.size&&a.mtimeMs===c.mtimeMs&&a.ctimeMs===c.ctimeMs;
  if(!same(s,fs.lstatSync(file))||!same(bootstrap.stat,fs.lstatSync(bootstrap.file))||
    !same(owned.stat,fs.lstatSync(owned.file))||interruptRequest&&!same(interruptRequest.stat,fs.lstatSync(interruptRequest.file))||!alive())deny('RUNTIME_IDLE_UNCONFIRMED');
  const nextInbox=read(path.basename(b.command_file),67108864,true);
  if(!!inbox!==!!nextInbox||inbox&&(!same(inbox.stat,nextInbox.stat)||nextInbox.value.id!==q.session_id))deny('RUNTIME_IDLE_UNCONFIRMED');
  const target=path.join(root,'runtime-close-'+q.lease_sha256.slice(0,32)+'.json'),tmp=target+'.'+crypto.randomBytes(8).toString('hex')+'.tmp';
  const out=fs.openSync(tmp,'wx',0o600);try{fs.writeFileSync(out,JSON.stringify({version:1,lease:b.control_lease,action:'close'}));fs.fsyncSync(out);}finally{fs.closeSync(out);}
  try{fs.renameSync(tmp,target);}finally{try{fs.unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;}}
  console.log(JSON.stringify({ok:true,state:'stop_published'}));
 }
}catch(error){console.log(JSON.stringify({ok:false,code:['RUNTIME_OWNER_UNVERIFIED','RUNTIME_IDLE_UNCONFIRMED'].includes(error.safeCode)?error.safeCode:'RUNTIME_OWNER_UNVERIFIED'}));}
`;

export interface RetireRemoteDurableRuntimeOptions {
  nodes:Nodes;
  record:RemoteDurableRuntimeRecord;
  sessionId:string;
  provider?:string;
  nativeSessionId?:string;
  cursor:DurableCursor;
  signal?:AbortSignal;
  verifyStopped:VerifyRemoteRuntimeStop;
  /** Called only after the remote guard confirms a live idle owner and publishes close. */
  onStopPublished?:()=>void;
}

/** Retire only a persisted terminal runtime before a new admission or compact.
 * This function cannot attach tools, launch a provider or resend any input. */
export async function retireRemoteDurableRuntime(options:RetireRemoteDurableRuntimeOptions):Promise<{stopped:true}>{
  const {nodes,record}=options;
  if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(options.sessionId)||
    !/^[a-f0-9]{64}$/.test(record.lease_sha256)||!Number.isSafeInteger(options.cursor.seq)||options.cursor.seq<1||
    !Number.isSafeInteger(options.cursor.offset)||options.cursor.offset<1)
    throw new CrossnodeError('RUNTIME_OWNER_UNVERIFIED','旧云端会话的持久运行记录无效。');
  const abort=new AbortController(),signal=AbortSignal.any([abort.signal,...(options.signal?[options.signal]:[])]);
  const timer=setTimeout(()=>abort.abort(),20000);
  let channel:ClientChannel|undefined;
  const assertNode=()=>{if(!durableNodeRuntimeMatches(nodes,record.node_id,record.node_runtime_hash))
    throw new CrossnodeError('NODE_CONFIG_CHANGED','旧云端会话的节点配置已变化，不能关闭其运行。');};
  try{
    assertNode();signal.throwIfAborted();await nodes.ensureConnected(record.node_id,signal);assertNode();
    const input={...record,session_id:options.sessionId,cursor:options.cursor,
      provider:options.provider,expected_native_session_id:options.nativeSessionId};
    const config=nodes.config(record.node_id);
    const windows=config.remote_platform==='windows';
    const payloadArg=Buffer.from(JSON.stringify(input)).toString('base64');
    const framed=windows
      ?windowsFramedNodeStdinCommand(config,['-',payloadArg],remoteDurableIdleRetireScript,20000)
      :null;
    channel=await nodes.exec(record.node_id,framed
      ?framed.command
      :remoteCommand(config,['-e',remoteDurableIdleRetireScript,payloadArg]),{project_id:record.project_id,signal});
    const current=channel;
    const raw=await new Promise<string>((yes,no)=>{
      const chunks:Buffer[]=[];let total=0,settled=false;
      const done=(error?:Error)=>{if(settled)return;settled=true;signal.removeEventListener('abort',cancel);error?no(error):yes(Buffer.concat(chunks).toString('utf8'));};
      const cancel=()=>{current.close();done(new CrossnodeError('RUNTIME_TERMINATION_UNCONFIRMED','旧云端运行的关闭结果尚未确认。'));};
      signal.addEventListener('abort',cancel,{once:true});
      current.on('data',(bytes:Buffer)=>{total+=bytes.length;if(total>4096)done(new CrossnodeError('RUNTIME_OWNER_UNVERIFIED','云端运行校验响应无效。'));else chunks.push(Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes));});
      current.stderr.resume();current.once('error',()=>done(new CrossnodeError('DISCONNECTED','云端运行校验连接中断。')));
      current.once('close',(code?:number)=>done(code===0?undefined:new CrossnodeError(code==null?'DISCONNECTED':'RUNTIME_COMMAND_FAILED','云端空闲运行校验未完成。')));
      if(signal.aborted)cancel();else if(framed)current.end(framed.payload);else current.end();
    });
    let result:{ok?:boolean;code?:string;state?:string};
    try{result=JSON.parse(raw);}catch{throw new CrossnodeError('RUNTIME_OWNER_UNVERIFIED','云端空闲运行校验响应无效。');}
    if(result.ok!==true||!['stopped_or_exiting','stop_published'].includes(result.state??'')){
      const code=result.code==='RUNTIME_IDLE_UNCONFIRMED'?'RUNTIME_IDLE_UNCONFIRMED':'RUNTIME_OWNER_UNVERIFIED';
      throw new CrossnodeError(code,code==='RUNTIME_IDLE_UNCONFIRMED'
        ?'旧云端会话仍有未确认的活动，尚不能关闭或替换；原上下文已保留。':'旧云端会话的运行归属校验未通过。');
    }
    if(result.state==='stop_published')options.onStopPublished?.();
    await waitForRemoteRuntimeStop(probeSignal=>{assertNode();return options.verifyStopped(probeSignal);},signal);
    return {stopped:true};
  }catch(error){
    if(signal.aborted&&(!(error instanceof RuntimeStopVerificationError)||options.signal?.aborted))throw new CrossnodeError(options.signal?.aborted?'CANCELLED':'RUNTIME_TERMINATION_UNCONFIRMED',
      options.signal?.aborted?'旧运行清理已取消，原归属记录保留。':'旧云端运行的关闭结果尚未确认，原归属记录保留。');
    throw error;
  }finally{clearTimeout(timer);abort.abort();channel?.close();}
}
