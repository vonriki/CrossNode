import { useMemo, useState, type SVGProps } from 'react';
import { t } from './lib-i18n.ts';
import type { MemberCardSlotContext, MemberCardSlots } from './member-card-theme.ts';
import { HERMES_MARK } from './ui-provider-mark.tsx';
import './styles-member-card-hermes.css';

/*
 * Hermes Agent's "messenger codex": warm Hellenic gold (#d99b38 / #c58724), deep bronze (#9b6516),
 * dark obsidian-bronze ink (#18130d), and warm parchment (#faf5ea). Four dispatches capture what
 * Hermes Agent brings to Crossnode: Route (multi-provider models), Forge (autonomous coding),
 * Memory (persistent skills & context), and Tools (ACP & MCP orchestration).
 */

type DispatchKey = 'route' | 'forge' | 'memory' | 'tools';
type Dispatch = { key: DispatchKey; name: string; no: string; role: string; blurb: string };

const DISPATCHES: readonly Dispatch[] = [
  {
    key: 'route',
    name: 'Route',
    no: 'I',
    role: 'multi-model ACP',
    blurb: 'Bridges OpenRouter, Nous, Anthropic, OpenAI, and custom endpoints through one CLI.',
  },
  {
    key: 'forge',
    name: 'Forge',
    no: 'II',
    role: 'autonomous code',
    blurb: 'Reads repositories, edits cleanly across files, and verifies changes in the terminal.',
  },
  {
    key: 'memory',
    name: 'Memory',
    no: 'III',
    role: 'skills & recall',
    blurb: 'Carries persistent skills, workspace context, and learned workflows across sessions.',
  },
  {
    key: 'tools',
    name: 'Tools',
    no: 'IV',
    role: 'MCP orchestration',
    blurb: 'Executes structured Crossnode MCP tools with scoped approvals and live telemetry.',
  },
];

const DEFAULT_DISPATCH: DispatchKey = 'forge';

function Mark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" {...props}>
      <path fill="currentColor" d={HERMES_MARK} />
    </svg>
  );
}

function DispatchGlyph({ kind, ...props }: { kind: DispatchKey } & SVGProps<SVGSVGElement>) {
  const line = { fill: 'none', stroke: 'currentColor', strokeWidth: 7, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;
  return (
    <svg viewBox="-50 -50 100 100" aria-hidden="true" {...props}>
      {kind === 'route' ? (
        <>
          <circle {...line} cx={-26} cy={22} r={10} />
          <circle {...line} cx={26} cy={-22} r={10} />
          <path {...line} d="M-16 14C-4 2 4 -2 16 -14M8 -22H26V-4" />
        </>
      ) : kind === 'forge' ? (
        <path {...line} d="M-18-28L-40 0L-18 28M18-28L40 0L18 28M8-34L-8 34" />
      ) : kind === 'memory' ? (
        <>
          <path {...line} d="M0-34L32-16V16L0 34L-32 16V-16Z" />
          <circle cx={0} cy={0} r={10} fill="currentColor" />
        </>
      ) : (
        <>
          <circle {...line} cx={0} cy={0} r={24} />
          <path {...line} d="M0-36V-24M0 24V36M-36 0H-24M24 0H36" />
        </>
      )}
    </svg>
  );
}

function seeded(seed: number) {
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}

let painted: { sparkle: string; rays: string } | null = null;
function paintAll() {
  if (painted) return painted;
  painted = { sparkle: paintGoldLeaf(), rays: paintRays() };
  return painted;
}

/** Fine gold-leaf dust suspended across the obsidian card face. */
function paintGoldLeaf(): string {
  const rnd = seeded(7719);
  const W = 600;
  const H = 840;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const g = canvas.getContext('2d');
  if (!g) return '';
  for (let i = 0; i < 620; i++) {
    const size = rnd() < 0.05 ? 2.8 : 0.75 + rnd() * 1.15;
    g.globalAlpha = 0.18 + rnd() * 0.56;
    g.fillStyle = `hsl(${(36 + rnd() * 10).toFixed(0)},${(66 + rnd() * 20).toFixed(0)}%,${(62 + rnd() * 26).toFixed(0)}%)`;
    g.fillRect(rnd() * W, rnd() * H, size, size);
  }
  return canvas.toDataURL();
}

/** Warm architectural light beams across the back of the card. */
function paintRays(): string {
  const W = 600;
  const H = 840;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const g = canvas.getContext('2d');
  if (!g) return '';
  g.save();
  g.translate(W * 0.5, H * 0.25);
  for (let i = 0; i < 12; i++) {
    const angle = (i / 12) * Math.PI * 2;
    g.rotate(angle);
    const grad = g.createLinearGradient(0, 0, 0, 620);
    grad.addColorStop(0, 'rgba(245, 211, 136, 0.35)');
    grad.addColorStop(1, 'rgba(217, 155, 56, 0)');
    g.fillStyle = grad;
    g.beginPath();
    g.moveTo(-14, 0);
    g.lineTo(14, 0);
    g.lineTo(54, 620);
    g.lineTo(-54, 620);
    g.closePath();
    g.fill();
    g.rotate(-angle);
  }
  g.restore();
  return canvas.toDataURL();
}

function Astrolabe({ dispatch }: { dispatch: Dispatch }) {
  const index = DISPATCHES.findIndex((d) => d.key === dispatch.key);
  const R = 36;
  const arc = (q: number, r: number) => {
    const a0 = (q * 90 - 90 + 7) * (Math.PI / 180);
    const a1 = (q * 90 - 7) * (Math.PI / 180);
    return `M${Math.cos(a0) * r} ${Math.sin(a0) * r}A${r} ${r} 0 0 1 ${Math.cos(a1) * r} ${Math.sin(a1) * r}`;
  };
  return (
    <svg viewBox="-50 -50 100 100">
      <path d="M-48 0H-14M14 0H48M0-48V-14M0 14V48" stroke="rgba(245,211,136,.35)" strokeWidth={0.35} />
      <circle r={44} fill="none" stroke="rgba(217,155,56,.26)" strokeWidth={0.35} strokeDasharray="0.7 1.6" />
      {DISPATCHES.map((d, q) => {
        const on = q === index;
        const mid = (q * 90 - 45) * (Math.PI / 180);
        return (
          <g key={d.key}>
            <path d={arc(q, R)} fill="none" stroke={on ? '#f5d388' : 'rgba(217,155,56,.34)'} strokeWidth={on ? 2.2 : 0.7} />
            {on ? (
              <polygon
                points={`${Math.cos(mid) * 44},${Math.sin(mid) * 44 - 2.6} ${Math.cos(mid) * 44 + 2.6},${Math.sin(mid) * 44} ${Math.cos(mid) * 44},${Math.sin(mid) * 44 + 2.6} ${Math.cos(mid) * 44 - 2.6},${Math.sin(mid) * 44}`}
                className="mcard-hm-reg-dot"
              />
            ) : null}
            <text
              x={Math.cos(mid) * 27}
              y={Math.sin(mid) * 27}
              textAnchor="middle"
              dominantBaseline="central"
              className={`mcard-hm-reg-no${on ? ' on' : ''}`}
            >
              {d.no}
            </text>
          </g>
        );
      })}
      <circle r={12.5} fill="#18130d" stroke="#d99b38" strokeWidth={0.7} />
      <Mark x={-7.5} y={-7.5} width={15} height={15} color="#f5d388" />
    </svg>
  );
}

export function useHermesCard({ art, number3 }: MemberCardSlotContext): MemberCardSlots {
  const layers = useMemo(paintAll, []);
  const [key, setKey] = useState<DispatchKey>(DEFAULT_DISPATCH);
  const [pops, setPops] = useState(0);
  const dispatch = DISPATCHES.find((d) => d.key === key) ?? DISPATCHES[0]!;
  const choose = (next: DispatchKey) => {
    if (next === key) return;
    setKey(next);
    setPops((n) => n + 1);
  };

  return {
    sparkle: layers.sparkle,
    mark: <Mark className="mcard-hm-mark" />,
    corner: `CODEX ${dispatch.no} · ${dispatch.name}`,
    tagline: (
      <>
        Swift across models &amp; tools. Dispatch: <b>{dispatch.name}</b>, {dispatch.role}.
      </>
    ),
    details: (
      <div className="mcard-hm-meta">
        <i className="mcard-hm-gem" aria-hidden="true" />
        <span className="mcard-hm-role">Codex // {dispatch.no} · ACP agent</span>
        <span className="mcard-hm-no">No. {number3}</span>
      </div>
    ),
    startLead: (
      <span className="mcard-hm-chip" aria-hidden="true">
        <DispatchGlyph kind={dispatch.key} />
        {dispatch.name}
      </span>
    ),
    sendIcon: (
      <svg viewBox="0 0 24 24">
        <path d="M12 19V5M5.5 11.5 12 5l6.5 6.5" />
      </svg>
    ),
    emblem: (
      <div key={pops} className={`mcard-float mcard-hm-seal${pops ? ' pop' : ''}`} aria-hidden="true">
        <span className="mcard-hm-seal-hd">
          <span>CODEX</span>
          <i className="mcard-hm-gem" />
        </span>
        <span className="mcard-hm-seal-no">{dispatch.no}</span>
        <span className="mcard-hm-seal-glyph">
          <DispatchGlyph kind={dispatch.key} />
        </span>
        <span className="mcard-hm-seal-name">{dispatch.name}</span>
      </div>
    ),
    back: (
      <>
        <div
          className="mcard-layer mcard-hm-rays"
          style={layers.rays ? { backgroundImage: `url(${layers.rays})` } : undefined}
        />
        <div className="mcard-layer mcard-back-rule" />
        <div className="mcard-back-top">Codex // {dispatch.no} · {dispatch.name}</div>
        <div className="mcard-back-name">{art.title}</div>
        <div className="mcard-back-line">{dispatch.blurb}</div>
        <div className="mcard-hm-index">
          {DISPATCHES.map((d) => (
            <div key={d.key} className={`mcard-hm-ix${d.key === dispatch.key ? ' on' : ''}`}>
              <em>{d.no}</em>
              <DispatchGlyph kind={d.key} />
              <b>{d.name}</b>
              <span>{d.role}</span>
            </div>
          ))}
        </div>
        <div className="mcard-back-bottom">
          <Mark />
          Nous Research · Hermes ACP
        </div>
      </>
    ),
    backEmblem: (
      <div className="mcard-float mcard-hm-reg" aria-hidden="true">
        <Astrolabe dispatch={dispatch} />
      </div>
    ),
    caption: (
      <div className="mcard-hm-picker" role="group" aria-label={t('Hermes 密卷', 'Hermes dispatches')}>
        {DISPATCHES.map((d) => (
          <button
            key={d.key}
            type="button"
            aria-pressed={d.key === dispatch.key}
            aria-label={`${d.name} · ${d.role}`}
            onClick={() => choose(d.key)}
          >
            <span className="n">{d.no}</span>
            <span className="s">
              <DispatchGlyph kind={d.key} />
            </span>
            <span className="nm">{d.name}</span>
          </button>
        ))}
      </div>
    ),
  };
}
