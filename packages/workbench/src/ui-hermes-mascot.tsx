import { useCallback, useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { useReducedMotion } from './lib-hooks.ts';
import './styles-composer-mascot.css';

/**
 * The Hermes Agent companion on an empty Hermes conversation's composer: a warm Hellenic gold
 * winged messenger helm perched on the top-right edge.
 *
 * Mirrors the Grok mascot interaction grammar:
 * - Smooth arrival from behind the composer edge;
 * - Pointer-following eyes that level out on hover and glance down while typing;
 * - Natural blinks, weighted idle animations, and playful click reactions (flutter, hop, happy, surprise, doze);
 * - Zero external image files; respects prefers-reduced-motion.
 */

export type HermesMascotAction = 'flutter' | 'glance' | 'hop' | 'happy' | 'surprise' | 'doze';
export type HermesMascotPace = 'normal' | 'demo';
type Eyes = 'open' | 'shut' | 'happy' | 'round';
type Gaze = { x: number; y: number };

const BODY = { cx: 48, cy: 46, r: 21 };
const TRACK_RADIUS = 320;
const LOOK_REACH = 4.2;
const REST: Gaze = { x: 0, y: 0 };
const AT_TEXT: Gaze = { x: -3.2, y: 2.8 };

const ACTIONS: Record<HermesMascotAction, { ms: number; eyes?: ReadonlyArray<readonly [number, Eyes]> }> = {
  flutter: { ms: 1350, eyes: [[0, 'happy'], [1100, 'open']] },
  glance: { ms: 1650 },
  hop: { ms: 1200, eyes: [[700, 'shut'], [840, 'open']] },
  happy: { ms: 1450, eyes: [[0, 'happy'], [1250, 'open']] },
  surprise: { ms: 1250, eyes: [[0, 'round'], [1000, 'open']] },
  doze: { ms: 3800, eyes: [[600, 'shut'], [3200, 'round'], [3650, 'open']] },
};

const IDLE_POOL: ReadonlyArray<readonly [HermesMascotAction, number]> = [
  ['flutter', 3],
  ['glance', 2.4],
  ['hop', 1.4],
  ['doze', 0.8],
];
const CLICK_POOL: ReadonlyArray<readonly [HermesMascotAction, number]> = [
  ['flutter', 1.5],
  ['hop', 1.2],
  ['happy', 1.4],
  ['surprise', 0.8],
];
const PACE: Record<HermesMascotPace, readonly [number, number]> = { normal: [8000, 16000], demo: [2400, 4400] };

const rand = (min: number, max: number) => min + Math.random() * (max - min);
const round1 = (value: number) => Math.round(value * 10) / 10;

function pickWeighted(
  pool: ReadonlyArray<readonly [HermesMascotAction, number]>,
  exclude: HermesMascotAction | null,
): HermesMascotAction {
  const options = pool.filter(([name]) => name !== exclude);
  let roll = Math.random() * options.reduce((sum, [, weight]) => sum + weight, 0);
  for (const [name, weight] of options) {
    roll -= weight;
    if (roll <= 0) return name;
  }
  return options[options.length - 1]![0];
}

const star = (x: number, y: number, r: number) =>
  `M${x} ${y - r}Q${x + r * 0.2} ${y - r * 0.2} ${x + r} ${y}Q${x + r * 0.2} ${y + r * 0.2} ${x} ${y + r}` +
  `Q${x - r * 0.2} ${y + r * 0.2} ${x - r} ${y}Q${x - r * 0.2} ${y - r * 0.2} ${x} ${y - r}Z`;

export function HermesMascot({
  pace = 'normal',
}: {
  pace?: HermesMascotPace;
} = {}) {
  const reduced = useReducedMotion();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const gradId = `composer-hm-gold-${uid}`;
  const slotRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<SVGCircleElement>(null);
  const [phase, setPhase] = useState<'arrive' | 'idle'>(() => (reduced ? 'idle' : 'arrive'));
  const [action, setAction] = useState<HermesMascotAction | null>(null);
  const [take, setTake] = useState(0);
  const [eyes, setEyes] = useState<Eyes>('open');
  const [shut, setShut] = useState(false);
  const [gaze, setGaze] = useState<Gaze>(REST);
  const [nudge, setNudge] = useState(0);
  const actionRef = useRef<HermesMascotAction | null>(null);
  const lastRef = useRef<HermesMascotAction | null>(null);
  const timersRef = useRef<number[]>([]);
  const typingUntilRef = useRef(0);
  const gazeRef = useRef<Gaze>(REST);

  const look = useCallback((next: Gaze) => {
    const prev = gazeRef.current;
    if (Math.abs(prev.x - next.x) < 0.25 && Math.abs(prev.y - next.y) < 0.25) return;
    gazeRef.current = next;
    setGaze(next);
  }, []);

  const clearTimers = () => {
    timersRef.current.forEach((timer) => window.clearTimeout(timer));
    timersRef.current = [];
  };

  const play = useCallback(
    (name: HermesMascotAction) => {
      if (reduced) return;
      clearTimers();
      const steps = ACTIONS[name].eyes ?? [];
      actionRef.current = name;
      lastRef.current = name;
      setPhase('idle');
      setAction(name);
      setTake((value) => value + 1);
      setShut(false);
      setEyes(steps.find(([at]) => at === 0)?.[1] ?? 'open');
      for (const [at, next] of steps) {
        if (at > 0) timersRef.current.push(window.setTimeout(() => setEyes(next), at));
      }
      timersRef.current.push(
        window.setTimeout(() => {
          actionRef.current = null;
          setAction(null);
          setEyes('open');
        }, ACTIONS[name].ms),
      );
    },
    [reduced],
  );

  useEffect(() => () => clearTimers(), []);

  useEffect(() => {
    if (reduced) {
      setPhase('idle');
      return;
    }
    const timer = window.setTimeout(() => setPhase('idle'), 950);
    return () => window.clearTimeout(timer);
  }, [reduced]);

  useEffect(() => {
    if (reduced || phase !== 'idle' || action) return;
    const [min, max] = PACE[pace];
    const timer = window.setTimeout(() => {
      const box = bodyRef.current?.getBoundingClientRect();
      const hidden = !box || box.width <= 0 || box.height <= 0;
      const busy = document.hidden || hidden || Date.now() < typingUntilRef.current;
      if (busy) {
        setNudge((value) => value + 1);
        return;
      }
      play(pickWeighted(IDLE_POOL, lastRef.current));
    }, rand(min, max));
    return () => window.clearTimeout(timer);
  }, [phase, action, pace, reduced, play, nudge]);

  useEffect(() => {
    if (reduced || phase !== 'idle' || action) return;
    let timer = 0;
    const schedule = () => {
      timer = window.setTimeout(blink, rand(2800, 6800));
    };
    const blink = () => {
      setShut(true);
      timer = window.setTimeout(() => {
        setShut(false);
        schedule();
      }, 130);
    };
    schedule();
    return () => {
      window.clearTimeout(timer);
      setShut(false);
    };
  }, [phase, action, reduced]);

  useEffect(() => {
    if (reduced) return;
    let frame = 0;
    let px = 0;
    let py = 0;
    const update = () => {
      frame = 0;
      const body = bodyRef.current;
      if (!body || Date.now() < typingUntilRef.current) return;
      const box = body.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return;
      const dx = px - (box.left + box.width / 2);
      const dy = py - (box.top + box.height / 2);
      const dist = Math.hypot(dx, dy);
      if (actionRef.current === 'doze' && dist < 130) {
        play('surprise');
        return;
      }
      if (dist > TRACK_RADIUS || dist < 1) look(REST);
      else look({ x: round1((dx / dist) * LOOK_REACH), y: round1((dy / dist) * LOOK_REACH) });
    };
    const onMove = (event: PointerEvent) => {
      px = event.clientX;
      py = event.clientY;
      if (!frame) frame = requestAnimationFrame(update);
    };
    const onLeave = () => look(REST);
    window.addEventListener('pointermove', onMove, { passive: true });
    document.documentElement.addEventListener('pointerleave', onLeave);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', onMove);
      document.documentElement.removeEventListener('pointerleave', onLeave);
    };
  }, [reduced, look, play]);

  useEffect(() => {
    if (reduced) return;
    const composer = slotRef.current?.closest('.chat-composer');
    if (!composer) return;
    let timer = 0;
    const onInput = () => {
      typingUntilRef.current = Date.now() + 1500;
      if (actionRef.current === 'doze') play('surprise');
      look(AT_TEXT);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => look(REST), 1500);
    };
    composer.addEventListener('input', onInput);
    return () => {
      composer.removeEventListener('input', onInput);
      window.clearTimeout(timer);
    };
  }, [reduced, look, play]);

  const poke = () => {
    if (reduced) return;
    if (actionRef.current === 'doze') {
      play('surprise');
    } else {
      play(pickWeighted(CLICK_POOL, lastRef.current));
    }
  };

  return (
    <div ref={slotRef} className="composer-mascot-slot">
      <button
        type="button"
        className="composer-mascot composer-mascot-hermes"
        data-phase={phase}
        data-action={action ?? undefined}
        data-eyes={eyes}
        data-blink={shut ? '1' : undefined}
        data-reduced={reduced ? '1' : undefined}
        tabIndex={-1}
        aria-hidden
        onMouseDown={(event) => event.preventDefault()}
        onClick={poke}
      >
        <svg
          key={action ? `${action}-${take}` : 'rest'}
          className="composer-mascot-hermes-svg"
          width="96"
          height="70"
          viewBox="0 -6 96 70"
        >
          <defs>
            <linearGradient id={gradId} x1="15%" y1="10%" x2="85%" y2="90%">
              <stop className="composer-hm-stop-hi" offset="0%" stopColor="#f5d388" />
              <stop className="composer-hm-stop-mid" offset="52%" stopColor="#d99b38" />
              <stop className="composer-hm-stop-lo" offset="100%" stopColor="#9b6516" />
            </linearGradient>
          </defs>
          <g className="composer-hm-body-group">
            {/* Twin sculpted wings */}
            <path
              className="composer-hm-wing composer-hm-wing-l"
              d="M28 42C18 34 10 26 7 18C14 20 22 25 29 33L28 42ZM27 46C18 43 11 40 8 34C15 35 22 38 27 42Z"
              fill={`url(#${gradId})`}
            />
            <path
              className="composer-hm-wing composer-hm-wing-r"
              d="M68 42C78 34 86 26 89 18C82 20 74 25 67 33L68 42ZM69 46C78 43 85 40 88 34C81 35 74 38 69 42Z"
              fill={`url(#${gradId})`}
            />
            {/* Golden messenger orb */}
            <circle
              ref={bodyRef}
              className="composer-hm-orb composer-hm-hit"
              cx={BODY.cx}
              cy={BODY.cy}
              r={BODY.r}
              fill={`url(#${gradId})`}
            />
            {/* Crest band & finial */}
            <path className="composer-hm-crest" d="M35 31C42 27 54 27 61 31" />
            <path className="composer-hm-finial" d="M48 19L51.5 24.5L48 28L44.5 24.5Z" />
            {/* Face visor */}
            <rect className="composer-hm-visor" x="32" y="36" width="32" height="17" rx="8.5" />
            {/* Responsive eyes */}
            <g className="composer-hm-gaze" style={{ transform: `translate(${gaze.x}px, ${gaze.y}px)` }}>
              {[41.5, 54.5].map((cx) => (
                <g key={cx}>
                  <rect className="composer-hm-e composer-hm-e-open" x={cx - 2.3} y={40.2} width="4.6" height="8.6" rx="2.3" />
                  <rect className="composer-hm-e composer-hm-e-shut" x={cx - 2.6} y={43.6} width="5.2" height="2" rx="1" />
                  <circle className="composer-hm-e composer-hm-e-round" cx={cx} cy={44.5} r="3.4" />
                  <path
                    className="composer-hm-e composer-hm-e-happy"
                    d={`M${cx - 3.2} 46Q${cx} 40.5 ${cx + 3.2} 46`}
                  />
                </g>
              ))}
            </g>
          </g>
          {action === 'happy' || action === 'flutter' ? (
            <g className="composer-hm-extras">
              <path className="composer-hm-spark" style={{ '--i': 0 } as CSSProperties} d={star(18, 12, 3)} />
              <path className="composer-hm-spark" style={{ '--i': 1 } as CSSProperties} d={star(78, 10, 3.4)} />
            </g>
          ) : action === 'doze' ? (
            <g className="composer-hm-extras composer-gb-zzz">
              <text className="composer-hm-z" x="72" y="22" fontSize="7" style={{ '--i': 0 } as CSSProperties}>z</text>
              <text className="composer-hm-z" x="79" y="13" fontSize="8.5" style={{ '--i': 1 } as CSSProperties}>z</text>
              <text className="composer-hm-z" x="86" y="4" fontSize="10" style={{ '--i': 2 } as CSSProperties}>Z</text>
            </g>
          ) : null}
        </svg>
      </button>
    </div>
  );
}
