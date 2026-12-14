import { Avatar } from './ui-avatar.tsx';
import { GROK_MARK, HERMES_MARK } from './ui-provider-mark.tsx';

/**
 * Pixel-art faces for called agents: Clawd (Claude), the Codex cloud, the Antigravity arch,
 * the DeepSeek whale, the MiniMax waveform M and the Grok black hole. Each sprite is a square colour grid rasterised
 * once into a hard-edged 320px PNG, so it stays crisp when shown large and downsamples cleanly at 20px.
 */

type Grid = (string | null)[][];
type Mask = (x: number, y: number) => boolean;
type Fill = string | ((x: number, y: number) => string);

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const mix = (a: string, b: string, t: number) => {
  const to = rgb(b);
  return '#' + rgb(a).map((v, i) => Math.round(v + (to[i] - v) * t).toString(16).padStart(2, '0')).join('');
};
const band = (t: number, steps = 4) => Math.round(Math.max(0, Math.min(1, t)) * (steps - 1)) / (steps - 1);
/** Multi-stop gradient; stops are [position, colour] in ascending position. */
const grad = (stops: [number, string][], t: number) => {
  for (let i = 1; i < stops.length; i++)
    if (t <= stops[i][0]) return mix(stops[i - 1][1], stops[i][1], (t - stops[i - 1][0]) / (stops[i][0] - stops[i - 1][0]));
  return stops[stops.length - 1][1];
};
const rect = (x0: number, y0: number, x1: number, y1: number): Mask => (x, y) => x > x0 && x < x1 + 1 && y > y0 && y < y1 + 1;
const any = (...masks: Mask[]): Mask => (x, y) => masks.some((m) => m(x, y));

/** Paints shapes on an n×n grid; masks are tested at pixel centres, with an optional inner outline. */
function paint(n: number, draw: (s: {
  shape: (mask: Mask, fill: Fill, line?: string) => void;
  px: (colour: string, points: [number, number][]) => void;
  block: (colour: string, x: number, y: number, w: number, h: number) => void;
}) => void): Grid {
  const grid: Grid = Array.from({ length: n }, () => Array<string | null>(n).fill(null));
  const set = (x: number, y: number, colour: string) => {
    if (x >= 0 && y >= 0 && x < n && y < n) grid[y][x] = colour;
  };
  draw({
    shape(mask, fill, line) {
      const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < n && y < n && mask(x + 0.5, y + 0.5);
      for (let y = 0; y < n; y++)
        for (let x = 0; x < n; x++) {
          if (!inside(x, y)) continue;
          const edge = !inside(x - 1, y) || !inside(x + 1, y) || !inside(x, y - 1) || !inside(x, y + 1);
          set(x, y, edge && line ? line : typeof fill === 'function' ? fill(x, y) : fill);
        }
    },
    px(colour, points) {
      for (const [x, y] of points) set(x, y, colour);
    },
    block(colour, x, y, w, h) {
      for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) set(x + i, y + j, colour);
    },
  });
  return grid;
}

/**
 * Samples a 24×24-viewBox SVG path onto an n×n grid: the path spans `span` cells, centred, and a
 * cell counts as inside when at least `threshold` of its 4×4 sample points are. Browser only.
 */
function pathMask(d: string, n: number, span: number, threshold: number, fillRule: CanvasFillRule = 'nonzero'): Mask {
  const path = new Path2D(d);
  const context = document.createElement('canvas').getContext('2d');
  const off = (n - span) / 2, scale = span / 24, ss = 4;
  return (x, y) => {
    if (!context) return false;
    const cx = Math.floor(x), cy = Math.floor(y);
    let hits = 0;
    for (let i = 0; i < ss; i++)
      for (let j = 0; j < ss; j++)
        if (context.isPointInPath(path, (cx + (i + 0.5) / ss - off) / scale, (cy + (j + 0.5) / ss - off) / scale, fillRule)) hits++;
    return hits / (ss * ss) >= threshold;
  };
}

/** A square grid from mask rows ('#' = filled), centred vertically. */
function fromMask(rows: string[], colour: (x: number, y: number) => string): Grid {
  const n = rows[0].length;
  const top = Math.floor((n - rows.length) / 2);
  return Array.from({ length: n }, (_, y) =>
    [...(rows[y - top] ?? '.'.repeat(n))].map((ch, x) => (ch === '#' ? colour(x, y) : null)),
  );
}

const SPRITES: Record<string, () => Grid> = {
  // Clawd: soft-cornered terracotta body, glossy eyes, blush, stubby arms and short legs.
  claude: () =>
    paint(20, (s) => {
      s.shape(
        (x, y) => any(rect(3, 5, 16, 13), rect(1, 9, 2, 10), rect(17, 9, 18, 10))(x, y) && !(y < 6 && (x < 4 || x > 16)),
        (_x, y) => (y >= 13 ? '#c96a4b' : y < 6 ? '#e58d6f' : '#d97757'),
      );
      s.shape(any(rect(4, 14, 5, 15), rect(7, 14, 8, 15), rect(11, 14, 12, 15), rect(14, 14, 15, 15)), '#c96a4b');
      s.block('#3b2a24', 6, 8, 2, 2);
      s.block('#3b2a24', 12, 8, 2, 2);
      s.px('#fff4ee', [[6, 8], [12, 8]]);
      s.block('#f0a08c', 4, 11, 2, 1);
      s.block('#f0a08c', 14, 11, 2, 1);
    }),
  // Codex: the scalloped blue-violet cloud with a white >_ prompt as its face.
  codex: () =>
    paint(20, (s) => {
      // Eight round lobes with sharp notches between them: r(θ) = base + depth·|cos 4θ|^k.
      const cloud: Mask = (x, y) =>
        Math.hypot(x - 10, y - 10) <= 8 + 1.6 * Math.abs(Math.cos(4 * Math.atan2(y - 10, x - 10))) ** 0.45;
      s.shape(cloud, (x, y) => mix('#a8c6ff', '#8466f6', band((x + y - 4) / 30, 5)), '#6a56e2');
      s.px('#ffffff', [[5, 7], [6, 7], [6, 8], [7, 8], [7, 9], [8, 9], [7, 10], [8, 10], [6, 11], [7, 11], [5, 12], [6, 12]]);
      s.block('#ffffff', 10, 12, 5, 1);
    }),
  // Antigravity: the arch "A" traced from the logo; a warm apex, yellow→green→blue down the
  // left leg, red→magenta→violet→blue down the right, blended across the middle.
  antigravity: () =>
    fromMask([
      '................................', '..............####..............', '............########............', '...........##########...........', '...........##########...........',
      '..........############..........', '..........############..........', '.........##############.........', '.........##############.........', '.........##############.........',
      '.........##############.........', '........################........', '........################........', '........################........', '.......##################.......',
      '.......##################.......', '.......########..########.......', '......#######......#######......', '......######........######......', '......#####..........#####......',
      '.....#####............#####.....', '.....#####............#####.....', '.....####..............####.....', '....####................####....', '...#####................#####...',
      '...####..................####...', '..####....................####..', '.####......................####.', '..##........................##..', '................................',
    ], (x, y) => {
      const left: [number, string][] = [[2, '#ff5a3a'], [7, '#fbbc04'], [12.5, '#34a853'], [18, '#1a9be0'], [23, '#3b82f6']];
      const right: [number, string][] = [[2, '#ff5a3a'], [7, '#ef4444'], [12.5, '#c84aa6'], [18, '#8b5cf6'], [23, '#3b82f6']];
      const t = Math.min(1, Math.max(0, (x + 0.5 - 11) / 10));
      return mix(grad(left, y + 0.5), grad(right, y + 0.5), t * t * (3 - 2 * t));
    }),
  // DeepSeek: the whale traced from the logo — leaf cut-out, slit eye, forked tail flipped up.
  dsh: () =>
    fromMask([
      '................................', '.............####....##.........', '......##########.....###......#.', '.....############....####..####.', '....##############...##########.',
      '...################...########..', '..##################...######...', '..###################..#####....', '..##...###############.###......', '..##......#######..#######......',
      '..##.......#######..######......', '..##.........#####...#####......', '..##.........######..####.......', '..###.........###########.......', '..###..........##########.......',
      '...###..........########........', '...####.........#######.........', '....###....###...######.........', '.....####...###...#####.........', '......###########..######.......',
      '.......############.............', '.........########...............', '................................',
    ], () => '#4d6bfe'),
  // MiniMax: crisp 20×20 continuous waveform M emblem in the brand coral-magenta → tangerine gradient.
  minimax: () =>
    fromMask([
      '....................',
      '....................',
      '.....###....###.....',
      '....#####..#####....',
      '....##.##..##.##....',
      '....##.##..##.##....',
      '..####.##..##.####..',
      '.#####.##..##.#####.',
      '.##.##.##..##.##.##.',
      '.##.##.##..##.##.##.',
      '.##.##.##..##.##.##.',
      '.##.##.##..##.##.##.',
      '.##.##.##..##.##.##.',
      '.###...##..##...###.',
      '..##...######...##..',
      '.......######.......',
      '........####........',
      '....................',
      '....................',
      '....................',
    ], (x, y) => {
      const base = mix('#eb2c6b', '#fb5a45', band((x - 1) / 17, 6));
      return y <= 3 ? mix(base, '#ff9bb3', 0.22) : base;
    }),
  // Grok: the official black-hole mark (GROK_MARK, evenodd) in white on an obsidian disc, like the
  // Grok app icon. A bare black mark would vanish on dark menus; the disc reads on light and dark.
  grok: () =>
    paint(32, (s) => {
      const mark = pathMask(GROK_MARK, 32, 25, 0.45, 'evenodd');
      s.shape((x, y) => Math.hypot(x - 16, y - 16) <= 15.7, (x, y) => (mark(x, y) ? '#ffffff' : '#0a0a0a'));
    }),
  // Hermes: winged caduceus emblem in warm Hellenic gold on a dark bronze disc.
  hermes: () =>
    paint(32, (s) => {
      const mark = pathMask(HERMES_MARK, 32, 24, 0.45);
      s.shape(
        (x, y) => Math.hypot(x - 16, y - 16) <= 15.7,
        (x, y) => (mark(x, y) ? mix('#f5d388', '#c58724', band(y / 32, 4)) : '#1c140c'),
      );
    }),
};

const urls = new Map<string, string>();

/** PNG data URL of a provider's pixel face, or null for providers without one. */
export function pixelMascotUrl(provider: string): string | null {
  const sprite = SPRITES[provider];
  if (!sprite || typeof document === 'undefined') return null;
  const cached = urls.get(provider);
  if (cached) return cached;
  const grid = sprite();
  const n = grid.length;
  const k = Math.ceil(320 / n);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = n * k;
  const context = canvas.getContext('2d');
  if (!context) return null;
  grid.forEach((row, y) =>
    row.forEach((colour, x) => {
      if (!colour) return;
      context.fillStyle = colour;
      context.fillRect(x * k, y * k, k, k);
    }),
  );
  const url = canvas.toDataURL('image/png');
  urls.set(provider, url);
  return url;
}

/** A called agent's face: its pixel mascot when the provider has one, otherwise the usual avatar. */
export function AgentFace({
  profile,
  size = 20,
  className,
}: {
  profile: { id: string; name: string; provider: string };
  size?: number;
  className?: string;
}) {
  const url = pixelMascotUrl(profile.provider);
  if (!url)
    return <Avatar seedId={profile.id} provider={profile.provider} state="standby" size={size} label={profile.name} />;
  return (
    <span
      className={'pixel-mascot' + (className ? ' ' + className : '')}
      data-provider={profile.provider}
      aria-hidden="true"
      style={{ width: size, height: size, backgroundImage: `url(${url})` }}
    />
  );
}
