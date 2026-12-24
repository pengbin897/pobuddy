/** 任务完成提示音：只有用户显式选择非「关闭」时才播放。 */
const PRESETS = {
  crisp: [
    { frequency: 1046.5, duration: 0.09, delay: 0, gain: 0.05 },
    { frequency: 1318.5, duration: 0.12, delay: 0.1, gain: 0.045 },
  ],
  soft: [{ frequency: 659.3, duration: 0.22, delay: 0, gain: 0.04 }],
  classic: [
    { frequency: 880, duration: 0.12, delay: 0, gain: 0.045 },
    { frequency: 659.3, duration: 0.16, delay: 0.13, gain: 0.04 },
  ],
}

export function playSound(kind) {
  const preset = PRESETS[kind]
  if (preset === undefined) return
  const AudioCtor = globalThis.AudioContext ?? globalThis.webkitAudioContext
  if (typeof AudioCtor !== 'function') return
  let context
  try {
    context = new AudioCtor()
  } catch {
    return
  }
  const start = context.currentTime + 0.02
  for (const note of preset) {
    const oscillator = context.createOscillator()
    const gain = context.createGain()
    oscillator.type = 'sine'
    oscillator.frequency.value = note.frequency
    gain.gain.setValueAtTime(0, start + note.delay)
    gain.gain.linearRampToValueAtTime(note.gain, start + note.delay + 0.015)
    gain.gain.exponentialRampToValueAtTime(0.0001, start + note.delay + note.duration)
    oscillator.connect(gain).connect(context.destination)
    oscillator.start(start + note.delay)
    oscillator.stop(start + note.delay + note.duration + 0.02)
  }
  setTimeout(() => {
    void context.close?.()
  }, 900)
}
