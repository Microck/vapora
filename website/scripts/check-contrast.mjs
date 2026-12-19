import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

function oklchToLinearSrgb(L, C, hDeg) {
  const h = (hDeg * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}

function luminance(rgb) {
  const [r, g, b] = rgb.map((value) => Math.max(0, Math.min(1, value)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(first, second) {
  const l1 = luminance(first);
  const l2 = luminance(second);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractBlock(css, selector) {
  const pattern = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`);
  const match = css.match(pattern);
  assert(match, `Missing CSS block for ${selector}`);
  const tokens = new Map();
  for (const [, name, L, C, H] of match[1].matchAll(
    /--color-fd-([a-z-]+):\s*oklch\(([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)\)\s*;/g,
  )) {
    const rgb = oklchToLinearSrgb(Number(L), Number(C), Number(H));
    for (const channel of rgb) {
      assert(
        channel >= -0.001 && channel <= 1.001,
        `${selector} --color-fd-${name} is outside the sRGB gamut (${rgb.map((v) => v.toFixed(3)).join(', ')})`,
      );
    }
    tokens.set(name, rgb);
  }
  return tokens;
}

const css = await readFile(new URL('../app/global.css', import.meta.url), 'utf8');
const modes = [
  ['light (@theme)', extractBlock(css, '@theme')],
  ['dark (.dark)', extractBlock(css, '.dark')],
];

const pairs = [
  ['foreground', 'background', 7.0],
  ['foreground', 'card', 7.0],
  ['foreground', 'muted', 7.0],
  ['card-foreground', 'card', 7.0],
  ['popover-foreground', 'popover', 7.0],
  ['secondary-foreground', 'secondary', 7.0],
  ['accent-foreground', 'accent', 4.5],
  ['muted-foreground', 'background', 4.5],
  ['muted-foreground', 'card', 4.5],
  ['muted-foreground', 'muted', 4.5],
  ['primary', 'background', 4.5],
  ['primary', 'card', 4.5],
  ['primary', 'muted', 4.5],
  ['primary-foreground', 'primary', 4.5],
  ['ring', 'background', 3.0],
];

for (const [label, tokens] of modes) {
  let lowest = Infinity;
  for (const [fg, bg, minRatio] of pairs) {
    assert(tokens.has(fg), `${label} is missing --color-fd-${fg}`);
    assert(tokens.has(bg), `${label} is missing --color-fd-${bg}`);
    const ratio = contrastRatio(tokens.get(fg), tokens.get(bg));
    lowest = Math.min(lowest, ratio);
    assert(
      ratio >= minRatio,
      `${label} contrast failure: ${fg} on ${bg} is ${ratio.toFixed(2)}:1 (minimum ${minRatio}:1)`,
    );
  }
  console.log(`Contrast verified for ${label}: ${pairs.length} pairs pass WCAG (lowest ${lowest.toFixed(2)}:1).`);
}
