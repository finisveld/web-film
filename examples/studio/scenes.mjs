function turn(id, label, start, finish, spread) {
  return {
    id,
    label,
    chapter: label,
    source: 'cube.mjs',
    hold: 4000,
    travel: 600,
    parameters: {
      tilt: { min: -60, max: 60, value: -26 },
      angle: {
        min: -720,
        max: 720,
        value: start,
        keys: [
          { ms: 0, value: start, ease: 'smooth' },
          { ms: 3600, value: finish },
        ],
      },
      spread: {
        min: 0,
        max: 100,
        value: spread,
        keys: [
          { ms: 800, value: spread, ease: 'smooth' },
          { ms: 3200, value: 72 - spread },
        ],
      },
    },
  }
}

export const scenes = [turn('open', 'Unfold', 32, 302, 0), turn('close', 'Reassemble', 302, 392, 72)]
