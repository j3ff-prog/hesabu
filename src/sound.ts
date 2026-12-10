/** Small sounds made in the phone itself, so there is no file to download. */
const KEY = 'tallify-sound'

export const soundOn = (): boolean => {
  try {
    return localStorage.getItem(KEY) !== 'off'
  } catch {
    return true
  }
}
export const setSoundOn = (on: boolean): void => {
  try {
    localStorage.setItem(KEY, on ? 'on' : 'off')
  } catch {
    /* ignore */
  }
}

let ctx: AudioContext | null = null
const context = (): AudioContext | null => {
  try {
    const C = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!C) return null
    ctx = ctx ?? new C()
    if (ctx.state === 'suspended') void ctx.resume()
    return ctx
  } catch {
    return null
  }
}

/** A bell-like note: a pure tone plus a quieter higher one, fading out. */
function bell(c: AudioContext, freq: number, start: number, length: number, volume: number): void {
  for (const [mult, vol] of [[1, 1], [2.76, 0.28]] as const) {
    const o = c.createOscillator()
    const g = c.createGain()
    o.type = 'sine'
    o.frequency.value = freq * mult
    g.gain.setValueAtTime(0.0001, start)
    g.gain.exponentialRampToValueAtTime(volume * vol, start + 0.012)
    g.gain.exponentialRampToValueAtTime(0.0001, start + length)
    o.connect(g).connect(c.destination)
    o.start(start)
    o.stop(start + length + 0.05)
  }
}

/** The cash register: two quick bright notes. Played when a sale is recorded. */
export function playChing(): void {
  if (!soundOn()) return
  const c = context()
  if (!c) return
  const t = c.currentTime + 0.01
  bell(c, 1568, t, 0.5, 0.22)
  bell(c, 2349, t + 0.09, 1.1, 0.2)
}

/** A soft single chime for reminders and messages. */
export function playDing(): void {
  if (!soundOn()) return
  const c = context()
  if (!c) return
  bell(c, 1175, c.currentTime + 0.01, 0.9, 0.18)
}
