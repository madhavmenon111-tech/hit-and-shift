// Pure rules and simulation shared by server and browser. No DOM, Three.js or Node globals.
export const HALF = 30, SPEED = 9, DEBOUNCE = 0.35, MAX_PLAYERS = 8;
export const CD_MAX = Object.freeze({ roll: 1.5, wall: 8, emp: 10 });
export const MATCH_STATE = Object.freeze({ LOBBY: 'LOBBY', COUNTDOWN: 'COUNTDOWN', PLAYING: 'PLAYING', ENDED: 'ENDED' });
export const DURATION = Object.freeze({ LOBBY: 0, COUNTDOWN: 3, PLAYING: 140.0, ENDED: 10 });
export const ALLOWED = Object.freeze({ BOOT: ['LOBBY'], LOBBY: ['COUNTDOWN'], COUNTDOWN: ['PLAYING'], PLAYING: ['ENDED'], ENDED: ['LOBBY', 'COUNTDOWN'] });
export const canTransition = (from, to) => !!ALLOWED[from]?.includes(to);
export const HUMAN_SPAWNS = [[-6,-6],[6,-6],[-6,6],[6,6],[0,-6],[0,6],[-6,0],[6,0]];
export const CAR_SPAWNS = [[-23,7],[23,-7],[-7,-23],[7,23]];
export const RADIUS = Object.freeze({ human: 0.6, car: 1, humanSpawn: 1, carSpawn: 2 });
export const BOT_NAMES = ['Apex','Turbo','DriftKing','Viper','Nitro','Axel','ApexZero','CrashTest','Chicanery','ApexPredator'];

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const aabb = (x, z, w, d) => ({ minX: x - w / 2, maxX: x + w / 2, minZ: z - d / 2, maxZ: z + d / 2 });

const boxes = [];
const add = (x, z, w, d) => boxes.push(aabb(x, z, w, d));
for (const s of [-1, 1]) { add(0, s * 30.5, 62, 1); add(s * 30.5, 0, 1, 60); }
for (let a = -24; a <= 24; a += 12) for (let b = -24; b <= 24; b += 12)
  if (Math.max(Math.abs(a), Math.abs(b)) === 24) add(a, b, 1.2, 1.2);
for (const [x, z, w, d] of [[0,-17,6,.9],[0,17,6,.9],[-17,0,.9,6],[17,0,.9,6]]) add(x, z, w, d);
for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
  if (sx === sz) add(sx * 14, sz * 14, 5, 2.4); else add(sx * 14, sz * 14, 3.2, 3.2);
  add(sx * 29.5, sz * 29.5, .8, .8);
}
export const COLLIDERS = Object.freeze(boxes);

export const sanitizeNick = (v, fallback = 'Player') =>
  String(v ?? '').slice(0, 64).replace(/[^\p{L}\p{N} _.\-]/gu, '').trim().slice(0, 16) || fallback;

const axis = v => (Number.isFinite(v) ? clamp(Math.round(v), -1, 1) : 0);
/** ax: D-A, az: S-W. dive/wall/emp are one-shot presses. */
export const clampInput = m => ({ ax: axis(m?.ax), az: axis(m?.az), drift: m?.drift === true,
  dive: m?.dive === true, wall: m?.wall === true, emp: m?.emp === true });

export const boxDist = (x, z, b) => Math.hypot(x - clamp(x, b.minX, b.maxX), z - clamp(z, b.minZ, b.maxZ));
export const blocked = (x, z, r, cols = COLLIDERS) => cols.some(b => boxDist(x, z, b) < r);

export function pushOut(e, r, ox, oz, cols) {
  for (const b of cols) {
    const px = e.x + ox, pz = e.z + oz;
    let nx = px - clamp(px, b.minX, b.maxX), nz = pz - clamp(pz, b.minZ, b.maxZ);
    const d = Math.hypot(nx, nz);
    let push = r - d;
    if (d >= r) continue;
    if (d > 0) { nx /= d; nz /= d; }
    else { // centre inside a box: leave by the nearest face
      const f = [[px - b.minX,-1,0],[b.maxX - px,1,0],[pz - b.minZ,0,-1],[b.maxZ - pz,0,1]].sort((m, n) => m[0] - n[0])[0];
      push = f[0] + r; nx = f[1]; nz = f[2];
    }
    e.x += nx * push; e.z += nz * push;
    const into = Math.min(0, e.vx * nx + e.vz * nz);
    e.vx -= nx * into; e.vz -= nz * into;
  }
}

export function move(e, dt, cols) {
  for (let step = 0; step < 3; step++) {
    e.x += (e.vx + e.kx) * dt / 3; e.z += (e.vz + e.kz) * dt / 3;
    for (const o of e.car ? [.55, -.55] : [0]) pushOut(e, e.car ? RADIUS.car : RADIUS.human, Math.sin(e.h) * o, Math.cos(e.h) * o, cols);
  }
  const fade = Math.exp(-5 * dt); e.kx *= fade; e.kz *= fade;
}

export function openHeading(p, want, r, reach, cols) {
  for (const o of [0,.45,-.45,.9,-.9,1.4,-1.4,2.2,-2.2]) {
    const a = want + o;
    let ok = true;
    for (let d = 1.5; ok && d <= reach; d++) ok = !blocked(p.x + Math.sin(a) * d, p.z + Math.cos(a) * d, r, cols);
    if (ok) return a;
  }
  return want + Math.PI;
}

/** Distance from a runner to a car's centre line. */
export function spine(h, c) {
  const dx = h.x - c.x, dz = h.z - c.z, sx = Math.sin(c.h), sz = Math.cos(c.h);
  const t = clamp(dx * sx + dz * sz, -.55, .55);
  return Math.hypot(dx - sx * t, dz - sz * t);
}

/** 'hit' | 'near' | 'away' | null */
export function contactCheck(h, c) {
  const d = spine(h, c), live = c.wait <= 0 && c.rec <= 0 && h.db <= 0 && c.db <= 0;
  if (d < 1.5 && live && h.inv <= 0) return 'hit';
  if (d < 2.7 && live && Math.hypot(c.vx, c.vz) > 6) return 'near';
  return d > 3.6 ? 'away' : null;
}

export function separateCars(cars) {
  for (let i = 0; i < cars.length; i++) for (let j = i + 1; j < cars.length; j++) {
    const a = cars[i], b = cars[j], dx = b.x - a.x, dz = b.z - a.z, d = Math.hypot(dx, dz);
    if (d > 0 && d < 2.1) {
      const k = (2.1 - d) / 2 / d;
      a.x -= dx * k; a.z -= dz * k; b.x += dx * k; b.z += dz * k;
    }
  }
}

export function stepHuman(e, inp, speed, dt, cols) {
  let x = inp.ax, z = inp.az;
  const len = Math.hypot(x, z);
  if (len) {
    x /= len; z /= len;
    const diff = Math.atan2(x, z) - e.h;
    e.h += Math.atan2(Math.sin(diff), Math.cos(diff)) * (1 - Math.exp(-15 * dt));
  }
  e.inv -= dt;
  if (e.t > 0) { e.t -= dt; speed = 20; x = Math.sin(e.h); z = Math.cos(e.h); }
  e.vx = x * speed; e.vz = z * speed;
  move(e, dt, cols);
}

export function stepCar(e, throttle, steer, drift, dt, cols) {
  const sx = Math.sin(e.h), sz = Math.cos(e.h);
  let fwd = e.vx * sx + e.vz * sz;
  const lx = e.vx - sx * fwd, lz = e.vz - sz * fwd;
  if (e.wait > 0) { e.wait -= dt; throttle = 0; }
  e.rec -= dt; e.slow -= dt;
  const top = (e.bot ? 10.8 : 12.5) * (e.rec > 0 || e.slow > 0 ? .45 : 1);
  fwd = clamp((fwd + throttle * (throttle * fwd < 0 ? 30 : 16) * dt) * Math.exp(-(throttle ? .2 : 1.5) * dt), -6, top);
  const turn = steer * clamp(fwd / 5, -1, 1) * (e.bot ? (drift ? 2.6 : 2) : (drift ? 3.4 : 2.5));
  e.h += turn * dt;
  const grip = Math.exp(-(drift ? 2 : 9) * dt);
  e.vx = sx * fwd + lx * grip; e.vz = sz * fwd + lz * grip;
  e.fwd = fwd; e.steer = steer;
  e.slide = Math.hypot(lx, lz) > 2.5 || (drift && fwd > 6);
  e.brake = throttle * fwd < 0;
  move(e, dt, cols);
}
