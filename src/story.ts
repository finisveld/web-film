import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { validate, plan, type Film } from './plan.js'

export const storyEditions = ['zh-full', 'en-full', 'zh-short', 'en-short']
export function storyEdition(variant = 'zh-full', editions = storyEditions) {
  if (!editions.includes(variant)) throw Error('Choose one of ' + editions.join(', '))
  const [lang, cut] = variant.split('-')
  return { lang: lang!, cut: cut!, variant }
}
export type Region = { id: string; start: number; end: number; kind: 'text' | 'coordinates' | 'image' }
export interface MeasuredReader {
  source: string
  layout: unknown
  regions: Region[]
}
export interface Story extends Film {
  variant: string
  adapter: string
  inputs: string[]
  shots: NonNullable<Film['shots']>
  viewport: NonNullable<Film['viewport']>
}
const sha = (value: string) => createHash('sha256').update(value).digest('hex')

/** Locate text nodes and vector coordinates only. Markup, CSS and scripts stay shared. */
export function readerRegions(html: string, id: string, first: number, last: number) {
  if (first < 0 || last <= first || last > html.length) throw Error('Invalid reader boundary for ' + id)
  const part = html.slice(first, last)
  if (/<(?:style|script|link|template|iframe)\b/i.test(part))
    throw Error('Region contains executable or shared markup')
  const regions: Region[] = []
  for (const match of part.matchAll(
    />([^<>]+)<|(?:points|d|cx|cy|r)="([0-9EeMmLlHhVvCcSsQqTtAaZz ,.+\-\n]+)"|src="(data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/=]+)"/g
  )) {
    const value = match[1] ?? match[2] ?? match[3]!
    if (!value.trim()) continue
    const start = first + match.index + match[0].indexOf(value)
    regions.push({
      id,
      start,
      end: start + value.length,
      kind: match[1] ? 'text' : match[2] ? 'coordinates' : 'image',
    })
  }
  return regions
}

/** Hash every byte of the portable. Only measured slots and their joins get a narrower scope. */
export function partitionReader(html: string, reader: MeasuredReader) {
  if (sha(html) !== reader.source) throw Error('Reader changed since measurement. Rebuild the story.')
  if (!reader.layout || !reader.regions.length) throw Error('Expected measured layout and reader regions')
  const shared = createHash('sha256')
  const locals = new Map<string, string[]>()
  let cursor = 0
  for (const { id, start, end, kind } of reader.regions) {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < cursor ||
      end <= start ||
      end > html.length
    )
      throw Error('Invalid or overlapping reader regions')
    const text = html.slice(start, end)
    const valid =
      kind === 'text'
        ? html[start - 1] === '>' && html[end] === '<' && !/[<>]/.test(text)
        : kind === 'coordinates'
          ? /^[0-9EeMmLlHhVvCcSsQqTtAaZz ,.+\-\n]+$/.test(text)
          : kind === 'image' && /^data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/=]+$/.test(text)
    if (!valid) throw Error('Invalid reader slot in ' + id)
    shared
      .update(String(start - cursor) + ':')
      .update(html.slice(cursor, start))
      .update(JSON.stringify([id, kind]))
    const values = locals.get(id) ?? []
    values.push(sha(text))
    locals.set(id, values)
    cursor = end
  }
  shared.update(html.slice(cursor))
  return { shell: shared.digest('hex'), locals }
}

export function defineStory(
  story: Story,
  measure?: { root: string; layout: unknown; regions: Region[] }
): Film {
  const { variant, editions = storyEditions, ...base } = story
  storyEdition(variant, editions)
  const film: Film = { ...base, editions, name: (base.name ?? 'story') + '-' + variant, backend: 'browser' }
  if (
    !film.shots?.length ||
    film.shots[0]!.start !== 0 ||
    film.shots.at(-1)!.end !== film.frameCount ||
    film.shots.some((s, i, a) => i > 0 && s.start !== a[i - 1]!.end)
  )
    throw Error('Story chapters must cover the edition')
  if (measure) {
    const { layout, regions, root } = measure
    const html = readFileSync(resolve(root, film.entry), 'utf8')
    const ids = new Set(film.shots.map((s) => s.id))
    if (regions.some((r) => !ids.has(r.id))) throw Error('A reader region needs a named chapter')
    film.reader = { layout, regions: regions.slice().sort((a, b) => a.start - b.start), source: sha(html) }
    partitionReader(html, film.reader)
  }
  validate(film)
  return film
}

/** Keep a replacement opening on its own clock and import the untouched body from its reader. */
export function spliceStory(film: Film, reference: Film, first: string): Film {
  const start = film.shots?.find((s) => s.id === first)?.start
  const from = reference.shots?.find((s) => s.id === first)?.start
  if (start === undefined || from === undefined) throw Error('Missing splice chapter ' + first)
  const result = { ...film, tail: { start, from, reference } }
  validate(result)
  return result
}

/** Cheap schedule parity for all editions, without starting the capture backend. */
export function checkPartitions(film: Film, seconds = 2) {
  const full = plan(film, {}, seconds)
  let cursor = 0,
    unique = 0
  for (const { id } of film.shots ?? []) {
    const shot = plan(film, { shot: id }, seconds)
    for (const b of shot.blocks) {
      if (JSON.stringify(full.blocks[cursor++]) !== JSON.stringify(b))
        throw Error('Partition mismatch at ' + id)
    }
    unique += shot.uniqueFrames
  }
  if (unique !== full.uniqueFrames || cursor !== full.blocks.length) throw Error('Missing master blocks')
  return {
    shots: film.shots?.length,
    blocks: cursor,
    uniqueFrames: unique,
    outputFrames: full.outputFrames,
    repeatedFrames: full.repeatedFrames,
  }
}
