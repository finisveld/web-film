import { useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { Diamond, ExternalLink } from 'lucide-react'
import { Button, Input, Separator } from './ui.js'
import { byId } from './dom.js'
import type { StudioProject } from '../studio.js'
import { valueAt, type StudioEdits, type StudioScene, type Keyframe } from '../studio-runtime.js'
import { request, type Stage } from './bridge.js'
import { activeAt, stamp, clamp, type Transport } from './transport.js'
import type { Mixer } from './audio.js'

type Timing = StudioEdits[string]
type Edit = (scene: StudioScene, patch: Partial<Timing>) => void
type Parameter = NonNullable<StudioScene['parameters']>[string]
type Clock = ReturnType<typeof playhead>
const command = (id: string) => byId<HTMLButtonElement>(id)

// Only parameter controls follow the moving playhead. Scene properties, timing
// inputs and the inspector shell stay mounted across samples.
function playhead() {
  const listeners = new Set<() => void>()
  let at = 0
  return {
    get ms() {
      return at
    },
    sample(ms: number) {
      if (ms === at) return
      at = ms
      for (const fn of listeners) fn()
    },
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
  }
}

const idle = () => () => {}
interface NumberFieldProps {
  label: string
  min: number
  max: number
  step: number
  read: () => string
  clock?: Clock
  pause: () => void
  commit: (value: number) => void
}

// Subscribe at the value leaf. A constant or held value costs no React render.
function NumberField({ label, min, max, step, read, clock, pause, commit }: NumberFieldProps) {
  const current = useSyncExternalStore(clock?.subscribe ?? idle, read)
  const [draft, setDraft] = useState<string>()
  const cancel = useRef(false)
  const invalid =
    draft !== undefined && (!draft.trim() || !Number.isFinite(+draft) || +draft < min || +draft > max)
  return (
    <label data-invalid={invalid || undefined}>
      {label}
      <Input
        type="number"
        value={draft ?? current}
        min={min}
        max={max}
        step={step}
        aria-label={label}
        aria-invalid={invalid}
        onFocus={pause}
        onChange={(e) => setDraft(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Escape' && e.key !== 'Enter') return
          e.preventDefault()
          cancel.current = e.key === 'Escape'
          e.currentTarget.blur()
        }}
        onBlur={(e) => {
          const value = e.currentTarget.valueAsNumber
          if (
            !cancel.current &&
            draft !== undefined &&
            !invalid &&
            Number.isFinite(value) &&
            value !== +current
          )
            commit(value)
          cancel.current = false
          setDraft(undefined)
        }}
      />
    </label>
  )
}

function Property({ label, value }: { label: string; value: string }) {
  return (
    <div className="property">
      {label}
      <div className="box">{value}</div>
    </div>
  )
}

interface InspectorProps {
  scene: StudioScene
  chapter?: string
  editable: boolean
  locked: boolean
  clock: Clock
  pause: () => void
  change: Edit
  open?: (source: string) => void
}
type ParameterProps = Pick<InspectorProps, 'scene' | 'clock' | 'pause' | 'change'> & {
  name: string
  param: Parameter
}
function ParameterControl({ scene, name, param, clock, pause, change }: ParameterProps) {
  const keys = param.keys ?? []
  const local = () => clamp(clock.ms - scene.ms, 0, scene.hold + scene.travel)
  const atKey = () => {
    const ms = local()
    // Preserve fractional key times supplied by a component. Newly placed
    // keys use the same millisecond grid as the transport readout.
    return keys.find((k) => Math.abs(k.ms - ms) < 1e-6) ?? keys.find((k) => k.ms === Math.round(ms))
  }
  const key = useSyncExternalStore(keys.length ? clock.subscribe : idle, atKey)
  const value = () => valueAt(keys, clock.ms - scene.ms, param.value)
  function patch(value: number, next: Keyframe[]) {
    change(scene, { parameters: { [name]: { value, keys: next } } })
  }
  function set(value: number, ease: Keyframe['ease'] = 'linear') {
    const ms = atKey()?.ms ?? Math.min(Math.round(local()), scene.hold + scene.travel)
    patch(
      param.value,
      [...keys.filter((k) => k.ms !== ms), { ms, value, ease }].sort((a, b) => a.ms - b.ms)
    )
  }
  function toggle() {
    pause()
    const active = atKey()
    if (!active) return set(value())
    patch(
      keys.length === 1 ? active.value : param.value,
      keys.filter((k) => k !== active)
    )
  }
  const title = 'Toggle keyframe for ' + name
  return (
    <>
      <NumberField
        label={name}
        min={param.min}
        max={param.max}
        step={param.step ?? 0.01}
        clock={keys.length ? clock : undefined}
        read={() => String(+value().toFixed(5))}
        pause={pause}
        commit={(v) => (keys.length ? set(v, atKey()?.ease) : patch(v, []))}
      />
      <div className="row">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          title={title}
          aria-label={title}
          aria-pressed={!!key}
          onClick={toggle}
        >
          <Diamond data-icon="inline-start" fill={key ? 'currentColor' : 'none'} />
        </Button>
        <select
          aria-label={name + ' interpolation'}
          disabled={!key}
          value={key?.ease ?? 'linear'}
          onFocus={pause}
          onChange={(e) => {
            if (key) set(key.value, e.currentTarget.value as Keyframe['ease'])
          }}
        >
          <option value="linear">Linear</option>
          <option value="smooth">Smooth</option>
          <option value="hold">Hold</option>
        </select>
      </div>
    </>
  )
}

function Inspector({ scene, chapter, editable, locked, change, clock, pause, open }: InspectorProps) {
  const { source } = scene
  return (
    <>
      <Property label="Scene ID" value={scene.id} />
      {chapter ? <Property label="Chapter" value={chapter} /> : null}
      <fieldset disabled={locked}>
        {(['hold', 'travel'] as const).map((key) => {
          const title = key === 'hold' ? 'Hold' : 'Travel'
          const read = () => (scene[key] / 1000).toFixed(3)
          if (!editable) return scene[key] ? <Property key={key} label={title} value={read() + ' s'} /> : null
          return (
            <NumberField
              key={key}
              label={title + ' (s)'}
              read={read}
              min={key === 'hold' ? 0.001 : 0}
              max={3600}
              step={0.001}
              pause={pause}
              commit={(v) => change(scene, { [key]: Math.round(v * 1000) })}
            />
          )
        })}
        {editable
          ? Object.entries(scene.parameters ?? {}).map(([name, param]) => (
              <ParameterControl
                key={name}
                scene={scene}
                name={name}
                param={param}
                clock={clock}
                pause={pause}
                change={change}
              />
            ))
          : null}
      </fieldset>
      <Separator />
      <Property label="Start" value={stamp(scene.ms)} />
      <Property label="End" value={stamp(scene.ms + scene.hold + scene.travel)} />
      {source ? (
        <>
          <Separator />
          <small>Source file</small>
          <Button
            id="source"
            type="button"
            variant="ghost"
            className="box"
            title={source}
            disabled={!open}
            onClick={() => open?.(source)}
          >
            <span className="cropped">{source}</span>
            <ExternalLink data-icon="inline-end" />
          </Button>
        </>
      ) : null}
      {!editable ? <small className="muted">Timing is fixed by the project.</small> : null}
    </>
  )
}

export function editor(
  p: StudioProject,
  stage: Stage,
  player: Transport,
  mix: Mixer,
  redraw: () => void,
  notice: (s: string) => void,
  draft: StudioEdits | undefined,
  recover: () => void
) {
  const undo: StudioEdits[] = [],
    redo: StudioEdits[] = []
  const base = structuredClone(stage.timeline)
  let edits: StudioEdits = {},
    busy = false,
    saving = false,
    saved = false,
    rendering = false
  let selected: StudioScene | undefined, lastChapter: string | undefined
  const panel = createRoot(byId('inspect')),
    clock = playhead()
  let revision = p.revision ?? ''
  const available = !!stage.edit && base.scenes.some((s) => s.editable)
  const mode = command('editMode')
  const dialog = byId<HTMLDialogElement>('unlock')
  // Never put the permission in a share URL, reload snapshot or project data.
  let editSession: string | undefined
  const editing = () => !!editSession
  const dirty = () => !!draft || Object.keys(edits).length > 0
  const error = (e: unknown) => notice(e instanceof Error ? e.message : String(e))
  function sync() {
    const locked = !editing()
    mode.disabled = !available || saving || (locked && busy)
    mode.classList.toggle('editing', !locked)
    mode.querySelector('span')!.textContent = !available ? 'Read only' : locked ? 'Unlock' : 'Lock'
    mode.title = !available ? 'This project is read-only' : locked ? 'Unlock editing' : 'Lock editing'
    mode.setAttribute('aria-label', mode.title)
    if (locked && available) mode.setAttribute('aria-haspopup', 'dialog')
    else mode.removeAttribute('aria-haspopup')
    command('undo').disabled = locked || busy || !undo.length
    command('redo').disabled = locked || busy || !redo.length
    command('save').disabled = locked || busy || !dirty() || !p.editable || rendering
    command('save').classList.toggle('hot', dirty() && !locked)
    command('render').disabled = busy || dirty() || rendering
    byId('live').textContent = saving ? 'Saving…' : dirty() ? 'Unsaved' : p.live ? 'Live' : 'Preview'
    byId('live').classList.toggle('draft', dirty())
    const retimed = base.scenes.some(
      (s) => Object.hasOwn(edits, s.id) && (s.hold !== edits[s.id]!.hold || s.travel !== edits[s.id]!.travel)
    )
    mix.link(!retimed)
    byId('length').textContent = '/ ' + stamp(stage.timeline.duration)
  }
  function refreshMode() {
    sync()
    selected = undefined
    show(player.ms)
    redraw()
  }
  function lock() {
    if (!editSession) return
    if (p.editable) {
      const body = new Blob([JSON.stringify({ editSession })], { type: 'application/json' })
      navigator.sendBeacon(p.token + '/lock', body)
    }
    editSession = undefined
    refreshMode()
  }
  window.addEventListener('pagehide', lock)
  mode.onclick = () => {
    if (editing()) return lock()
    if (!available || busy) return
    player.pause()
    byId('unlockDescription').textContent =
      (draft ? 'Studio will restore your unsaved draft. ' : '') +
      (p.editable
        ? 'Changes stay in this tab until you choose Save. Saving or reloading locks editing again.'
        : 'You can preview edits in this tab. This project does not support saving. Reloading locks editing again.')
    dialog.showModal()
  }
  command('cancelUnlock').onclick = () => dialog.close()
  command('confirmUnlock').onclick = async () => {
    if (!dialog.open || !available || busy || editing()) return
    dialog.close()
    busy = true
    sync()
    try {
      editSession = p.editable
        ? (await request<{ editSession: string }>(p.token + '/unlock', { revision })).editSession
        : 'preview'
    } catch (e) {
      error(e)
    } finally {
      busy = false
      refreshMode()
    }
    if (editing() && draft) {
      const next = draft
      draft = undefined
      if (!(await apply(next, 'restore'))) recover()
    }
  }
  async function apply(next: StudioEdits, action: 'undo' | 'redo' | 'edit' | 'restore' = 'edit') {
    if (!editing() || !stage.edit || busy) return false
    next = structuredClone(next)
    busy = true
    player.pause()
    sync()
    const current = activeAt(stage.timeline.scenes, player.ms)
    try {
      const after = await stage.edit(next)
      if (action === 'undo') {
        undo.pop()
        redo.push(edits)
      } else if (action === 'redo') {
        redo.pop()
        undo.push(edits)
      } else {
        undo.push(edits)
        redo.length = 0
        if (undo.length > 100) undo.shift()
      }
      edits = next
      stage.timeline = after
      const mapped = after.scenes.find((s) => s.id === current?.id)
      const local = player.ms - (current?.ms ?? 0)
      const ms = mapped
        ? mapped.ms + clamp(local, 0, Math.max(0, mapped.hold + mapped.travel - 1))
        : player.ms
      const { start, end, loop } = player.range
      selected = undefined
      redraw()
      player.rangeTo(start, end, loop)
      await player.seek(ms)
      sync()
      if (dirty() && p.audio.length && command('mute').disabled)
        notice('Timing changed. The saved mix is suspended.')
      else if (p.audio.length) notice('')
      return true
    } catch (e) {
      error(e)
      selected = undefined
      show(player.ms)
      return false
    } finally {
      busy = false
      sync()
    }
  }
  function change(scene: StudioScene, values: Partial<Timing>) {
    if (!editing()) return
    const original = base.scenes.find((s) => s.id === scene.id)
    if (!original || !scene.editable) return
    const prior = Object.hasOwn(edits, scene.id) ? edits[scene.id] : undefined
    const entry = { hold: scene.hold, travel: scene.travel, ...prior, ...values }
    if (values.parameters) {
      const parameters = { ...prior?.parameters, ...values.parameters }
      for (const [name, param] of Object.entries(parameters)) {
        const start = original.parameters?.[name]
        const keys = param.keys ?? [],
          initial = start?.keys ?? []
        if (
          start?.value === param.value &&
          keys.length === initial.length &&
          keys.every((k, i) => {
            const old = initial[i]!
            return old.ms === k.ms && old.value === k.value && (old.ease ?? 'linear') === (k.ease ?? 'linear')
          })
        )
          delete parameters[name]
      }
      if (Object.keys(parameters).length) entry.parameters = parameters
      else delete entry.parameters
    }
    const next = { ...edits, [scene.id]: entry }
    if (entry.hold === original.hold && entry.travel === original.travel && !entry.parameters)
      delete next[scene.id]
    void apply(next)
  }
  function open(source: string) {
    request(p.token + '/open', { source }).catch(error)
  }
  function show(ms: number) {
    const scene = activeAt(stage.timeline.scenes, ms)
    const chapter = activeAt(stage.timeline.chapters, ms)
    clock.sample(ms)
    if (selected === scene && lastChapter === chapter?.id) return
    selected = scene
    lastChapter = chapter?.id
    panel.render(
      scene ? (
        <Inspector
          key={scene.id + ':' + editing()}
          scene={scene}
          chapter={chapter?.label}
          editable={!!(scene.editable && stage.edit)}
          locked={!editing()}
          clock={clock}
          pause={player.pause}
          change={change}
          open={scene.source && p.sources.includes(scene.source) ? open : undefined}
        />
      ) : null
    )
  }
  command('undo').onclick = () => {
    if (undo.length) void apply(undo.at(-1)!, 'undo')
  }
  command('redo').onclick = () => {
    if (redo.length) void apply(redo.at(-1)!, 'redo')
  }
  async function save() {
    if (!editing() || !dirty() || busy || rendering || !p.editable) return false
    busy = saving = true
    sync()
    player.pause()
    try {
      const result = await request<{ revision: string }>(p.token + '/save', { edits, revision, editSession })
      revision = p.revision = result.revision
      saved = true
      edits = {}
      undo.length = redo.length = 0
      editSession = undefined
      refreshMode()
      notice('Changes saved. Editing locked.')
      return true
    } catch (e) {
      error(e)
      return false
    } finally {
      busy = saving = false
      sync()
    }
  }
  command('save').onclick = save
  command('render').hidden = !p.canRender
  async function render() {
    if (rendering || dirty() || busy || !p.canRender) return
    const { start, end } = player.range
    if (start === undefined || end === undefined) {
      notice('Set In and Out points first.')
      return
    }
    const frame = (n: number) => Math.ceil((n * p.fps) / 1000 - 1e-8)
    if (frame(end) <= frame(start)) {
      notice('Select at least one frame.')
      return
    }
    rendering = true
    sync()
    player.pause()
    const out = byId('receipt')
    const inspector = byId('inspector')
    inspector.classList.remove('collapsed')
    inspector.classList.add('shown')
    byId('chapters').classList.remove('shown')
    out.hidden = false
    out.textContent = 'Rendering silent preview…'
    out.scrollIntoView({ block: 'nearest' })
    try {
      const { output } = await request<{ output: string }>(p.token + '/render', {
        from: frame(start),
        to: frame(end),
        revision,
      })
      out.textContent = output
      return output
    } catch (e) {
      out.textContent = String(e)
    } finally {
      rendering = false
      sync()
    }
  }
  command('render').onclick = render
  sync()
  return {
    editing,
    apply,
    save,
    render,
    show,
    change,
    dirty,
    get saving() {
      return saving
    },
    get saved() {
      return saved
    },
    get edits() {
      return draft ?? edits
    },
  }
}
