// One Web Component owns the complete 3D stage. No autonomous animation loop.
class PaperCube extends HTMLElement {
  constructor() {
    super()
    const root = this.attachShadow({ mode: 'open' })
    root.innerHTML = `<style>
      :host { position:fixed; inset:0; display:grid; place-items:center; perspective:1250px;
        background:radial-gradient(ellipse at 52% 65%, #204268, #0b172e 75%); }
      :host::before { content:""; position:absolute; width:600px; height:80px; top:82%;
        background:radial-gradient(ellipse, #051225ad, transparent 65%); }
      main { position:relative; width:222px; height:222px; transform-style:preserve-3d }
      i { position:absolute; inset:0; display:grid; place-items:center; border-radius:12px;
        box-shadow:inset 0 0 0 3px #0c1e31; background:var(--paper); }
      i::after { content:""; width:65%; height:65%; border-radius:50%;
        background:repeating-radial-gradient(circle at center,#10223a 0 6px,transparent 7px 13px); }
    </style><main></main>`
    this.cube = root.querySelector('main')
    const faces = [
      'rotateY(0deg)',
      'rotateY(90deg)',
      'rotateY(180deg)',
      'rotateY(270deg)',
      'rotateX(90deg)',
      'rotateX(-90deg)',
    ]
    const paper = ['#ff744b', '#95bfef', '#ef8eb0', '#6dd0d0', '#fff1d4', '#e4f271']
    for (const [index, plane] of faces.entries()) {
      const face = document.createElement('i')
      face.style.setProperty('--paper', paper[index])
      face.style.transform = plane + ' translateZ(var(--depth))'
      this.cube.append(face)
    }
  }
}

if (!customElements.get('paper-cube')) customElements.define('paper-cube', PaperCube)

export function mountCube({ id }) {
  const node = document.createElement('paper-cube')
  document.body.append(node)
  return {
    seek({ localTime, hold, travel, parameters: { tilt, angle, spread } }) {
      const t = travel ? Math.max(0, (localTime - hold) / travel) : 0
      const dolly = t * t * (3 - 2 * t)
      const z = -170 * (id === 'open' ? dolly : 1 - dolly)
      node.cube.style.setProperty('--depth', 111 + spread + 'px')
      node.cube.style.transform = `translateZ(${z}px) rotateX(${tilt}deg) rotateY(${angle}deg)`
    },
    dispose() {
      node.remove()
    },
  }
}
