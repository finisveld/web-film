import { createRoot } from 'react-dom/client'
import { useEffect } from 'react'
import {
  Film,
  Lock,
  LockOpen,
  List,
  Search,
  Clapperboard,
  Undo2,
  Redo2,
  Save,
  Link,
  Keyboard,
  X,
  StepBack,
  StepForward,
  Play,
  Pause,
  Repeat2,
  Volume2,
  VolumeX,
  Maximize,
  SlidersHorizontal,
  Bookmark,
  Magnet,
  Minus,
  Plus,
  Scaling,
  FileVideo,
  type LucideIcon,
} from 'lucide-react'
import { Button, Input, Separator } from './ui.js'
import { stamp } from './transport.js'
import { byId } from './dom.js'

function Tool({
  id,
  label,
  icon: Glyph,
  text,
  alternate: Alt,
  disabled,
}: {
  id: string
  label: string
  icon: LucideIcon
  text?: string
  alternate?: LucideIcon
  disabled?: boolean
}) {
  return (
    <Button
      variant="ghost"
      size={text ? 'sm' : 'icon'}
      id={id}
      title={label}
      aria-label={label}
      disabled={disabled}
    >
      <Glyph data-icon="inline-start" aria-hidden />
      {Alt && <Alt data-icon="inline-end" aria-hidden />}
      {text && <span>{text}</span>}
    </Button>
  )
}
function Header() {
  return (
    <header>
      <Film />
      <strong>Web Film Studio</strong>
      <span className="muted projectSep">/</span>
      <span id="name" />
      <Button id="editMode" variant="outline" size="sm" disabled>
        <Lock aria-hidden />
        <LockOpen aria-hidden />
        <span>Read only</span>
      </Button>
      <div className="flex" />
      <span id="live">Connecting</span>
      <span id="fps" />
      <Separator orientation="vertical" className="sep" />
      <Tool id="undo" label="Undo (Ctrl+Z)" icon={Undo2} disabled />
      <Tool id="redo" label="Redo (Ctrl+Shift+Z)" icon={Redo2} disabled />
      <Tool id="save" label="Save changes (Ctrl+S)" icon={Save} disabled />
      <Tool id="copy" label="Copy link to playhead" icon={Link} />
      <Tool id="help" label="Keyboard shortcuts" icon={Keyboard} />
    </header>
  )
}
function Monitor() {
  return (
    <div id="monitor">
      <main>
        <div id="stage" />
        <span id="status" role="status">
          Loading stage…
        </span>
      </main>
      <div id="transport">
        <div className="tools">
          <Tool id="left" label="Toggle chapters" icon={List} />
          <Input id="clock" aria-label="Go to time" spellCheck={false} />
          <small id="length" />
        </div>
        <div className="tools">
          <Tool id="prev" label="Previous frame (←)" icon={StepBack} />
          <Tool id="play" label="Play (Space)" icon={Play} alternate={Pause} />
          <Tool id="next" label="Next frame (→)" icon={StepForward} />
        </div>
        <div className="tools">
          <select id="speed" aria-label="Playback speed" defaultValue="1">
            {[-4, -2, -1, -0.5, 0.25, 0.5, 1, 1.5, 2, 4].map((n) => (
              <option key={n} value={n}>
                {n}×
              </option>
            ))}
          </select>
          <Tool id="loop" label="Loop selection or film" icon={Repeat2} />
          <Tool id="mute" label="Mute audio" icon={Volume2} alternate={VolumeX} />
          <Input id="volume" type="range" min="0" max="1" step=".01" defaultValue="1" aria-label="Volume" />
          <Tool id="full" label="Fullscreen monitor" icon={Maximize} />
          <Tool id="right" label="Toggle inspector" icon={Clapperboard} />
        </div>
      </div>
    </div>
  )
}
function Timeline() {
  return (
    <section id="bottom">
      <div id="split" title="Resize timeline" />
      <div id="bar">
        <h2>
          <SlidersHorizontal />
          Timeline
        </h2>
        <Tool id="marker" label="Toggle marker (M)" icon={Bookmark} text="Marker" />
        <Button id="in" title="Mark In (I)">
          [ In
        </Button>
        <Button id="out" title="Mark Out (O)">
          Out ]
        </Button>
        <Tool id="clear" label="Clear In and Out" icon={X} />
        <small id="rangeText" />
        <Tool id="render" label="Render a silent preview between In and Out" icon={FileVideo} text="Render" />
        <Separator orientation="vertical" className="sep" />
        <Tool id="snap" label="Snap to boundaries and cues" icon={Magnet} text="Snap" />
        <div className="flex" />
        <Tool id="minus" label="Zoom out (−)" icon={Minus} />
        <Input
          type="range"
          id="zoom"
          aria-label="Timeline zoom"
          min="0"
          max="100"
          defaultValue="0"
          step=".01"
        />
        <Tool id="plus" label="Zoom in (+)" icon={Plus} />
        <Tool id="fit" label="Fit sequence (\\)" icon={Scaling} text="Fit" />
      </div>
      <div id="tracks">
        <div id="sheet" />
      </div>
    </section>
  )
}
export function MarkerList({
  markers,
  jump,
  remove,
}: {
  markers: number[]
  jump: (ms: number) => void
  remove: (ms: number) => void
}) {
  return markers.length ? (
    <>
      <Separator />
      Markers
      {markers.map((ms) => (
        <div className="row" key={ms}>
          <Button onClick={() => jump(ms)}>
            <Bookmark data-icon="inline-start" />
            {stamp(ms)}
          </Button>
          <Button title="Remove marker" aria-label="Remove marker" onClick={() => remove(ms)}>
            <X />
          </Button>
        </div>
      ))}
    </>
  ) : null
}
const commands = [
  ['Play / pause', 'Space'],
  ['Reverse / stop / forward', 'J K L'],
  ['Previous / next frame', '← →'],
  ['Previous / next scene', '↑ ↓'],
  ['Previous / next chapter', 'Shift + ↑ ↓'],
  ['Mark in / out', 'I O'],
  ['Toggle marker', 'M'],
  ['Zoom in / out', '+ − or wheel'],
  ['Fit sequence', '\\'],
  ['Focus monitor', 'Backtick'],
  ['Undo / redo', 'Ctrl + Z / Y'],
  ['Save changes', 'Ctrl + S'],
  ['Focus a chapter', 'Double-click'],
  ['Ignore snapping', 'Alt + drag'],
]
function Studio({ ready }: { ready: () => void }) {
  useEffect(ready, [ready])
  return (
    <>
      <Header />
      <div id="workspace">
        <aside id="chapters">
          <h2>
            <List />
            Chapters
            <div className="flex" />
            <Tool id="leftClose" label="Hide chapters" icon={X} />
          </h2>
          <div className="find">
            <Search />
            <Input
              type="search"
              id="search"
              placeholder="Search chapters and scenes"
              aria-label="Search chapters and scenes"
            />
          </div>
          <div id="tree" />
        </aside>
        <Monitor />
        <aside id="inspector">
          <h2>
            <Clapperboard />
            Scene
            <div className="flex" />
            <Tool id="rightClose" label="Hide inspector" icon={X} />
          </h2>
          <div id="inspect" />
          <p id="receipt" hidden />
          <div id="markers" />
        </aside>
      </div>
      <Timeline />
      <dialog id="unlock" aria-labelledby="unlockTitle" aria-describedby="unlockDescription">
        <h2 id="unlockTitle">
          <LockOpen aria-hidden />
          Unlock editing?
        </h2>
        <p id="unlockDescription" />
        <div className="row">
          <Button id="cancelUnlock" variant="outline">
            Cancel
          </Button>
          <Button id="confirmUnlock" variant="default">
            Unlock editing
          </Button>
        </div>
      </dialog>
      <dialog id="keys">
        <div className="row">
          <h2 className="flex">Keyboard shortcuts</h2>
          <Tool id="dismiss" label="Close" icon={X} />
        </div>
        {commands.map(([label, key]) => (
          <p key={key}>
            {label}
            <kbd>{key}</kbd>
          </p>
        ))}
      </dialog>
    </>
  )
}
export function mountStudio(ready: () => void) {
  createRoot(byId('root')).render(<Studio ready={ready} />)
}
export function markerPanel() {
  const root = createRoot(byId('markers'))
  return (markers: number[], jump: (ms: number) => void, remove: (ms: number) => void) =>
    root.render(<MarkerList markers={markers} jump={jump} remove={remove} />)
}
