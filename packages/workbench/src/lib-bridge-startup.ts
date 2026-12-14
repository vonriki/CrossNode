import { codexTransportNotice } from './lib-codex-transport.ts';
import type {StartupEvent} from './lib-agent-activity.ts';

import { startupEvidence, type SendTiming } from './lib-send-timing.ts';

const measured = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const between = (start?: string, end?: string) => start && end ? measured(Date.parse(end) - Date.parse(start)) : null;
const stages = ['maintenance','handoff','bridge','snapshot','config_read','requirements','initialize','thread_start','thread_fork','thread_resume','child_threads','permission','catalog','worker_to_input','native_ack'] as const;

/** Durations are local to the browser, Host or Worker. Never sum overlapping spans. */
export function bridgeStartup(events: readonly StartupEvent[], sessionId: string,
  context: {createdAt?: string; firstResponseAt?: string; browser?: SendTiming} = {}) {
  const rows = [...new Map(events.filter(e=>e.session_id===sessionId).map(e=>[e.sequence,e])).values()]
    .sort((a,b)=>a.sequence-b.sequence);
  const object=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'?value as Record<string,unknown>:{};
  const first=(phases:string[])=>rows.find(e=>e.kind==='session.activity'&&phases.includes(String(object(e.payload).phase)));
  const duration=(start:StartupEvent|undefined,end:StartupEvent|undefined)=>{
    if(!start||!end||end.sequence<start.sequence)return null;
    const value=Date.parse(end.created_at)-Date.parse(start.created_at);
    return Number.isFinite(value)&&value>=0?value:null;
  };
  const preparation=(stages:string[])=>rows.find(e=>e.kind==='session.preparation'&&stages.includes(String(object(e.payload).stage)));
  const elapsed=(event:StartupEvent|undefined)=>{
    const value=object(event?.payload).elapsed_ms;
    return typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
  };
  const components=preparation(['components_reused','components_uploaded']);
  const upload=rows.findLast(e=>e.kind==='session.preparation'&&object(e.payload).stage==='uploading_components');
  const bytes=object(upload?.payload).transferred_bytes;
  const cliStart=first(['starting_cli']),restore=first(['restoring_session']);
  const fork=first(['forking_session']);
  const forkEnd=rows.find(e=>fork&&e.sequence>fork.sequence&&
    (e.kind==='session.activity'&&object(e.payload).phase!=='forking_session'||
      object(object(e.payload).native).type==='crossnode.error'||['session.failed','session.cancelled'].includes(e.kind)));
  const accepted=first(['validating_message','configuring_permissions','submitting_message','waiting_model']);
  const native = (e: StartupEvent) => object(object(e.payload).native);
  const receipt = rows.find(e => native(e).startup_timing);
  const timing = object(receipt && native(receipt).startup_timing);
  const ms = object(timing.ms);
  const confirmed = receipt && measured(ms.native_ack) !== null && native(receipt).method === 'crossnode/runtimeProgress' &&
    object(native(receipt).params).phase === 'waiting_model' && !object(native(receipt).params).api_retry;
  const ack = confirmed ? receipt : rows.find(e=>['accepted','both'].includes(startupEvidence(e) ?? ''));
  const actualStart = rows.find(e=>['started','both'].includes(startupEvidence(e) ?? ''));
  const admission = rows.find(e=>e.kind === 'session.activity' && object(e.payload).submission);
  const initial = object(object(admission?.payload).submission);
  const fromHost = (event?: StartupEvent) => {
    const elapsed = duration(admission,event);
    const total = measured(initial.total_ms);
    return elapsed !== null && total !== null ? total + elapsed : null;
  };
  const attempted = receipt && ['crossnode/antigravity','crossnode/grok','crossnode/hermes','crossnode/minimax','crossnode/zcode'].includes(String(native(receipt).method)) &&
    object(native(receipt).params).event === 'turn_started' ? receipt : undefined;
  const observed = [
    {id:'click_ack',milliseconds:measured(context.browser?.ackSeen)},
    {id:'click_started',milliseconds:measured(context.browser?.startedSeen)},
    {id:'host_ack',milliseconds:fromHost(ack)},
    {id:'host_started',milliseconds:fromHost(actualStart)},
    {id:'host_attempt',milliseconds:fromHost(attempted)},
    {id:'session_ack',milliseconds:!admission?between(context.createdAt,ack?.created_at):null},
    {id:'session_started',milliseconds:!admission?between(context.createdAt,actualStart?.created_at):null},
    {id:'session_attempt',milliseconds:!admission?between(context.createdAt,attempted?.created_at):null},
  ].filter((x):x is {id:string;milliseconds:number}=>x.milliseconds!==null);
  const primary = ['click_started','click_ack','host_started','host_ack','host_attempt','session_started','session_ack','session_attempt']
    .map(id=>observed.find(x=>x.id===id)).find(Boolean);
  // session.started can project waiting_model before a real input is written.
  const waiting = receipt ? (native(receipt).type === 'crossnode.error' ? undefined : receipt) : first(['waiting_model']);
  const activity = ['thinking','responding','reading','searching','editing','running_command','testing','building','browsing','waiting_input','waiting_approval'];
  const output=rows.find(e=>waiting&&e.sequence>waiting.sequence&&
    (e.kind==='message.delta'||e.kind==='reasoning.delta'||e.kind==='tool.requested'||
      (e.kind==='session.activity'&&activity.includes(String(object(e.payload).phase)))));
  const textAt = context.firstResponseAt ?? rows.find(e => e.kind === 'message.delta' &&
    typeof object(e.payload).text === 'string' && object(e.payload).text)?.created_at;
  const queued = rows.find(e=>e.kind==='session.queued');
  const isConnecting = (e: StartupEvent) => e.kind === 'session.activity' && object(e.payload).phase === 'connecting_node';
  const afterQueue = queued && rows.find(e=>e.sequence > queued.sequence &&
    (isConnecting(e) || e.kind === 'session.preparing' || e.kind === 'session.running'));
  const runtimeStart = first(['preparing_runtime']);
  const connectStart = rows.find(isConnecting);
  const connectBefore = duration(connectStart, queued ?? runtimeStart);
  const connectAfter = duration(afterQueue && isConnecting(afterQueue) ? afterQueue : undefined, runtimeStart);
  const connection = connectBefore === null ? connectAfter : connectBefore + (connectAfter ?? 0);

  // Do not count retries after a tool has started or include model time following a fallback.
  const start = rows.find(e=>native(e).method === 'turn/started');
  const params = object(start && native(start).params);
  const turn = object(params.turn).id;
  const notices = rows.filter(e=> (!waiting || e.sequence > waiting.sequence) &&
    (!output || e.sequence < output.sequence) && (!textAt || Date.parse(e.created_at) <= Date.parse(textAt)))
    .flatMap(event=>{
      const notice = codexTransportNotice(event);
      if (!notice || (params.threadId && notice.thread !== params.threadId) ||
          (turn && notice.turn && notice.turn !== turn)) return [];
      return [{ ...notice, event }];
    });
  const fallback = notices.find(n=>n.kind==='https');
  const retries = notices.filter(n=>n.kind==='retry' &&
    (!fallback || (n.thread===fallback.thread && n.event.sequence < fallback.event.sequence)));
  const reconnect = duration(retries[0]?.event, fallback?.event);
  const transfer = object(object(preparation(['turn_files_ready','turn_publication_unconfirmed'])?.payload).transfer);
  const hostTiming = object(object(preparation(['runtime_identity_ready'])?.payload).host_timing);
  const overlap=object(object(preparation(['turn_files_ready','turn_publication_unconfirmed'])?.payload).overlap_ms);
  const workerReceipt = rows.find(e=>e.kind==='native.event' && native(e).type==='crossnode.command_accepted' &&
    native(e).model_submission_confirmed===false);
  const details = [
    {id:'projection',milliseconds:measured(hostTiming.projection_ms)},
    {id:'execution',milliseconds:measured(hostTiming.execution_ms)},
    {id:'attachment_checks',milliseconds:measured(hostTiming.attachments_ms)},
    {id:'authority',milliseconds:measured(hostTiming.authority_ms)},
    {id:'context',milliseconds:measured(hostTiming.context_ms)},
    {id:'runtime_wait',milliseconds:measured(hostTiming.runtime_wait_ms)},
    {id:'loop_active',milliseconds:measured(hostTiming.loop_active_ms)},
    {id:'runtime_environment',milliseconds:measured(hostTiming.environment_ms)},
    {id:'runtime_bundle',milliseconds:measured(hostTiming.bundle_ms)},
    ...['messages','detail','lists'].filter(k=>(measured(overlap[k])??0)>0)
      .map(k=>({id:'overlap_'+k,milliseconds:measured(overlap[k])})),
    {id:'single_publish',milliseconds:measured(transfer.publish_turn_ms)},
    {id:'stage_upload',milliseconds:measured(transfer.stage_ms)},
    {id:'stage_commit',milliseconds:measured(transfer.commit_ms)},
    {id:'cns_queue',milliseconds:measured(transfer.queue_ms)},
    {id:'cns_server',milliseconds:measured(transfer.server_ms)},
    {id:'worker_receipt',milliseconds:workerReceipt?measured(native(workerReceipt).worker_receipt_ms):null},
    {id:'send_queue',milliseconds:measured(initial.queue_ms)},
    {id:'preflight',milliseconds:measured(initial.preflight_ms)},
    {id:'admission_wait',milliseconds:measured(initial.admission_wait_ms)},
    {id:'persist',milliseconds:measured(initial.persist_ms)},
    {id:'publish_unknown',milliseconds:elapsed(preparation(['turn_publication_unconfirmed']))},
    {id:'storage',milliseconds:measured(context.browser?.storage)},
    {id:'receipt',milliseconds:measured(context.browser?.receipt)},
    {id:'text_received',milliseconds:measured(context.browser?.textReceived)},
    {id:'rendered',milliseconds:measured(context.browser?.rendered)},
    {id:'host_text',milliseconds:between(context.createdAt,textAt)},
    {id:'queued',milliseconds:duration(queued, afterQueue)},
    {id:'prewarm_wait',milliseconds:elapsed(preparation(['prewarm_wait']))},
    {id:'unused_prewarm',milliseconds:elapsed(preparation(['unused_prewarm_stopped']))},
    {id:'mcp_maintenance',milliseconds:elapsed(preparation(['mcp_maintenance_done']))},
    {id:'reconnect',milliseconds:reconnect},
    ...stages.map(id=>({id,milliseconds:measured(ms[id])})),
    {id:'ack_text',milliseconds:between(ack?.created_at,textAt)},
    {id:'https_text',milliseconds:between(fallback?.event.created_at,textAt)},
  ].filter((item): item is {id:string;milliseconds:number} => item.milliseconds!==null);
  const cli = timing.cli === 'prewarmed' || timing.cli === 'cold' || timing.cli === 'resident' ? timing.cli : null;
  const catalog = typeof timing.catalog === 'string' && ['no_client','unchanged','refreshed','inactive','timeout'].includes(timing.catalog) ? timing.catalog : null;
  const reused=rows.find(e=>e.kind==='runtime.reused');
  const separatedRuntimeCheck=preparation(['checking_previous_runtime','previous_runtime_checked']);
  const failedStages = Array.isArray(timing.failed) ? timing.failed : [];
  const failed = stages.filter(id => failedStages.includes(id));
  const phases = [
      {id:'connection',milliseconds:connection},
      {id:'runtime_identity',milliseconds:elapsed(preparation(['runtime_identity_ready']))},
      ...(separatedRuntimeCheck ? [
        {id:'previous_runtime_check',milliseconds:elapsed(preparation(['previous_runtime_checked']))},
        {id:'previous_runtime_close',milliseconds:elapsed(preparation(['previous_runtime_stopped']))},
      ] : [{id:'previous_runtime',milliseconds:elapsed(preparation(['previous_runtime_stopped']))}]),
      {id:'components',milliseconds:elapsed(components)},
      {id:'tunnel',milliseconds:elapsed(preparation(['tunnel_ready']))},
      {id:'file_channel',milliseconds:elapsed(preparation(['file_channel_ready']))},
      {id:'runtime_directory',milliseconds:elapsed(preparation(['runtime_directory_ready']))},
      {id:'bootstrap',milliseconds:elapsed(preparation(['bootstrap_staged']))},
      {id:'remote_preparation',milliseconds:duration(preparation(['preparing_remote_runtime']),preparation(['starting_worker']))},
      {id:'worker_start',milliseconds:elapsed(preparation(['worker_started']))},
      {id:'worker_handshake',milliseconds:elapsed(preparation(['worker_ready']))},
      {id:'turn_files',milliseconds:elapsed(preparation(['turn_files_ready']))},
      {id:'fork',milliseconds:duration(fork,forkEnd)},
      {id:'agent',milliseconds:duration(cliStart,restore??accepted)},
      {id:'restore',milliseconds:duration(restore,accepted)},
      {id:'submission',milliseconds:receipt ? null : duration(first(['submitting_message']),waiting)},
      {id:'first_output',milliseconds:duration(waiting,output)},
  ];
  // Prefer measured stages to totals. Long time to text may include useful tool work.
  const spans = [...details,...phases].filter(s=>s.milliseconds!==null &&
    !['host_text','rendered','text_received','receipt','worker_to_input','ack_text','https_text','loop_active'].includes(s.id) &&
    s.id !== 'first_output' &&
    s.milliseconds >= (['config_read','requirements','permission','catalog','reconnect'].includes(s.id)?500:1000));
  const slow = spans.sort((a,b)=>b.milliseconds!-a.milliseconds!)[0];
  const highlight = slow?.id ?? failed[0] ??
    details.find(s=>['worker_to_input','receipt'].includes(s.id)&&s.milliseconds>=1000)?.id;
  return {
    observed, primary, buffered: context.browser?.buffered === true,
    threadStandby:cli==='prewarmed' && (timing.thread_standby==='resume' || timing.thread_standby==='fresh')
      ? timing.thread_standby : null,
    imageRefs:measured(transfer.image_refs),imageBytesSaved:measured(transfer.image_bytes_saved),
    retries: retries.length, httpsFallback: !!fallback,
    cli, catalog, details, failed, highlight, resumed: timing.resume === true && (cli === 'prewarmed' || cli === 'cold') && !!ack,
    component_mode: components ? String(object(components.payload).stage)==='components_reused'?'reused' as const:'uploaded' as const : null,
    upload_bytes:typeof bytes==='number'&&Number.isSafeInteger(bytes)&&bytes>=0?bytes:null,
    runtime_reused:typeof object(reused?.payload).reused==='boolean'?object(reused?.payload).reused as boolean:null,
    stages: phases,
  };
}
