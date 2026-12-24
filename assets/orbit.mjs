// Finds a motion of four bouncing discs that ends exactly as it began, so that
// the animation loops without a jump. The result is stored in logo.mjs.
//
//   node assets/orbit.mjs
export const WIDTH = 1200;
export const HEIGHT = 360;
/** React, Next.js, Rust, Go. The first two are the main focus. */
export const RADII = [82, 82, 64, 64];

/** Moves the discs for `time` seconds. Every collision is exact. */
export function move(start, time, onHit) {
  const state = [...start];
  let left = time;
  for (let guard = 0; guard < 500; guard++) {
    let next = left;
    let hit = null;
    for (let i = 0; i < RADII.length; i++) {
      const [x, y, vx, vy] = state.slice(i * 4, i * 4 + 4);
      const walls = [
        [vx > 0 ? (WIDTH - RADII[i] - x) / vx : (RADII[i] - x) / vx, "x"],
        [vy > 0 ? (HEIGHT - RADII[i] - y) / vy : (RADII[i] - y) / vy, "y"],
      ];
      for (const [at, axis] of walls) if (at > 1e-9 && at < next) [next, hit] = [at, { i, axis }];
      for (let j = i + 1; j < RADII.length; j++) {
        const dx = state[j * 4] - x;
        const dy = state[j * 4 + 1] - y;
        const dvx = state[j * 4 + 2] - vx;
        const dvy = state[j * 4 + 3] - vy;
        const b = dx * dvx + dy * dvy;
        if (b >= 0) continue;
        const a = dvx * dvx + dvy * dvy;
        const reach = RADII[i] + RADII[j];
        const d = b * b - a * (dx * dx + dy * dy - reach * reach);
        if (d <= 0) continue;
        const at = (-b - Math.sqrt(d)) / a;
        if (at > 1e-9 && at < next) [next, hit] = [at, { i, j }];
      }
    }
    for (let i = 0; i < RADII.length; i++) {
      state[i * 4] += state[i * 4 + 2] * next;
      state[i * 4 + 1] += state[i * 4 + 3] * next;
    }
    left -= next;
    if (!hit) return state;
    onHit?.(hit);
    if (hit.axis) state[hit.i * 4 + (hit.axis === "x" ? 2 : 3)] *= -1;
    else {
      const [a, b] = [hit.i * 4, hit.j * 4];
      const reach = RADII[hit.i] + RADII[hit.j];
      const nx = (state[b] - state[a]) / reach;
      const ny = (state[b + 1] - state[a + 1]) / reach;
      const [ma, mb] = [RADII[hit.i] ** 2, RADII[hit.j] ** 2];
      const push =
        (2 * ((state[a + 2] - state[b + 2]) * nx + (state[a + 3] - state[b + 3]) * ny)) / (ma + mb);
      state[a + 2] -= push * mb * nx;
      state[a + 3] -= push * mb * ny;
      state[b + 2] += push * ma * nx;
      state[b + 3] += push * ma * ny;
    }
  }
  return state;
}

function solve(matrix, vector) {
  const n = vector.length;
  const rows = matrix.map((row, i) => [...row, vector[i]]);
  for (let i = 0; i < n; i++) {
    let best = i;
    for (let j = i + 1; j < n; j++) if (Math.abs(rows[j][i]) > Math.abs(rows[best][i])) best = j;
    [rows[i], rows[best]] = [rows[best], rows[i]];
    if (Math.abs(rows[i][i]) < 1e-12) return null;
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      const factor = rows[j][i] / rows[i][i];
      if (factor !== 0) for (let k = i; k <= n; k++) rows[j][k] -= factor * rows[i][k];
    }
  }
  return rows.map((row, i) => row[n] / row[i]);
}

/**
 * Collisions work the same backwards in time. So if every disc's partner of the
 * same size follows its path mirrored and backwards, at the start and again after
 * half of the time, then the second half leads exactly back to the start.
 */
const MIRRORS = {
  sides: ([x, y, vx, vy]) => [WIDTH - x, y, vx, -vy],
  turned: ([x, y, vx, vy]) => [WIDTH - x, HEIGHT - y, vx, vy],
};

/** React and Rust are free. Next.js and Go follow from them. */
const complete = (half, mirror) => {
  const [react, rust] = [half.slice(0, 4), half.slice(4, 8)];
  return [...react, ...mirror(react), ...rust, ...mirror(rust)];
};

const size = (list) => Math.sqrt(list.reduce((sum, value) => sum + value * value, 0));

function miss(half, mirror) {
  const end = move(complete(half, mirror), half[8]);
  return [0, 8].flatMap((at) => {
    const wanted = mirror(end.slice(at, at + 4));
    return wanted.map((value, i) => (end[at + 4 + i] - value) * (i < 2 ? 1 : 0.5));
  });
}

function valid(half, mirror) {
  if (half[8] < 3 || half[8] > 4.5) return false;
  const state = complete(half, mirror);
  for (let i = 0; i < 4; i++) {
    const [x, y, vx, vy] = state.slice(i * 4, i * 4 + 4);
    const r = RADII[i];
    const speed = Math.hypot(vx, vy);
    if (x < r || x > WIDTH - r || y < r || y > HEIGHT - r) return false;
    if (speed < 90 || speed > 380 || Math.abs(vy) < 30 || Math.abs(vx) < 30) return false;
    for (let j = i + 1; j < 4; j++) {
      const gap = Math.hypot(x - state[j * 4], y - state[j * 4 + 1]);
      if (gap < r + RADII[j] + 1) return false;
    }
  }
  return true;
}

export function search(seconds) {
  const end = Date.now() + seconds * 1000;
  let tries = 0;
  const found = [];
  while (Date.now() < end) {
    const name = Math.random() < 0.5 ? "sides" : "turned";
    const mirror = MIRRORS[name];
    let half = [RADII[0], RADII[2]].flatMap((r) => {
      const angle = Math.random() * Math.PI * 2;
      const speed = 150 + Math.random() * 140;
      return [
        r + Math.random() * (WIDTH - 2 * r),
        r + Math.random() * (HEIGHT - 2 * r),
        Math.cos(angle) * speed,
        Math.sin(angle) * speed,
      ];
    });
    half.push(3.2 + Math.random());
    if (!valid(half, mirror)) continue;
    tries += 1;
    let error = miss(half, mirror);
    let damping = 1;
    for (let step = 0; step < 40 && size(error) > 1e-7; step++) {
      const jacobian = half.map((_, k) => {
        const moved = [...half];
        moved[k] += 1e-5;
        return miss(moved, mirror).map((value, i) => (value - error[i]) / 1e-5);
      });
      const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
      const normal = half.map((_, a) =>
        half.map((__, b) => dot(jacobian[a], jacobian[b]) + (a === b ? damping : 0)),
      );
      const change = solve(
        normal,
        half.map((_, a) => -dot(jacobian[a], error)),
      );
      if (!change) break;
      const next = half.map((value, i) => value + change[i]);
      const nextError = valid(next, mirror) ? miss(next, mirror) : null;
      if (nextError && size(nextError) < size(error)) {
        [half, error, damping] = [next, nextError, damping / 4];
      } else {
        damping *= 6;
        if (damping > 1e12) break;
      }
    }
    if (size(error) > 1e-7) continue;
    const start = complete(half, mirror);
    const time = half[8] * 2;
    const pairs = new Set();
    const touching = new Set();
    let walls = 0;
    const back = move(start, time, (hit) => {
      if (hit.axis) {
        walls += 1;
        return;
      }
      pairs.add(`${hit.i}${hit.j}`);
      touching.add(hit.i).add(hit.j);
    });
    const gap = size(back.map((value, i) => value - start[i]));
    if (gap > 0.01) continue;
    found.push({ start, time, name, pairs: pairs.size, touching: touching.size, walls, gap });
  }
  found.sort((a, b) => b.touching - a.touching || b.pairs - a.pairs || b.walls - a.walls);
  return { tries, found };
}

if (process.argv[1]?.endsWith("orbit.mjs")) {
  const { tries, found } = search(Number(process.argv[2] ?? 60));
  console.log(`${found.length} exact loops in ${tries} tries`);
  for (const { start, time, ...about } of found.slice(0, 3)) {
    console.log(about, time, JSON.stringify(start));
  }
}
