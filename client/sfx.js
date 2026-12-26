// One AudioContext; every node is disconnected when it ends or on reset.
let ctx = null, muted = false;
try { muted = localStorage.getItem('hitshift-mute') === '1'; } catch {}
const live = new Set();
export const isMuted = () => muted;
export function unlock() {
  ctx ??= new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state === 'suspended') ctx.resume();
}
export function stopAll() { for (const o of [...live]) o.stop(); }
export function toggleMute() {
  muted = !muted;
  if (muted) stopAll();
  try { localStorage.setItem('hitshift-mute', muted ? '1' : '0'); } catch {}
  return muted;
}
const SOUNDS = { hit: [220, 40, .35, 'sawtooth'], close_call: [600, 1200, .18, 'sine'], wall_spawn: [110, 70, .25, 'square'],
  emp: [900, 60, .45, 'sine'], dash: [300, 700, .12, 'triangle'], round_end: [440, 880, .6, 'triangle'] };
export function play(name) {
  if (muted || !ctx || !SOUNDS[name] || live.size > 12) return;
  const [from, to, len, type] = SOUNDS[name], t = ctx.currentTime, o = ctx.createOscillator(), g = ctx.createGain();
  o.type = type;
  o.frequency.setValueAtTime(from, t); o.frequency.exponentialRampToValueAtTime(to, t + len);
  g.gain.setValueAtTime(.12, t); g.gain.exponentialRampToValueAtTime(.001, t + len);
  o.connect(g).connect(ctx.destination);
  live.add(o);
  o.onended = () => { o.disconnect(); g.disconnect(); live.delete(o); };
  o.start(t); o.stop(t + len);
}
