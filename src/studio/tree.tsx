import { createRoot } from 'react-dom/client'
import { createPortal } from 'react-dom'
import { useLayoutEffect, useState } from 'react'
import { ChevronDown, ChevronRight, Film, VolumeX, Volume2, type LucideIcon } from 'lucide-react'
import { byId } from './dom.js'
import type { StudioTimeline, StudioCue } from '../studio-runtime.js'
import { Button, cn } from './ui.js'
import { pad, stamp } from './transport.js'
import type { Mixer } from './audio.js'
interface Props {
  data: StudioTimeline
  scene: string
  chapter: string
  term: string
  jump: (ms: number) => void
  focus: (a: number, b: number) => void
}
function Chapters({ data, scene, chapter, term, jump, focus }: Props) {
  const [expanded, setExpanded] = useState(() => new Set([chapter]))
  const { scenes, chapters, duration } = data
  const groups = [...chapters]
  if (!groups.length || groups[0]!.ms > 0) groups.unshift({ id: '', label: 'Sequence', ms: 0 })
  const match = (cue: StudioCue) => (cue.id + ' ' + cue.label).toLowerCase().includes(term)
  useLayoutEffect(() => {
    if (!term) {
      const tree = byId('tree')
      const active = tree.querySelector('.leaf.active') ?? tree.querySelector('.branch.active')
      active?.scrollIntoView({ block: 'nearest' })
    }
  }, [scene, chapter, term])
  function toggle(id: string) {
    const next = new Set(expanded)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setExpanded(next)
  }
  const results = groups.map((c, i) => {
    const end = groups[i + 1]?.ms ?? duration
    const children = scenes.filter(
      (s) => s.ms + s.hold + s.travel > c.ms && s.ms < end && (!term || match(c) || match(s))
    )
    if (!match(c) && !children.length) return null
    const open = expanded.has(c.id) || !!term || !chapters.length
    const Arrow = open ? ChevronDown : ChevronRight
    return (
      <div key={c.id}>
        <div className={cn('branch', chapter === c.id && 'active')}>
          <Button
            aria-expanded={open}
            aria-label={'Expand ' + c.label}
            disabled={!children.length || !chapters.length || !!term}
            onClick={() => toggle(c.id)}
          >
            <Arrow />
          </Button>
          <Button
            className="flex"
            title={c.label + ' · ' + stamp(c.ms)}
            onClick={() => jump(c.ms)}
            onDoubleClick={() => focus(c.ms, end)}
          >
            {pad(i + 1)}
            <span className="flex cropped">{c.label}</span>
            <time>{stamp(c.ms, false)}</time>
          </Button>
        </div>
        {open &&
          children.map((s) => {
            const t = Math.max(c.ms, s.ms)
            return (
              <Button
                key={s.id}
                className={cn('leaf', scene === s.id && chapter === c.id && 'active')}
                title={s.label + ' · ' + s.id}
                onClick={() => jump(t)}
                onDoubleClick={() => focus(t, Math.min(end, s.ms + s.hold + s.travel))}
              >
                <Film data-icon="inline-start" />
                <span className="flex cropped">{s.label}</span>
                <time>{stamp(t, false)}</time>
              </Button>
            )
          })}
      </div>
    )
  })
  return results.some(Boolean) ? results : <p className="muted">No matching scenes</p>
}
export type LaneIcon = { node: HTMLElement; shape: LucideIcon; track?: Mixer['tracks'][number] }
function Channel({ track, gain }: { track: Mixer['tracks'][number]; gain: () => void }) {
  const [muted, set] = useState(track.muted)
  const Glyph = muted ? VolumeX : Volume2
  return (
    <Button
      size="icon"
      title={'Mute ' + track.label}
      aria-label={'Mute ' + track.label}
      aria-pressed={muted}
      onClick={() => {
        track.muted = !muted
        set(!muted)
        gain()
      }}
    >
      <Glyph />
    </Button>
  )
}
export function treeView(jump: Props['jump'], focus: Props['focus'], gain: () => void) {
  const tree = createRoot(byId('tree'))
  const search = byId<HTMLInputElement>('search')
  return (data: StudioTimeline, scene: string, chapter: string, icons: LaneIcon[]) => {
    const draw = () =>
      tree.render(
        <>
          <Chapters
            data={data}
            scene={scene}
            chapter={chapter}
            term={search.value.toLowerCase().trim()}
            jump={jump}
            focus={focus}
          />
          {icons.map(({ node, shape: Glyph, track }, i) =>
            createPortal(track ? <Channel track={track} gain={gain} /> : <Glyph />, node, String(i))
          )}
        </>
      )
    search.oninput = draw
    draw()
  }
}
