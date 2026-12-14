import { z } from 'zod';
import { fail } from '../../contracts/src/index.ts';
import type { PermissionMode } from '../../contracts/src/permissions.ts';
import type { NativeAgentSource } from '../../contracts/src/native-subagents.ts';
import {codexPermissionSelectionSchema} from '../../contracts/src/codex-permission-profiles.ts';
import { modelIdentifierSchema } from '../../contracts/src/model-identifier.ts';
import {
  antigravitySlashCommandSupport,
  type AntigravityAdvertisedCommand,
} from './antigravity-slash-commands.ts';

export const claudeOutputStyles = ['default', 'Concise', 'Explanatory', 'Proactive', 'Learning'] as const;
export const claudeAdvisorPresets = ['fable', 'opus', 'sonnet', 'off'] as const;
const claudeOutputStyleSchema = z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/);
const claudeAdvisorModelSchema = z.union([z.literal('off'), modelIdentifierSchema]);

export interface NativeSlashCommandCapability {
  name: string;
  aliases?: string[];
  description: string;
  argument_hint?: string;
  accepts_argument?: boolean;
  requires_argument?: boolean;
}

const claudeWorkflowSlashCommands: NativeSlashCommandCapability[] = [
  { name: 'code-review', aliases: ['review'], description: 'Review diff, PR, branch, or path for correctness and quality', argument_hint: '[low|medium|high|xhigh|max|ultra] [--fix] [target]', accepts_argument: true },
  { name: 'security-review', description: 'Run a security review of pending changes on the current branch', accepts_argument: true },
  { name: 'simplify', description: 'Review changed code for reuse, simplification, and efficiency', argument_hint: '[target]', accepts_argument: true },
  { name: 'verify', description: 'Verify that a code change behaves as expected by exercising it', accepts_argument: true },
  { name: 'batch', description: 'Research, plan, and execute a large-scale change in parallel', argument_hint: '<instruction>', accepts_argument: true, requires_argument: true },
  { name: 'deep-research', description: 'Run multi-source deep research with adversarial verification', argument_hint: '<question>', accepts_argument: true, requires_argument: true },
  { name: 'debug', description: 'Enable debug logging for this session and diagnose issues', argument_hint: '[issue description]', accepts_argument: true },
  { name: 'init', description: 'Initialize a new CLAUDE.md file with codebase documentation', accepts_argument: false },
  { name: 'recap', description: 'Generate a concise session recap now', accepts_argument: false },
  { name: 'loop', aliases: ['proactive'], description: 'Run a prompt or slash command on a recurring interval', argument_hint: '[interval] [prompt]', accepts_argument: true, requires_argument: true },
];

export const nativeControlsSchema = z.object({
  provider: z.enum(['claude', 'codex', 'dsh', 'antigravity', 'minimax', 'zcode', 'grok', 'hermes']).optional(),
  permission_mode: z.string().min(1).max(80).optional(),
  approval_policy: z.string().min(1).max(80).optional(),
  sandbox_mode: z.string().min(1).max(80).optional(),
  codex_permissions: codexPermissionSelectionSchema.optional(),
  fast_mode: z.boolean().optional(),
  ultracode: z.boolean().optional(),
  output_style: claudeOutputStyleSchema.optional(),
  advisor_model: claudeAdvisorModelSchema.optional(),
}).strict().superRefine((value,ctx)=>{
  if(value.fast_mode!==undefined&&value.provider&&value.provider!=='claude'&&value.provider!=='codex'){
    ctx.addIssue({code:'custom',path:['provider'],message:'Fast mode belongs to Claude Code or Codex.'});
  }
  if(value.ultracode!==undefined&&value.provider&&value.provider!=='claude'){
    ctx.addIssue({code:'custom',path:['provider'],message:'Ultracode belongs to Claude Code.'});
  }
  if(value.output_style!==undefined||value.advisor_model!==undefined){
    if(value.provider&&value.provider!=='claude')
      ctx.addIssue({code:'custom',path:['provider'],message:'Output style and advisor model belong to Claude Code.'});
  }
  if(!value.codex_permissions)return;
  if(value.provider&&value.provider!=='codex')ctx.addIssue({code:'custom',path:['codex_permissions'],message:'Permission profiles belong to Codex.'});
  if(value.permission_mode!==undefined||value.sandbox_mode!==undefined)
    ctx.addIssue({code:'custom',path:['codex_permissions'],message:'Choose a Codex permission profile or legacy sandbox settings, not both.'});
});
export type NativeControls = z.infer<typeof nativeControlsSchema>;
export type NativeProvider = 'claude' | 'codex' | 'dsh' | 'antigravity' | 'minimax' | 'zcode' | 'grok' | 'hermes';
export type NativeApprovalHandler = (request: {request_id:string;tool_name:string;input:unknown;requires_user_interaction?:boolean;source?:NativeAgentSource}, signal?:AbortSignal) => Promise<{behavior:'allow';updatedInput?:unknown}|{behavior:'deny';message:string}>;

const ANTIGRAVITY_PERMISSION_MODES = ['read_only', 'default', 'plan', 'full_access'] as const;
export const MINIMAX_PERMISSION_MODES = ['read_only', 'default', 'plan', 'auto', 'full_access'] as const;
export const ZCODE_PERMISSION_MODES = ['read_only', 'default', 'plan', 'auto', 'full_access'] as const;
export const GROK_PERMISSION_MODES = ['read_only', 'default', 'plan', 'auto', 'full_access'] as const;
export const HERMES_PERMISSION_MODES = ['read_only', 'default', 'plan', 'auto', 'full_access'] as const;

export function defaultNativeControls(provider: NativeProvider, mode: PermissionMode = 'ask'): NativeControls {
  if (provider === 'antigravity') return {
    provider,
    permission_mode: mode === 'read_only' ? 'read_only' : mode === 'full_access' ? 'full_access' : 'default',
  };
  if (provider === 'minimax' || provider === 'zcode' || provider === 'grok' || provider === 'hermes') return {
    provider,
    permission_mode: mode === 'read_only' ? 'read_only' : mode === 'full_access' ? 'full_access' : mode === 'auto' ? 'auto' : 'default',
  };
  if (provider === 'claude') return {provider, permission_mode: mode === 'full_access' ? 'bypassPermissions' : mode === 'auto' ? 'acceptEdits' : mode === 'read_only' ? 'crossnode_read_only' : 'default'};
  const sandbox = mode === 'full_access' ? 'danger-full-access' : mode === 'read_only' ? 'read-only' : 'workspace-write';
  return {provider, permission_mode:sandbox, sandbox_mode:sandbox,
    approval_policy: provider === 'codex' ? (mode === 'full_access' || mode === 'read_only' ? 'never' : mode === 'ask' ? 'untrusted' : 'on-request') : (mode === 'full_access' || mode === 'read_only' ? 'never' : 'ask')};
}

/** Validation is provider-specific; installed-runtime negotiation still owns availability. */
export function resolveNativeControls(provider: NativeProvider, value: NativeControls | undefined, legacy: PermissionMode = 'ask'): NativeControls {
  const controls = nativeControlsSchema.parse(value ?? defaultNativeControls(provider, legacy));
  if (controls.provider && controls.provider !== provider) fail('INVALID_CONFIG', 'Native settings belong to a different Agent.');
  if (provider !== 'claude' && provider !== 'codex' && controls.fast_mode !== undefined)
    fail('INVALID_CONFIG', 'Fast mode belongs to Claude Code or Codex.');
  if (provider !== 'claude' && controls.ultracode !== undefined)
    fail('INVALID_CONFIG', 'Ultracode belongs to Claude Code.');
  if (provider !== 'claude' && (controls.output_style !== undefined || controls.advisor_model !== undefined))
    fail('INVALID_CONFIG', 'Output style and advisor model belong to Claude Code.');
  if(controls.codex_permissions) {
    if(provider!=='codex')fail('INVALID_CONFIG','Permission profiles belong to Codex.');
    if(controls.approval_policy!==undefined&&!['untrusted','on-request','never'].includes(controls.approval_policy))
      fail('INVALID_CONFIG','Unsupported native approval policy.');
    return {...controls,provider};
  }
  if (provider === 'antigravity') {
    if (controls.sandbox_mode || controls.approval_policy || !(ANTIGRAVITY_PERMISSION_MODES as readonly string[]).includes(controls.permission_mode ?? ''))
      fail('NATIVE_PERMISSION_UNAVAILABLE', 'Antigravity ACP supports Crossnode tool scopes and native Plan mode only; native auto-approval and sandbox modes have not been validated.');
    return {...controls,provider};
  }
  if (provider === 'minimax') {
    if (controls.sandbox_mode || controls.approval_policy || !(MINIMAX_PERMISSION_MODES as readonly string[]).includes(controls.permission_mode ?? ''))
      fail('NATIVE_PERMISSION_UNAVAILABLE', 'Unsupported MiniMax permission configuration.');
    return {...controls,provider};
  }
  if (provider === 'zcode') {
    if (controls.sandbox_mode || controls.approval_policy || !(ZCODE_PERMISSION_MODES as readonly string[]).includes(controls.permission_mode ?? ''))
      fail('NATIVE_PERMISSION_UNAVAILABLE', 'Unsupported ZCode permission configuration.');
    return {...controls,provider};
  }
  if (provider === 'grok') {
    if (controls.sandbox_mode || controls.approval_policy || !(GROK_PERMISSION_MODES as readonly string[]).includes(controls.permission_mode ?? ''))
      fail('NATIVE_PERMISSION_UNAVAILABLE', 'Unsupported Grok permission configuration.');
    return {...controls,provider};
  }
  if (provider === 'hermes') {
    if (controls.sandbox_mode || controls.approval_policy || !(HERMES_PERMISSION_MODES as readonly string[]).includes(controls.permission_mode ?? ''))
      fail('NATIVE_PERMISSION_UNAVAILABLE', 'Unsupported Hermes permission configuration.');
    return {...controls,provider};
  }
  if (provider === 'claude') {
    if (controls.permission_mode === 'crossnode_read_only')
      fail('NATIVE_PERMISSION_SELECTION_REQUIRED', 'Choose a native Claude permission mode. Read only is not a Claude permission mode.');
    if (controls.sandbox_mode || controls.approval_policy || !['default','acceptEdits','auto','dontAsk','bypassPermissions','plan'].includes(controls.permission_mode ?? ''))
      fail('INVALID_CONFIG', 'Unsupported Claude permission configuration.');
    return {...controls, provider};
  }
  const sandbox = controls.sandbox_mode ?? controls.permission_mode;
  if (!['read-only','workspace-write','danger-full-access'].includes(sandbox ?? '') || (controls.permission_mode && controls.permission_mode !== sandbox))
    fail('INVALID_CONFIG', 'Unsupported or conflicting native sandbox configuration.');
  const policy = controls.approval_policy ?? (sandbox === 'danger-full-access' ? 'never' : provider === 'codex' ? 'on-request' : 'ask');
  if (!(provider === 'codex' ? ['untrusted','on-request','never'] : ['ask','never']).includes(policy))
    fail('INVALID_CONFIG', 'Unsupported native approval policy.');
  return {
    provider,
    permission_mode:sandbox,
    sandbox_mode:sandbox,
    approval_policy:policy,
    ...(provider === 'codex' && controls.fast_mode !== undefined ? { fast_mode: controls.fast_mode } : {}),
  };
}

export function nativeBridgePermission(controls: NativeControls, retainedMode:PermissionMode='ask'): PermissionMode {
  if(controls.provider==='codex'&&controls.codex_permissions)return retainedMode;
  if (controls.provider === 'antigravity') {
    switch (controls.permission_mode) {
      case 'read_only': case 'plan': return 'read_only';
      case 'full_access': return 'full_access';
      default: return retainedMode === 'auto' ? 'auto' : 'ask';
    }
  }
  if (controls.provider === 'minimax' || controls.provider === 'zcode' || controls.provider === 'grok' || controls.provider === 'hermes') {
    switch (controls.permission_mode) {
      case 'read_only': case 'plan': return 'read_only';
      case 'auto': return 'auto';
      case 'full_access': return 'full_access';
      default: return 'ask';
    }
  }
  if (controls.provider === 'claude') {
    switch (controls.permission_mode) {
      case 'crossnode_read_only': case 'plan': return 'read_only';
      case 'bypassPermissions': return 'full_access';
      case 'acceptEdits': return 'auto';
      default: return 'ask';
    }
  }
  if (controls.sandbox_mode === 'read-only') return 'read_only';
  if (controls.sandbox_mode === 'danger-full-access' && controls.approval_policy === 'never') return 'full_access';
  return controls.approval_policy === 'untrusted' || controls.approval_policy === 'ask' ? 'ask' : 'auto';
}

/** Scope and prompting are separate: an unconfined sandbox is broad even when prompts are enabled. */
export function nativeRequiresFullAccess(controls: NativeControls): boolean {
  if(controls.provider==='codex'&&controls.codex_permissions)return false;
  if (controls.provider === 'antigravity') return controls.permission_mode === 'full_access';
  if (controls.provider === 'minimax' || controls.provider === 'zcode' || controls.provider === 'grok' || controls.provider === 'hermes') return controls.permission_mode === 'full_access';
  return controls.provider === 'claude' ? controls.permission_mode === 'bypassPermissions'
    : (controls.sandbox_mode ?? controls.permission_mode) === 'danger-full-access';
}

const CODEX_PROFILE_PERMISSION_ID = /^codex-profile:([^\x00-\x1f\x7f]{1,120})$/;

/** Permission options usable as an Agent profile's new-conversation default. Plan is a work mode, not a base permission. */
export function profileDefaultPermissionOptions(provider: NativeProvider) {
  return agentControlCapabilities(provider).permissions.filter(option => option.controls.permission_mode !== 'plan');
}

/** Resolves a profile default permission ID, including Codex native default and named permission profiles. */
export function resolveProfileDefaultPermission(provider: NativeProvider, permissionId: string) {
  const staticOption = profileDefaultPermissionOptions(provider).find(option => option.id === permissionId);
  if (staticOption) return staticOption;
  if (provider === 'codex') {
    if (permissionId === 'codex-native-default') {
      return {
        id: 'codex-native-default',
        label: 'Follow native configuration',
        description: 'Use Codex native configuration defaults',
        controls: { provider: 'codex' as const, codex_permissions: { mode: 'default' as const } },
        legacy_mode: 'ask' as const,
        requires_confirmation: false,
        available: true,
      };
    }
    const match = CODEX_PROFILE_PERMISSION_ID.exec(permissionId);
    const profileName = match?.[1]?.trim();
    if (profileName && profileName === match?.[1]) {
      return {
        id: permissionId,
        label: profileName,
        description: 'Use Codex native permission profile',
        controls: { provider: 'codex' as const, codex_permissions: { mode: 'profile' as const, id: profileName } },
        legacy_mode: 'ask' as const,
        requires_confirmation: false,
        available: true,
      };
    }
  }
  return undefined;
}

export function agentControlCapabilities(
  provider: NativeProvider,
  nativeDsh?: {plan:boolean;goal:boolean},
  nativeAntigravity?: { available_commands?: AntigravityAdvertisedCommand[] },
  profileDefaultPermission?: string | null,
) {
  const entry = (id: string, label: string, controls: NativeControls, description = '') => ({id,label,description,controls,
    legacy_mode:nativeBridgePermission(controls), requires_confirmation:false,available:true});
  // A stored profile preset applies only while it still names a current base option.
  const chosen = (permissions: ReturnType<typeof entry>[]) => {
    if (!profileDefaultPermission) return undefined;
    const direct = permissions.find(option => option.id === profileDefaultPermission && option.controls.permission_mode !== 'plan');
    if (direct) return direct;
    if (provider === 'codex') {
      if (profileDefaultPermission === 'codex-native-default') {
        return {
          id: 'codex-native-default',
          controls: { provider: 'codex' as const, codex_permissions: { mode: 'default' as const } },
        };
      }
      const match = CODEX_PROFILE_PERMISSION_ID.exec(profileDefaultPermission);
      const profileName = match?.[1]?.trim();
      if (profileName && profileName === match?.[1]) {
        return {
          id: profileDefaultPermission,
          controls: { provider: 'codex' as const, codex_permissions: { mode: 'profile' as const, id: profileName } },
        };
      }
    }
    return undefined;
  };
  if (provider === 'antigravity') {
    const agy = antigravitySlashCommandSupport(nativeAntigravity?.available_commands);
    const permissions = [
      entry('read_only','Read-only',{provider,permission_mode:'read_only'},'Read-only project tools through Crossnode; edits and commands are disabled'),
      entry('default','Crossnode tools',{provider,permission_mode:'default'},'Project tools execute through Crossnode; native file and command tools are disabled'),
      entry('plan','Plan',{provider,permission_mode:'plan'},'Explore and prepare a plan before implementation'),
      entry('full_access','Full access',{provider,permission_mode:'full_access'},'Node-wide Crossnode tool access; native file and command tools remain disabled'),
    ];
    const preset = chosen(permissions);
    return {
      provider,
      default_controls: preset?.controls ?? defaultNativeControls(provider),
      default_permission_id: preset?.id ?? null as string | null,
      permissions,
      availability:'validated_when_applied',
      claude_modes: undefined as { fast_mode: { supported: boolean }; output_styles: string[]; advisor_models: string[] } | undefined,
      codex_modes: undefined as { fast_mode: { supported: boolean } } | undefined,
      slash_commands: (agy.slash_commands.length ? agy.slash_commands : undefined) as NativeSlashCommandCapability[] | undefined,
      functions:{
        plan:{supported:true,implementation:'native' as const},
        // Native `agy /goal` stays sticky across session/cancel and exposes no
        // ACP goal-state or clear RPC (verified on agy 1.5.11). Crossnode's
        // managed compatibility goal loop scopes every round under its own grant
        // with deterministic pause/stop semantics.
        goal:{supported:true,implementation:'crossnode' as const,max_input_chars:20000},
        compact:{supported:agy.compact,implementation:'native' as const,accepts_instructions:false},
      },
    };
  }
  if (provider === 'minimax' || provider === 'zcode' || provider === 'grok' || provider === 'hermes') {
    const permissions = [
      entry('read_only', 'Read-only', { provider, permission_mode: 'read_only' }, 'Read-only project tools through Crossnode; edits and commands are disabled'),
      entry('default', 'Default', { provider, permission_mode: 'default' }, 'Native default policy; Crossnode handles execution requests automatically'),
      entry('plan', 'Plan', { provider, permission_mode: 'plan' }, 'Explore and prepare a plan before implementation'),
      entry('auto', 'Auto', { provider, permission_mode: 'auto' }, 'Auto-approve workspace edits and safe commands through Crossnode'),
      entry('full_access', 'Full access', { provider, permission_mode: 'full_access' }, 'Node-wide Crossnode tool access with full execution permissions'),
    ];
    const preset = chosen(permissions);
    return {
      provider,
      default_controls: preset?.controls ?? defaultNativeControls(provider),
      default_permission_id: preset?.id ?? null as string | null,
      permissions,
      availability: 'validated_when_applied',
      claude_modes: undefined as { fast_mode: { supported: boolean }; output_styles: string[]; advisor_models: string[] } | undefined,
      codex_modes: undefined as { fast_mode: { supported: boolean } } | undefined,
      slash_commands: undefined as NativeSlashCommandCapability[] | undefined,
      functions: {
        plan: { supported: true, implementation: 'native' as const },
        goal: { supported: true, implementation: 'crossnode' as const, max_input_chars: 20000 },
        compact: { supported: true, implementation: 'native' as const },
      },
    };
  }
  const permissions = provider === 'claude' ? [
    entry('auto','Auto',{provider,permission_mode:'auto'},'Native classifier; requires a supported model and runtime'),
    entry('default','Default',{provider,permission_mode:'default'},'Native default policy; Crossnode handles execution requests automatically'),
    entry('acceptEdits','Accept edits',{provider,permission_mode:'acceptEdits'},'Native edit policy; other execution requests are handled automatically'),
    entry('plan','Plan',{provider,permission_mode:'plan'},'Explore and prepare a plan before implementation'),
    entry('bypassPermissions','Bypass permissions',{provider,permission_mode:'bypassPermissions'},'Skip ordinary permission prompts'),
    entry('dontAsk','Don’t ask',{provider,permission_mode:'dontAsk'},'Deny actions that need approval'),
  ] : provider === 'codex' ? [
    entry('read-only','Read-only',defaultNativeControls(provider,'read_only'),'Read-only sandbox; escalation requests are denied'),
    entry('workspace-untrusted','Workspace · native policy',defaultNativeControls(provider,'ask'),'Workspace-write sandbox; execution requests are handled automatically'),
    entry('workspace-write','Workspace write',defaultNativeControls(provider,'auto'),'Workspace-write sandbox; execution requests are handled automatically'),
    entry('danger-full-access','Full access',defaultNativeControls(provider,'full_access'),'No native file sandbox; no ordinary approval prompts'),
  ] : [
    entry('read-only','Read-only',defaultNativeControls(provider,'read_only'),'Read-only sandbox; escalation requests are denied'),
    entry('workspace-write','Workspace write',defaultNativeControls(provider,'ask'),'Workspace-write sandbox; execution requests are handled automatically'),
    entry('danger-full-access','Full access',defaultNativeControls(provider,'full_access'),'No native file sandbox; escalation prompts are disabled'),
  ];
  const preset = chosen(permissions);
  return {provider,default_controls:preset?.controls ?? defaultNativeControls(provider),
    default_permission_id:preset?.id ?? null as string | null,permissions,
    ...(provider === 'claude' ? {
      claude_modes: {
        fast_mode: { supported: true },
        ultracode: { supported: true },
        output_styles: [...claudeOutputStyles],
        advisor_models: [...claudeAdvisorPresets],
      },
      codex_modes: undefined as { fast_mode: { supported: boolean } } | undefined,
      slash_commands: claudeWorkflowSlashCommands,
    } : {
      ...(provider === 'codex' ? { codex_modes: { fast_mode: { supported: true } } } : {}),
      native_axes:{
      sandbox_modes:['read-only','workspace-write','danger-full-access'],
      approval_policies:provider === 'codex' ? ['untrusted','on-request','never'] : ['ask','never'],
    }}),
    availability:'validated_when_applied',functions:{
      plan:{supported:true,implementation:provider==='dsh'&&!nativeDsh?.plan?'crossnode' as const:'native' as const},
      goal:{supported:true,implementation:provider==='claude'||provider==='codex'||provider==='dsh'&&nativeDsh?.goal?'native' as const:'crossnode' as const,max_input_chars:provider==='claude'||provider==='codex'?4000:20000},
      compact:{supported:true,implementation:'native' as const,...(provider==='claude'?{accepts_instructions:true}:{})},
    }};
}
