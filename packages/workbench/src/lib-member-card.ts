import claudeCardArt from './assets/claude/collectible-card.webp';
import antigravityCardArt from './assets/antigravity/collectible-card.webp';
import codexCardArt from './assets/codex/collectible-card.webp';
import deepseekCardArt from './assets/deepseek/collectible-card.webp';
import minimaxCardArt from './assets/minimax/collectible-card.webp';
import grokCardArt from './assets/grok/collectible-card.webp';
import hermesCardArt from './assets/hermes/collectible-card.svg';
import { t } from './lib-i18n.ts';
import type { Profile, Project } from './lib-types.ts';

/**
 * Member collectible cards: a one-time reveal shown right after a new member profile is
 * registered. Each member type brings its own card; members without one skip the reveal.
 */
export type MemberCardTheme = 'claude' | 'antigravity' | 'codex' | 'deepseek' | 'minimax' | 'grok' | 'hermes';

export type MemberCardArt = {
  /** Which printed design the reveal uses (member-card-*.tsx and its styles). */
  theme: MemberCardTheme;
  /** 5:7 illustration for the card face. */
  src: string;
  /** Printed card copy stays in English, like a physical collectible. */
  title: string;
  /** The member's own house, printed in the card's top corner. */
  house: string;
  maker: string;
  /** Localized one-paragraph introduction shown under the card. */
  blurb: () => string;
};

const CARD_ART: Partial<Record<Profile['provider'], MemberCardArt>> = {
  claude: {
    theme: 'claude',
    src: claudeCardArt,
    title: 'Claude',
    house: 'Anthropic',
    maker: 'by Anthropic',
    blurb: () =>
      t(
        'Claude 由 Anthropic 打造，擅长编程、严谨的推理和长文写作。从今天起，它是你在 Crossnode 里的一位成员。',
        'Built by Anthropic, Claude is at home in code, careful reasoning and long-form writing. From today, it is a member of your Crossnode crew.',
      ),
  },
  antigravity: {
    theme: 'antigravity',
    src: antigravityCardArt,
    title: 'Antigravity',
    house: 'Antigravity',
    maker: 'by Google',
    blurb: () =>
      t(
        'Antigravity 来自 Google，是以智能体为核心的开发平台，擅长规划并完成跨文件的工程任务。从今天起，它是你在 Crossnode 里的一位成员。',
        'From Google, Antigravity is an agent-first development platform that plans and carries out multi-file engineering work. From today, it is a member of your Crossnode crew.',
      ),
  },
  codex: {
    theme: 'codex',
    src: codexCardArt,
    title: 'Codex',
    house: 'OpenAI',
    maker: 'by OpenAI',
    blurb: () =>
      t(
        'Codex 来自 OpenAI，是能读懂代码库、动手修改并运行验证的编程智能体。从今天起，它是你在 Crossnode 里的一位成员。',
        'From OpenAI, Codex is a coding agent that reads your codebase, makes the change and runs it to check. From today, it is a member of your Crossnode crew.',
      ),
  },
  dsh: {
    theme: 'deepseek',
    src: deepseekCardArt,
    title: 'DeepSeek Harness',
    house: 'DeepSeek',
    maker: 'DSH',
    blurb: () =>
      t(
        'DeepSeek Harness 来自 DeepSeek，是开源的智能体框架，一切皆插件，可以按需深入思考再动手。从今天起，它是你在 Crossnode 里的一位成员。',
        'From DeepSeek, DeepSeek Harness is an open-source agent harness where everything is a plugin, thinking as deep as the task needs before it acts. From today, it is a member of your Crossnode crew.',
      ),
  },
  minimax: {
    theme: 'minimax',
    src: minimaxCardArt,
    title: 'MiniMax Code',
    house: 'MiniMax',
    maker: 'by MiniMax',
    blurb: () =>
      t(
        'MiniMax Code 来自 MiniMax，是能读懂代码库、动手修改并运行验证的编程智能体。从今天起，它是你在 Crossnode 里的一位成员。',
        'From MiniMax, MiniMax Code is a coding agent that reads your codebase, makes the change and runs it to check. From today, it is a member of your Crossnode crew.',
      ),
  },
  // Keyed loosely: the provider union gains 'grok' with the shared contracts.
  ...({
    grok: {
      theme: 'grok',
      src: grokCardArt,
      title: 'Grok',
      house: 'xAI',
      maker: 'by xAI',
      blurb: () =>
        t(
          'Grok 来自 xAI，Grok Build 让它在终端里读懂代码库、动手修改并运行验证，还能实时联网查证。从今天起，它是你在 Crossnode 里的一位成员。',
          'From xAI, Grok works in your terminal through Grok Build: it reads the codebase, makes the change, runs it to check and looks things up live. From today, it is a member of your Crossnode crew.',
        ),
    },
    hermes: {
      theme: 'hermes',
      src: hermesCardArt,
      title: 'Hermes Agent',
      house: 'Nous Research',
      maker: 'by Nous Research',
      blurb: () =>
        t(
          'Hermes Agent 来自 Nous Research，通过 ACP 协议接入终端与多模型路由，擅长自主编码、记忆积累与跨工具协作。从今天起，它是你在 Crossnode 里的一位成员。',
          'From Nous Research, Hermes Agent connects over ACP with multi-provider model routing, autonomous coding, persistent memory and tool orchestration. From today, it is a member of your Crossnode crew.',
        ),
    },
  } as Partial<Record<string, MemberCardArt>>),
};

export function memberCardArt(provider: Profile['provider']): MemberCardArt | null {
  return CARD_ART[provider] ?? null;
}

const decoded = new Map<string, Promise<void>>();

/**
 * Download and decode card art ahead of the reveal (all cards when `art` is omitted), so the
 * card opens fully drawn instead of popping in after the profile page has already shown.
 */
export function preloadMemberCardArt(art?: MemberCardArt): Promise<void> {
  const list = art ? [art] : Object.values(CARD_ART);
  return Promise.all(
    list.map((item) => {
      let ready = decoded.get(item.src);
      if (!ready) {
        const img = new Image();
        img.decoding = 'async';
        img.src = item.src;
        ready = img.decode().catch(() => undefined);
        decoded.set(item.src, ready);
      }
      return ready;
    }),
  ).then(() => undefined);
}

const SEEN_KEY = 'crossnode.memberCard.seen.v1';

function readSeen(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]');
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function memberCardSeen(profileId: string): boolean {
  return readSeen().includes(profileId);
}

export function markMemberCardSeen(profileId: string) {
  const seen = readSeen();
  if (seen.includes(profileId)) return;
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify([...seen, profileId].slice(-200)));
  } catch {
    /* The reveal may show again; nothing else depends on it. */
  }
}

/** 1-based position of a profile among all registered profiles, by registration time. */
export function memberNumber(profile: Pick<Profile, 'id' | 'created_at'>, all: readonly Pick<Profile, 'id' | 'created_at'>[]): number {
  const others = all.filter((item) => item.id !== profile.id && item.created_at <= profile.created_at).length;
  return others + 1;
}

/**
 * Which project a conversation started from the card belongs to. Conversations always live
 * inside a project (its primary checkout is the working directory): the project in view wins,
 * then the last project the user worked in, then any open folder project, then any folder
 * project (opened before creating), and only then "No folder". `null` means there is no
 * project at all; the card then creates "No folder" itself.
 */
export function memberCardProject(
  current: Project | null,
  projects: readonly Project[],
  lastProjectId: string | null,
): Project | null {
  if (current) return current;
  const folders = projects.filter((project) => !project.no_folder);
  return (
    projects.find((project) => project.id === lastProjectId) ??
    folders.find((project) => project.open) ??
    folders[0] ??
    projects[0] ??
    null
  );
}
