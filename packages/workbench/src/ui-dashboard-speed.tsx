import { useEffect, useId, useRef, type CSSProperties } from 'react';
import type { ClawdMood, SpeedMascot } from './lib-clawd.ts';
import { catFrames, catPaths, type CatFrame, type CatIdlePose } from './lib-cat-sprite.ts';
import { DRAGON_BOX, DRAGON_GRID, DRAGON_K, dragonPicture, paintDragon } from './lib-dragon-sprite.ts';

// Clawd, cell for cell from Claude Code's welcome art:  ▐▛███▜▌ / ▝▜█████▛▘ / ▘▘ ▝▝
// Quadrant blocks are half a cell wide and half a cell tall, so one pixel is 1 wide and 2 tall.
const BODY: ReadonlyArray<readonly [row: number, from: number, to: number]> = [
  [0, 2, 13], [1, 2, 13], [2, 0, 15], [3, 2, 13],
];
// Eyes paint over a solid body, so a blink or sleep squint shows skin, not a hole.
const EYES = [4, 11];
const LEGS = [[3, 5, 10, 12], [2, 4, 11, 13]];
// A pixel "z" for sleep, so the sprite never adds text to an accessible name.
const Z: ReadonlyArray<readonly [number, number]> = [[0, 0], [1, 0], [2, 0], [1, 1], [0, 2], [1, 2], [2, 2]];

/** Feet centred on (x, y). `size` is the pixel width; keep it whole for crisp edges. */
export function ClawdSprite({ x, y, size, mood }: { x: number; y: number; size: number; mood: ClawdMood }) {
  const w = size, h = size * 2, left = x - 8 * w, top = y - 5 * h;
  const cell = (col: number, row: number, span = 1) => (
    <rect key={`${row}:${col}`} x={left + col * w} y={top + row * h} width={span * w} height={h} />
  );
  return (
    <g className="dashboard-clawd" data-mood={mood}>
      {mood === 'dash' && <Streaks x={left} unit={w} ys={[1.5, 2.5, 3.5].map(row => top + row * h)} />}
      {mood === 'sleep' && [0, 1].map(index => (
        <g key={index} className="dashboard-clawd-z" style={{ animationDelay: `${-index * 1.2}s` }}>
          {Z.map(([col, row]) => (
            <rect key={`${col}:${row}`} x={left + (15 + col) * w * 0.75} y={top - 6 * w + row * w * 0.75}
              width={w * 0.75} height={w * 0.75} />
          ))}
        </g>
      ))}
      <g className="dashboard-clawd-bob">
        <g className="dashboard-clawd-body">{BODY.map(([row, from, to]) => cell(from, row, to - from + 1))}</g>
        <g className="dashboard-clawd-eyes">{EYES.map(col => cell(col, 1))}</g>
      </g>
      {LEGS.map((legs, index) => (
        <g key={index} className="dashboard-clawd-body dashboard-clawd-legs" data-step={index ? 'b' : 'a'}>
          {legs.map(col => cell(col, 4))}
        </g>
      ))}
    </g>
  );
}

/** Speed lines trailing a dashing mascot, `x` being its back edge. */
function Streaks({ x, unit, ys }: { x: number; unit: number; ys: readonly number[] }) {
  return (
    <g className="dashboard-clawd-streaks">
      {ys.map((y, index) => (
        <line key={index} x1={x - 2 * unit} x2={x - (2 + [5, 7, 4][index % 3]!) * unit} y1={y} y2={y}
          style={{ animationDelay: `${-index * 0.15}s` }} />
      ))}
    </g>
  );
}

// Crossnode's own DeepSeek plush (小肥鱼), pixel for pixel from the resting frame of the composer
// animation (assets/deepseek/whale-composer.json): '#' body, 's' shade (tail and fin), 'o' belly,
// 'e' eye. It faces left, as in the composer; while it swims the tail fluke dips a row and back.
const WHALE = [
  '..........s.s',
  '..######..sss',
  '.########..s.',
  '##e#######.#.',
  '############.',
  'ooooo#s####..',
  '.oooooo###...',
];
const pixels = (rows: readonly string[], kinds: string, below = 0) =>
  rows.flatMap((row, y) => [...row].flatMap((kind, x) => (kinds.includes(kind) ? [[x, y + below] as const] : [])));
// The body is solid under the eye, so a blink shows skin, not a hole.
const WHALE_BODY = pixels(WHALE, '#e');
const WHALE_BELLY = pixels(WHALE, 'o');
const WHALE_EYE = pixels(WHALE, 'e');
const WHALE_FIN = pixels(WHALE, 's').filter(([col]) => col < 10);
const WHALE_TAIL_UP = pixels(WHALE, 's').filter(([col]) => col >= 10);
const WHALE_TAIL_DOWN = WHALE_TAIL_UP.map(([col, row]) => [col, row + 1] as const);
// The composer whale's click spout: a forked spray over the blowhole, here while it outpaces its
// recent calls.
const WHALE_SPOUT = [[3, -2], [5, -2], [4, -1], [4, 0]] as const;

/** Centred on `x`, resting on `y`. `size` is the pixel edge; keep it whole for crisp edges. */
export function WhaleSprite({ x, y, size, mood }: { x: number; y: number; size: number; mood: ClawdMood }) {
  const left = x - Math.ceil(6.5 * size), top = y - WHALE.length * size;
  const cell = ([col, row]: readonly [number, number]) => (
    <rect key={`${row}:${col}`} x={left + col * size} y={top + row * size} width={size} height={size} />
  );
  return (
    <g className="dashboard-whale" data-mood={mood}>
      {mood === 'sleep' && [0, 1, 2].map(index => (
        <rect key={index} className="dashboard-whale-bubble" x={left + (3 + (index % 2)) * size} y={top}
          width={size} height={size} style={{ animationDelay: `${-index * 0.9}s` }} />
      ))}
      <g className="dashboard-whale-bob">
        {mood === 'dash' && <g className="dashboard-whale-spout">{WHALE_SPOUT.map(cell)}</g>}
        <g className="dashboard-whale-body">{WHALE_BODY.map(cell)}</g>
        <g className="dashboard-whale-belly">{WHALE_BELLY.map(cell)}</g>
        <g className="dashboard-whale-shade">{WHALE_FIN.map(cell)}</g>
        <g className="dashboard-whale-eye">{WHALE_EYE.map(cell)}</g>
        {[WHALE_TAIL_UP, WHALE_TAIL_DOWN].map((tail, index) => (
          <g key={index} className="dashboard-whale-shade dashboard-whale-tail" data-flap={index ? 'down' : 'up'}>
            {tail.map(cell)}
          </g>
        ))}
      </g>
    </g>
  );
}

function CatArt({ frame, x, y }: { frame: CatFrame; x: number; y: number }) {
  return catPaths(frame, x, y).map(([ink, d]) => <path key={ink} className={`dashboard-cat-${ink}`} d={d} />);
}
const CAT_IDLE: readonly CatIdlePose[] = ['upright', 'blink', 'tilting', 'tilted', 'tiltedBlink'];
// A prism sparkle for sleep: a plus with a gold centre.
const SPARKLE = [[0, -1], [-1, 0], [1, 0], [0, 1]] as const;

/**
 * The Antigravity prism cat at one pixel per cell, `x` its middle and `y` the ground. Idle it sits
 * facing you, blinks and tilts its head; generating it walks a cat walk, galloping with prism speed
 * lines when clearly faster; long unused it sleeps as a loaf. Each mood's frames are stacked and
 * shown in turn by CSS, the gaits at a cycle set by the stride.
 */
export function CatSprite({ x, y, mood }: { x: number; y: number; mood: ClawdMood }) {
  const frames = catFrames();
  const gait = mood === 'sleep' ? frames.sleep : mood === 'dash' ? frames.gallop : frames.walk;
  return (
    <g className="dashboard-cat" data-mood={mood}>
      {mood === 'dash' && <Streaks x={x - 18} unit={2} ys={[y - 15, y - 11, y - 7]} />}
      {mood === 'sleep' && [0, 1].map(index => (
        <g key={index} className="dashboard-cat-sparkle" data-tone={index ? 'pink' : 'cyan'} style={{ animationDelay: `${-index * 1.3}s` }}>
          {SPARKLE.map(([dx, dy]) => <rect key={`${dx}:${dy}`} x={x + 7 + dx} y={y - 20 + dy} width="1" height="1" />)}
          <rect className="dashboard-cat-sparkle-core" x={x + 7} y={y - 20} width="1" height="1" />
        </g>
      ))}
      {mood === 'idle'
        ? CAT_IDLE.map(pose => (
          <g key={pose} className="dashboard-cat-frame" data-pose={pose}><CatArt frame={frames.idle[pose]} x={x} y={y} /></g>
        ))
        : gait.map((frame, index) => (
          <g key={index} className="dashboard-cat-frame" data-first={index === 0 || undefined}
            style={{ animationDelay: `calc(var(--cat-cycle) * ${(index / gait.length - 1).toFixed(4)})` }}>
            <CatArt frame={frame} x={x} y={y} />
          </g>
        ))}
    </g>
  );
}

// The badge has room for the head only: 'o' outline, '#' body, 'i' inner ear, 'w' muzzle.
const CAT_BADGE = [
  '.o........o.',
  'o#o......o#o',
  'oi#oooooo#io',
  'o##########o',
  'o##########o',
  'o#####ii###o',
  'o###wwww###o',
  '.o########o.',
  '..oooooooo..',
];
const CAT_BADGE_INK: Record<string, string> = { o: 'outline', '#': 'body', i: 'pink', w: 'light' };

function CatBadgeArt({ mood }: { mood: ClawdMood }) {
  const cells = CAT_BADGE.flatMap((row, y) => [...row].flatMap((ink, x) => (ink === '.' ? [] : [{ x: x + 2, y: y + 1, ink }])));
  return (
    <g className="dashboard-cat" data-mood={mood}>
      {Object.entries(CAT_BADGE_INK).map(([ink, name]) => (
        <g key={ink} className={`dashboard-cat-${name}`}>
          {cells.filter(cell => cell.ink === ink).map(cell => <rect key={`${cell.x}:${cell.y}`} x={cell.x} y={cell.y} width="1" height="1" />)}
        </g>
      ))}
      <g className="dashboard-cat-eye dashboard-cat-badge-eyes">
        {[5, 10].map(x => <rect key={x} x={x} y={5} width="1" height="2" />)}
      </g>
    </g>
  );
}

/**
 * The GPT white dragon, `x` its middle and `y` the ground, in a 32 x 20 box at two pixels per CSS
 * pixel. It has far more frames than the other mascots (its idle take-off alone is 96), so it is
 * painted onto a canvas each time the picture changes rather than stacked as SVG frames.
 */
export function DragonSprite({ x, y, mood, stride }: { x: number; y: number; mood: ClawdMood; stride: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const width = DRAGON_GRID.width / DRAGON_K, height = DRAGON_GRID.height / DRAGON_K;
  useEffect(() => {
    const node = canvas.current, ctx = node?.getContext('2d');
    if (!node || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    node.width = Math.round(width * dpr);
    node.height = Math.round(height * dpr);
    // Two grid pixels per CSS pixel only stay sharp with at least two device pixels to hold them;
    // below that the dragon is rasterised again at one pixel per design unit instead of smearing.
    const density = dpr >= 1.75 ? 2 : 1;
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    const start = performance.now();
    let shown = '', frame = 0;
    const draw = () => {
      const picture = dragonPicture(mood, still ? 0 : (performance.now() - start) / 1000, stride, density);
      if (picture.key !== shown) {
        shown = picture.key;
        paintDragon(ctx, picture.grid(), dpr / density);
      }
      if (!still) frame = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(frame);
  }, [mood, stride, width, height]);
  return (
    <foreignObject className="dashboard-dragon" data-mood={mood} x={x - DRAGON_BOX.width / 2 - DRAGON_BOX.left}
      y={y - DRAGON_BOX.height - DRAGON_BOX.top} width={width} height={height}>
      <canvas ref={canvas} className="dashboard-dragon-canvas" style={{ width, height }} />
    </foreignObject>
  );
}

const MINIMAX_BARS: readonly number[] = [3.5, 6.5, 8.5, 5.0, 8.5, 6.5, 3.5];

/** MiniMax speed companion: a 7-bar coral-magenta-to-orange waveform pulse standing on `y`. */
export function MinimaxSprite({ x, y, size, mood }: { x: number; y: number; size: number; mood: ClawdMood }) {
  const gradId = `mm-spd-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const barW = 1.3 * size;
  const step = 2.0 * size;
  const width = 6 * step + barW;
  const left = x - width / 2;
  return (
    <g className="dashboard-minimax" data-mood={mood}>
      <defs>
        <linearGradient id={gradId} x1="0%" y1="30%" x2="100%" y2="70%">
          <stop className="dashboard-minimax-stop-start" offset="0%" stopColor="#eb2c6b" />
          <stop className="dashboard-minimax-stop-mid" offset="52%" stopColor="#f4425b" />
          <stop className="dashboard-minimax-stop-end" offset="100%" stopColor="#fb5a45" />
        </linearGradient>
      </defs>
      {mood === 'dash' && (
        <Streaks
          x={left - size * 0.5}
          unit={size}
          ys={[y - 7 * size, y - 4.5 * size, y - 2 * size]}
        />
      )}
      {mood === 'sleep' &&
        [0, 1].map((index) => (
          <circle
            key={index}
            className="dashboard-minimax-dot"
            cx={left + (index === 0 ? 4.5 : 8.8) * size}
            cy={y - 5.5 * size}
            r={Math.max(0.85, size * 0.65)}
            style={{ animationDelay: `${-index * 1.25}s` }}
          />
        ))}
      <g className="dashboard-minimax-bars">
        {MINIMAX_BARS.map((heightUnits, index) => {
          const barH = heightUnits * size;
          return (
            <rect
              key={index}
              className="dashboard-minimax-bar"
              x={left + index * step}
              y={y - barH}
              width={barW}
              height={barH}
              rx={barW / 2}
              fill={`url(#${gradId})`}
            />
          );
        })}
      </g>
    </g>
  );
}

/** Grok speed companion: a monochrome singularity wearing an orbit tilted like the slash of the Grok mark,
 *  standing on `y`. Idle is perfectly still; running sends a spark round the near half of the orbit
 *  (stroke-dashoffset, never a transform), dashing adds streaks, sleeping dims it. */
export function GrokSprite({ x, y, size, mood }: { x: number; y: number; size: number; mood: ClawdMood }) {
  const r = 3.2 * size;
  const cy = y - r - 0.4 * size;
  const rx = 6.6 * size;
  const ry = 1.9 * size;
  const tilt = `rotate(-18 ${x} ${cy})`;
  const back = `M${x - rx} ${cy}A${rx} ${ry} 0 0 1 ${x + rx} ${cy}`;
  const front = `M${x - rx} ${cy}A${rx} ${ry} 0 0 0 ${x + rx} ${cy}`;
  const stroke = Math.max(1.5, 0.9 * size);
  return (
    <g className="dashboard-grok" data-mood={mood}>
      {mood === 'dash' && <Streaks x={x - rx - size} unit={size} ys={[cy - 2.5 * size, cy, cy + 2.5 * size]} />}
      {mood === 'sleep' &&
        [0, 1].map((index) => (
          <circle
            key={index}
            className="dashboard-grok-dot"
            cx={x + (index === 0 ? 4.2 : 7.4) * size}
            cy={cy - (index === 0 ? 4.4 : 6.4) * size}
            r={Math.max(0.85, size * 0.6)}
            style={{ animationDelay: `${-index * 1.25}s` }}
          />
        ))}
      <path className="dashboard-grok-ring dashboard-grok-ring-back" d={back} transform={tilt} strokeWidth={stroke} />
      <circle className="dashboard-grok-orb" cx={x} cy={cy} r={r} />
      <path className="dashboard-grok-ring" d={front} transform={tilt} strokeWidth={stroke} />
      {(mood === 'run' || mood === 'dash') && (
        <path className="dashboard-grok-spark" d={front} transform={tilt} strokeWidth={stroke + 0.3} pathLength={100} />
      )}
    </g>
  );
}

/** Hermes's golden winged emblem gliding along the speed curve. */
export function HermesSprite({ x, y, size, mood }: { x: number; y: number; size: number; mood: ClawdMood }) {
  const r = 2.8 * size;
  const cy = y - r - 0.5 * size;
  const span = 6.2 * size;
  const stroke = Math.max(1.3, 0.8 * size);
  return (
    <g className="dashboard-hermes" data-mood={mood}>
      {mood === 'dash' && <Streaks x={x - span - size} unit={size} ys={[cy - 2.2 * size, cy, cy + 2.2 * size]} />}
      {mood === 'sleep' &&
        [0, 1].map((index) => (
          <circle
            key={index}
            className="dashboard-hermes-dot"
            cx={x + (index === 0 ? 4.2 : 7.2) * size}
            cy={cy - (index === 0 ? 4.2 : 6.2) * size}
            r={Math.max(0.85, size * 0.58)}
            style={{ animationDelay: `${-index * 1.25}s` }}
          />
        ))}
      <path
        className="dashboard-hermes-wing"
        d={`M${x - 1.4 * size} ${cy}C${x - 3.6 * size} ${cy - 2.4 * size} ${x - 5.8 * size} ${cy - 2.6 * size} ${x - span} ${cy - 2.8 * size}L${x - 3.6 * size} ${cy + 0.8 * size}Z`}
      />
      <path
        className="dashboard-hermes-wing"
        d={`M${x + 1.4 * size} ${cy}C${x + 3.6 * size} ${cy - 2.4 * size} ${x + 5.8 * size} ${cy - 2.6 * size} ${x + span} ${cy - 2.8 * size}L${x + 3.6 * size} ${cy + 0.8 * size}Z`}
      />
      <line className="dashboard-hermes-staff" x1={x} y1={cy - 3.6 * size} x2={x} y2={cy + 3.4 * size} strokeWidth={stroke} />
      <circle className="dashboard-hermes-orb" cx={x} cy={cy} r={r * 0.72} />
    </g>
  );
}

function MascotSprite(props: { mascot: SpeedMascot; x: number; y: number; size: number; mood: ClawdMood; stride: number }) {
  const { mascot, stride, ...sprite } = props;
  if (mascot === 'cat') return <CatSprite x={sprite.x} y={sprite.y} mood={sprite.mood} />;
  if (mascot === 'dragon') return <DragonSprite x={sprite.x} y={sprite.y} mood={sprite.mood} stride={stride} />;
  if (mascot === 'minimax') return <MinimaxSprite {...sprite} />;
  if (mascot === 'grok') return <GrokSprite {...sprite} />;
  if (mascot === 'hermes') return <HermesSprite {...sprite} />;
  return mascot === 'whale' ? <WhaleSprite {...sprite} /> : <ClawdSprite {...sprite} />;
}

/** Pixel edge on the speed trail: the whale is shorter than Clawd, so its pixels are larger; the cat and dragon are drawn at their own scale. */
const TRAIL_PIXEL: Record<SpeedMascot, number> = { clawd: 2, whale: 3, cat: 1, dragon: 1, minimax: 2, grok: 2, hermes: 2 };

const strideStyle = (stride: number) => ({ '--clawd-stride': `${stride.toFixed(2)}s` }) as CSSProperties;

/** The compact control's companion: 16 x 10 at one pixel per cell; the dragon needs its full 32 x 20 box to read. */
export function MascotBadge({ mascot, mood, stride }: { mascot: SpeedMascot; mood: ClawdMood; stride: number }) {
  if (mascot === 'dragon') {
    return (
      <svg className="dashboard-clawd-badge" data-mascot={mascot} width={DRAGON_BOX.width} height={DRAGON_BOX.height}
        viewBox={`0 0 ${DRAGON_BOX.width} ${DRAGON_BOX.height}`} aria-hidden="true" focusable="false">
        <DragonSprite x={DRAGON_BOX.width / 2} y={DRAGON_BOX.height} mood={mood} stride={stride} />
      </svg>
    );
  }
  return (
    <svg className="dashboard-clawd-badge" data-mascot={mascot} width="16" height="10" viewBox="0 0 16 10"
      aria-hidden="true" focusable="false" style={strideStyle(stride)}>
      {mascot === 'cat' ? <CatBadgeArt mood={mood} /> : <MascotSprite mascot={mascot} x={8} y={10} size={1} mood={mood} stride={stride} />}
    </svg>
  );
}

const W = 140, H = 54, TOP = 22, END = W - 18;

/** Per-call speeds as pixel steps, newest at the right edge; the mascot stands on the newest one. */
export function SpeedTrail({ samples, mascot, mood, stride }: {
  samples: readonly number[]; mascot: SpeedMascot; mood: ClawdMood; stride: number;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const prism = `${uid}-prism`;
  const minimaxGrad = `${uid}-minimax`;
  const snap = (value: number) => Math.round(value / 2) * 2;
  const floor = H - 2, pixel = TRAIL_PIXEL[mascot];
  let line = '', start = 0, peakY: number | null = null, endX = END, endY = floor;
  if (samples.length) {
    const max = Math.max(...samples) * 1.04, min = Math.min(...samples) * 0.82;
    // The newest call is pinned at the right; a short history grows leftwards instead of stretching across the chart.
    const slots = Math.max(samples.length, 12), last = samples.length - 1;
    const x = (index: number) => snap(END - ((last - index) * END) / (slots - 1));
    const y = (value: number) => snap(TOP + (H - TOP - 3) * (1 - (value - min) / (max - min || 1)));
    // The oldest call gets one extra slot of lead-in, so one or two calls still read as a trail, not a post.
    start = Math.max(0, snap(x(0) - END / (slots - 1)));
    line = `M${start} ${y(samples[0]!)}`;
    samples.forEach((value, index) => { if (index) line += `H${x(index)}V${y(value)}`; });
    // The whale is wider than Clawd; keep its raised tail inside the chart. The cat's whiskers reach
    // well past its middle, so it stands a little further left.
    endX = mascot === 'whale' ? Math.min(W - 20, END) : mascot === 'cat' ? END - 4 : mascot === 'minimax' ? END - 2 : mascot === 'grok' || mascot === 'hermes' ? END - 4 : END;
    endY = y(samples.at(-1)!);
    line += `H${W - 4}`;
    if (samples.length > 1) peakY = y(Math.max(...samples));
  }
  return (
    <svg className="dashboard-speed-trail" data-mascot={mascot} width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true"
      focusable="false" style={strideStyle(stride)}>
      {mascot === 'cat' && (
        <defs>
          <linearGradient id={prism} x1="0" x2="1" y1="0" y2="0">
            <stop offset="0" stopColor="#6366f1" /><stop offset="0.55" stopColor="#8b5cf6" />
            <stop offset="0.85" stopColor="#d946ef" /><stop offset="1" stopColor="#38bdf8" />
          </linearGradient>
        </defs>
      )}
      {mascot === 'minimax' && (
        <defs>
          <linearGradient id={minimaxGrad} x1="0" x2="1" y1="0" y2="0">
            <stop offset="0" stopColor="#eb2c6b" /><stop offset="0.55" stopColor="#f4425b" />
            <stop offset="1" stopColor="#fb5a45" />
          </linearGradient>
        </defs>
      )}
      <line className="dashboard-speed-base" x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} />
      {peakY !== null && <line className="dashboard-speed-peak" x1="0" x2={W} y1={peakY} y2={peakY} />}
      {line && <path className="dashboard-speed-area" d={`${line}V${H}H${start}Z`} />}
      {line && (
        <path
          className="dashboard-speed-line"
          d={line}
          style={
            mascot === 'cat'
              ? { stroke: `url(#${prism})` }
              : mascot === 'minimax'
                ? { stroke: `url(#${minimaxGrad})` }
                : undefined
          }
        />
      )}
      <MascotSprite mascot={mascot} x={endX} y={endY - 1} size={pixel} mood={mood} stride={stride} />
    </svg>
  );
}
