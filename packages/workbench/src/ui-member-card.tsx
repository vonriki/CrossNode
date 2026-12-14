import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { mutate, newId, read } from './lib-api.ts';
import { t, useLocale } from './lib-i18n.ts';
import type { Profile } from './lib-types.ts';
import { memberCardProject, type MemberCardArt, type MemberCardTheme } from './lib-member-card.ts';
import { isScratchProject } from './lib-scratch.ts';
import type { MemberCardSlotContext, MemberCardSlots } from './member-card-theme.ts';
import { useAntigravityCard } from './member-card-antigravity.tsx';
import { useClaudeCard } from './member-card-claude.tsx';
import { useCodexCard } from './member-card-codex.tsx';
import { useDeepSeekCard } from './member-card-deepseek.tsx';
import { useMinimaxCard } from './member-card-minimax.tsx';
import { useGrokCard } from './member-card-grok.tsx';
import { useHermesCard } from './member-card-hermes.tsx';
import { conversationChoiceFor } from './ui-conversation.tsx';
import { Mark } from './ui-icons.tsx';
import { ErrorNote, useAction } from './ui-kit.tsx';
import { useApp } from './view-shell.tsx';
import './styles-member-card.css';

/** Each member's printed design; the theme never changes while a reveal is mounted. */
const THEMES: Record<MemberCardTheme, (context: MemberCardSlotContext) => MemberCardSlots> = {
  claude: useClaudeCard,
  antigravity: useAntigravityCard,
  codex: useCodexCard,
  deepseek: useDeepSeekCard,
  minimax: useMinimaxCard,
  grok: useGrokCard,
  hermes: useHermesCard,
};

/* ---------- Spring physics: fixed 240 Hz steps, idle once everything settles ---------- */

class Spring {
  x: number; t: number; v = 0; k: number; c: number;
  constructor(x: number, k: number, c: number) { this.x = x; this.t = x; this.k = k; this.c = c; }
  step(h: number) { this.v += (-this.k * (this.x - this.t) - this.c * this.v) * h; this.x += this.v * h; }
  rest(e: number) { return Math.abs(this.x - this.t) < e && Math.abs(this.v) < e * 12; }
}

type Side = 'front' | 'back';
type CardPhysics = {
  /** `strength` (0–1) scales the tilt; 0 keeps the card flat while the highlight still follows. */
  hold(nx: number, ny: number, strength?: number): void;
  release(): void;
  turnOver(): void;
  reveal(): void;
  tracking(): boolean;
  target(): { nx: number; ny: number } | null;
  destroy(): void;
};

const MAX_TILT = 16;
const REST: [number, number] = [30, 16];
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

function createCardPhysics(card: HTMLElement, calm: boolean, startBack: boolean, onSide: (side: Side) => void): CardPhysics {
  const rx = new Spring(0, 210, 20), ry = new Spring(0, 210, 20);
  const mx = new Spring(REST[0], 190, 22), my = new Spring(REST[1], 190, 22);
  const engage = new Spring(0, 120, 21), lift = new Spring(startBack ? 0.9 : 1, 260, 18);
  const flip = new Spring(startBack ? 180 : 0, 150, 17);
  const all = [rx, ry, mx, my, engage, lift, flip];
  const H = 1 / 240;
  let tracking = false, raf = 0, last: number | null = null, debt = 0, side: Side | '' = '';
  const write = () => {
    const turn = Math.sin(clamp(flip.x / 180, 0, 1) * Math.PI); // lift the card while it turns
    const vars: Record<string, string> = {
      '--rx': `${rx.x.toFixed(3)}deg`, '--ry': `${ry.x.toFixed(3)}deg`, '--flip': `${flip.x.toFixed(3)}deg`,
      '--lift': (lift.x * (1 + 0.05 * turn)).toFixed(4),
      '--mx': `${mx.x.toFixed(2)}%`, '--my': `${my.x.toFixed(2)}%`,
      '--px': (ry.x / MAX_TILT).toFixed(4), '--py': (-rx.x / MAX_TILT).toFixed(4),
      '--engage': clamp(engage.x, 0, 1).toFixed(3),
      '--sx': `${(-ry.x * 1.3).toFixed(2)}px`, '--sy': `${(20 + rx.x + turn * 14).toFixed(2)}px`, '--ss': (1 - turn * 0.12).toFixed(3),
    };
    for (const key in vars) card.style.setProperty(key, vars[key]);
    const next: Side = Math.cos((flip.x * Math.PI) / 180) >= 0 ? 'front' : 'back';
    if (next !== side) { side = next; onSide(next); }
  };
  const frame = (now: number) => {
    if (last !== null) debt += clamp((now - last) / 1000, 0, 0.05);
    last = now;
    for (; debt >= H; debt -= H) for (const s of all) s.step(H);
    const moving = !rx.rest(0.01) || !ry.rest(0.01) || !mx.rest(0.05) || !my.rest(0.05) ||
      !engage.rest(0.002) || !lift.rest(0.0005) || !flip.rest(0.02);
    write();
    if (moving) raf = requestAnimationFrame(frame);
    else { raf = 0; last = null; debt = 0; }
  };
  const wake = () => { if (!raf) raf = requestAnimationFrame(frame); };
  write();
  return {
    hold(nx, ny, strength = 1) {
      nx = clamp(nx, 0, 1); ny = clamp(ny, 0, 1);
      strength = clamp(strength, 0, 1);
      const amp = (calm ? MAX_TILT * 0.4 : MAX_TILT) * strength;
      tracking = true;
      ry.t = (nx - 0.5) * 2 * amp;
      rx.t = (0.5 - ny) * 2 * amp;
      mx.t = nx * 100; my.t = ny * 100;
      engage.t = 0.35 + 0.65 * strength; lift.t = 1 + 0.035 * strength;
      // Settle without overshoot as the tilt fades out, so nothing wobbles under the pointer.
      for (const s of [rx, ry]) { s.k = 210; s.c = 20 + 9 * (1 - strength); }
      wake();
    },
    release() {
      if (!tracking) return;
      tracking = false;
      for (const s of [rx, ry]) { s.k = 125; s.c = calm ? 22 : 6.8; } // loose: wobble back to flat
      rx.t = ry.t = engage.t = 0; lift.t = 1;
      [mx.t, my.t] = REST;
      wake();
    },
    turnOver() {
      flip.t = flip.t ? 0 : 180;
      flip.k = 150; flip.c = calm ? 26 : 17;
      wake();
    },
    reveal() {
      // The first turn is slower and barely overshoots: a presentation, not a flick.
      flip.t = 0; lift.t = 1;
      flip.k = calm ? 150 : 62; flip.c = calm ? 26 : 12.5;
      wake();
    },
    tracking: () => tracking,
    target: () => (tracking ? { nx: mx.t / 100, ny: my.t / 100 } : null),
    destroy() { if (raf) cancelAnimationFrame(raf); raf = 0; },
  };
}

/* ---------- The reveal ---------- */

const LAST_PROJECT_KEY = 'crossnode.project';
/** When the card turns face-up: once it has mostly risen into place (styles-member-card.css). */
const REVEAL_FLIP_MS = 720;
/** Matches the closing fade in styles-member-card.css. */
const CLOSE_MS = 360;
/** Pointer distance (px) from the start button: flat inside `CALM_NEAR`, full tilt beyond `CALM_FAR`. */
const CALM_NEAR = 14;
const CALM_FAR = 96;

type Box = { left: number; top: number; right: number; bottom: number };

/** Layout box of `el` inside `root`, ignoring transforms, so it stays put while the card tilts. */
function layoutBox(el: HTMLElement, root: HTMLElement): Box | null {
  let left = 0, top = 0;
  let node: HTMLElement | null = el;
  while (node && node !== root) {
    left += node.offsetLeft; top += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  if (node !== root) return null;
  return { left, top, right: left + el.offsetWidth, bottom: top + el.offsetHeight };
}

/**
 * One-time collectible card shown after a member profile is registered. The card tilts with
 * the pointer and turns over on click; it arrives face-down and turns to its face, which also
 * shows that it has a back. Its printed design comes from the member's theme.
 * Its button starts a conversation with the new member inside a real project folder.
 */
export function MemberCardReveal({
  profile,
  art,
  number,
  onClose,
}: {
  profile: Profile;
  art: MemberCardArt;
  number: number;
  onClose: () => void;
}) {
  useLocale();
  const { project, projects, go, ensureProjectOpen, openScratch } = useApp();
  const action = useAction();
  const [conversationId] = useState(() => newId('chat'));
  const [lastProjectId] = useState(() => {
    try { return localStorage.getItem(LAST_PROJECT_KEY); } catch { return null; }
  });
  const target = memberCardProject(project, projects, lastProjectId);
  const number3 = String(number).padStart(3, '0');
  const [useCard] = useState(() => THEMES[art.theme]);
  const slots = useCard({ art, number3 });
  const calm = useMemo(() => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches, []);
  const overlayRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const physics = useRef<CardPhysics | null>(null);
  const down = useRef<{ x: number; y: number; t: number } | null>(null);
  const startRef = useRef<HTMLButtonElement>(null);
  const startBox = useRef<Box | null>(null);
  const [side, setSide] = useState<Side>(calm ? 'front' : 'back');
  const [state, setState] = useState<'entering' | 'open' | 'closing'>('entering');
  const host = useMemo(() => document.querySelector<HTMLElement>('.app') ?? document.body, []);

  useEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    const previous = document.activeElement as HTMLElement | null;
    const engine = createCardPhysics(card, calm, !calm, setSide);
    physics.current = engine;
    const remeasure = () => { startBox.current = null; };
    window.addEventListener('resize', remeasure);
    // Focus the dialog itself (no focus ring on the card); Tab reaches the card and its button.
    overlayRef.current?.focus({ preventScroll: true });
    const timers: number[] = [];
    const later = (ms: number, run: () => void) => timers.push(window.setTimeout(run, ms));
    // Two frames: the closed state is painted first, so every entrance transition runs.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setState((s) => (s === 'entering' ? 'open' : s)));
    });
    // Arrive face-down, then turn over: the back is seen once before the face.
    later(calm ? 0 : REVEAL_FLIP_MS, () => engine.reveal());
    return () => {
      window.removeEventListener('resize', remeasure);
      cancelAnimationFrame(frame);
      timers.forEach((id) => window.clearTimeout(id));
      engine.destroy();
      physics.current = null;
      if (previous && document.contains(previous)) previous.focus({ preventScroll: true });
    };
  }, [calm]);

  const close = () => {
    if (state === 'closing') return;
    setState('closing');
    window.setTimeout(onClose, calm ? 0 : CLOSE_MS);
  };
  const turnOver = () => physics.current?.turnOver();
  const local = (event: { clientX: number; clientY: number }) => {
    const rect = cardRef.current?.getBoundingClientRect();
    if (!rect) return [0.5, 0.5] as const;
    return [(event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height] as const;
  };
  /**
   * Tilt fades out as the pointer nears the start button, so the button holds still to be
   * clicked. Measured in the card's untilted layout: the card moving cannot feed back into it.
   */
  const tiltStrength = (event: { clientX: number; clientY: number }) => {
    const card = cardRef.current, button = startRef.current;
    if (!card || !button || side !== 'front') return 1;
    startBox.current ??= layoutBox(button, card);
    const box = startBox.current;
    if (!box) return 1;
    const rect = card.getBoundingClientRect();
    const x = event.clientX - rect.left, y = event.clientY - rect.top;
    const dist = Math.hypot(Math.max(box.left - x, 0, x - box.right), Math.max(box.top - y, 0, y - box.bottom));
    const k = clamp((dist - CALM_NEAR) / (CALM_FAR - CALM_NEAR), 0, 1);
    return k * k * (3 - 2 * k);
  };
  const onStageMove = (event: ReactPointerEvent<HTMLElement>) => {
    const [nx, ny] = local(event);
    const near = nx > -0.08 && nx < 1.08 && ny > -0.06 && ny < 1.06;
    if (near || cardRef.current?.hasPointerCapture(event.pointerId)) physics.current?.hold(nx, ny, tiltStrength(event));
    else physics.current?.release();
  };
  const onCardDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    down.current = { x: event.clientX, y: event.clientY, t: performance.now() };
    const [nx, ny] = local(event);
    physics.current?.hold(nx, ny, tiltStrength(event));
  };
  const onCardUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = down.current;
    down.current = null;
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 7 && performance.now() - start.t < 400) turnOver();
    if (event.pointerType !== 'mouse') physics.current?.release();
  };
  const onCardKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); turnOver(); return; }
    const step = ({ ArrowLeft: [-0.17, 0], ArrowRight: [0.17, 0], ArrowUp: [0, -0.17], ArrowDown: [0, 0.17] } as Record<string, [number, number]>)[event.key];
    if (!step) return;
    event.preventDefault();
    const at = physics.current?.target() ?? { nx: 0.5, ny: 0.5 };
    physics.current?.hold(at.nx + step[0], at.ny + step[1]);
  };
  const onOverlayKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); close(); }
  };

  const start = () => {
    if (action.busy) return;
    if (!target && !openScratch) {
      close();
      go({ project: null, view: 'projects', item: 'new' });
      return;
    }
    void action
      .run('start', async () => {
        // A conversation always belongs to a project folder: open the chosen one if it is
        // closed, or, with no project at all, use the shared scratch workspace.
        let projectId: string;
        if (target) {
          if (!target.open && ensureProjectOpen && !(await ensureProjectOpen(target))) return null;
          projectId = target.id;
        } else projectId = await openScratch!();
        const latest = await read('agent_profiles.get', { id: profile.id });
        const choice = await conversationChoiceFor(latest, { id: conversationId });
        const conversation = await mutate(
          'conversations.create',
          { project_id: projectId, ...choice },
          t('创建会话', 'Create conversation'),
          { project_id: projectId },
        );
        return { projectId, conversation };
      })
      .then((created) => {
        if (!created) return;
        onClose();
        go({ project: created.projectId, view: 'sessions', item: created.conversation.id });
      });
  };

  const busy = action.busy === 'start';
  return createPortal(
    <div
      ref={overlayRef}
      tabIndex={-1}
      className="mcard-overlay"
      data-member={art.theme}
      data-state={state}
      role="dialog"
      aria-modal="true"
      aria-labelledby="mcard-title"
      onKeyDown={onOverlayKey}
    >
      <header className="mcard-top">
        <div className="mcard-brand"><Mark size={20} /><span>Crossnode</span></div>
        <div className="mcard-series">{t('新成员', 'New member')} &middot; No. {number3}</div>
      </header>
      <button type="button" className="mcard-close" aria-label={t('关闭', 'Close')} title={t('关闭', 'Close')} onClick={close}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
      </button>

      <main
        className="mcard-stage"
        onPointerMove={onStageMove}
        onPointerLeave={() => physics.current?.release()}
        onClick={(event) => { if (event.target === event.currentTarget) close(); }}
      >
        <div
          ref={cardRef}
          className="mcard-box"
          data-side={side}
          style={slots.style}
          tabIndex={0}
          role="button"
          aria-pressed={side === 'back'}
          aria-label={t('{0} 收藏卡。移动指针或用方向键倾斜，按 Enter 翻面。', '{0} collectible card. Move the pointer or use the arrow keys to tilt it; press Enter to turn it over.', { 0: art.title })}
          onPointerDown={onCardDown}
          onPointerUp={onCardUp}
          onPointerCancel={() => { down.current = null; physics.current?.release(); }}
          onBlur={() => physics.current?.release()}
          onKeyDown={onCardKey}
        >
          <div className="mcard-shadow" />
          <div className="mcard-tilt">
            <div className="mcard-face mcard-front">
              <div className="mcard-art">
                <img className="mcard-art-img" src={art.src} alt="" draggable={false} />
                <div className="mcard-layer mcard-art-shade" />
                <div className="mcard-layer mcard-foil" />
                <div className="mcard-layer mcard-sparkle" style={slots.sparkle ? { backgroundImage: `url(${slots.sparkle})` } : undefined} />
              </div>
              <div className="mcard-layer mcard-frame-foil" />
              <div className="mcard-layer mcard-sheen" />
              <div className="mcard-layer mcard-glare" />
            </div>
            <div className="mcard-float mcard-hdr">
              <div className="mcard-hdr-brand">{slots.mark}<span>{art.house}</span></div>
              <div className="mcard-hdr-no">{slots.corner}</div>
            </div>
            <div className="mcard-float mcard-panel">
              <div className="mcard-title-row">
                <span className="mcard-title" id="mcard-title">{art.title}</span>
                <span className="mcard-by">{art.maker}</span>
              </div>
              <div className="mcard-tag">{slots.tagline}</div>
              {slots.details}
              <button
                ref={startRef}
                type="button"
                className="mcard-start"
                onClick={start}
                onPointerDown={(event) => event.stopPropagation()}
                onPointerUp={(event) => event.stopPropagation()}
                disabled={busy}
                aria-busy={busy}
              >
                {slots.startLead}
                <span className="mcard-start-text">
                  {busy
                    ? t('正在创建会话…', 'Starting a conversation…')
                    : target || openScratch
                      ? t('与 {0} 开始对话', 'Start a chat with {0}', { 0: profile.name })
                      : t('先打开一个项目', 'Open a project first')}
                </span>
                <span className="mcard-send" aria-hidden="true">{slots.sendIcon}</span>
              </button>
            </div>
            {slots.emblem}

            <div className="mcard-face mcard-back" aria-hidden="true">
              {slots.back}
              <div className="mcard-layer mcard-back-sheen" />
              <div className="mcard-layer mcard-back-glare" />
            </div>
            {slots.backEmblem}
          </div>
        </div>
      </main>

      <footer className="mcard-caption">
        {slots.caption}
        <p className="mcard-blurb">{art.blurb()}</p>
        <p className="mcard-where">
          {target
            ? isScratchProject(target)
              ? t('会话将建在「No folder」里，不关联项目文件夹', 'The conversation goes to No folder, without a project folder')
              : t('会话将建在「{0}」项目的目录中', 'The conversation will be created in the “{0}” project folder', { 0: target.name })
            : openScratch
              ? t('还没有项目，会话将建在「No folder」里', 'No project yet; the conversation goes to No folder')
              : t('还没有项目，会话需要先有一个项目文件夹', 'Conversations live in a project folder; open one first')}
        </p>
        <ErrorNote error={action.error} />
      </footer>
    </div>,
    host,
  );
}
