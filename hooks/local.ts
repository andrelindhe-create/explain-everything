// Explanations that come from this computer alone: man pages, bash's `help`
// for builtins (cd, export ...), and the built-in dictionary.
import type { EngineInterface } from 'claude-code'

import { DICTIONARY } from './dictionary'
import type { Line, Token } from './tokenize'

export type Source = 'man' | 'help' | 'built-in' | 'AI'
export type Entry = { text: string; source: Source }

type Option = { names: string[]; text: string }
type Page = { summary: string; options: Option[]; source: Source }

// Parsed pages, kept for the life of the module (a reload starts it over;
// parsing again is cheap). null = no page for that name.
const pages = new Map<string, Promise<Page | null>>()

const clean = (s: string) =>
  s
    .replace(/.\x08/g, '') // overstrike bold/underline from man
    .replace(/\x1b\[[0-9;]*m/g, '') // stray color codes
    .replace(/[\u2010\u2011\u2212]/g, '-') // typographic hyphens -> "-"

async function run($: EngineInterface, argv: string[]): Promise<string> {
  try {
    const r = await $.process.run(argv, {
      env: { MANWIDTH: '100', MAN_KEEP_FORMATTING: '', MANPAGER: 'cat', PAGER: 'cat' },
      timeoutMs: 5000,
    })
    return r.exitCode === 0 ? clean(r.stdout) : ''
  } catch {
    return ''
  }
}

// Joins wrapped man lines: "ex-" + "amine" -> "examine", extra spaces collapsed.
function join(parts: string[]): string {
  return parts
    .join('\n')
    .replace(/([a-z])-\n(?=[a-z])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

export function parseMan(text: string): Page | null {
  const lines = text.split('\n')
  const nameAt = lines.findIndex(l => /^NAME\s*$/.test(l))
  if (nameAt === -1) return null
  const nameLines: string[] = []
  for (let j = nameAt + 1; j < lines.length && (lines[j] ?? '').trim(); j++) nameLines.push((lines[j] ?? '').trim())
  const summary = join(nameLines).replace(/^.*?\s[-—–]\s/, '')

  const options: Option[] = []
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s{3,})(-{1,2}[A-Za-z0-9?#@].*)$/.exec(lines[i] ?? '')
    if (!m) continue
    const indent = (m[1] ?? '').length
    // "-C     Display the files in columns."  -> spec + text on one line
    const [spec = '', inline] = (m[2] ?? '').split(/\s{2,}(?=\S)/, 2)
    const names = [...spec.matchAll(/(?:^|[\s,|[])(--?[A-Za-z0-9?#@][\w-]*)/g)].map(n => n[1] ?? '')
    if (!names.length) continue
    const body: string[] = inline ? [inline.trim()] : []
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j] ?? ''
      if (!l.trim()) {
        if (body.length) break
        continue
      }
      const lead = l.length - l.trimStart().length
      if (lead <= indent) break
      body.push(l.trim())
    }
    if (body.length) options.push({ names, text: join(body) })
  }
  return { summary, options, source: 'man' }
}

// bash `help cd` style: "cd: cd [-L|[-P [-e]] [-@]] [dir]\n    Change ...\n    Options:\n      -L\tforce ..."
export function parseHelp(name: string, text: string): Page | null {
  if (!text.trim()) return null
  const lines = text.split('\n')
  const summary = (lines[1] ?? '').trim()
  const options: Option[] = []
  for (const l of lines) {
    const m = /^\s+(-[A-Za-z@])\s+(.+)$/.exec(l)
    if (m) options.push({ names: [m[1] ?? ''], text: (m[2] ?? '').trim() })
  }
  return summary ? { summary: summary || name, options, source: 'help' } : null
}

function page($: EngineInterface, name: string): Promise<Page | null> {
  if (!/^[A-Za-z0-9_.+-]+$/.test(name)) return Promise.resolve(null)
  let p = pages.get(name)
  if (!p) {
    p = (async () => {
      const man = parseMan(await run($, ['man', '-P', 'cat', name]))
      if (man) return man
      return parseHelp(name, await run($, ['bash', '-c', 'help "$1"', 'help', name]))
    })()
    pages.set(name, p)
  }
  return p
}

function findOption(pg: Page, flag: string): string | undefined {
  return pg.options.find(o => o.names.includes(flag))?.text
}

async function lookupFlag($: EngineInterface, t: Token): Promise<Entry | undefined> {
  const name = t.page ?? ''
  const flag = t.text.replace(/=.*$/, '')
  // Try the subcommand's page (git-commit), then the main command's (git).
  const candidates = [name, name.split('-')[0] ?? ''].filter((v, i, a) => v && a.indexOf(v) === i)
  for (const c of candidates) {
    const pg = await page($, c)
    if (!pg) continue
    const exact = findOption(pg, flag)
    if (exact) return { text: exact, source: pg.source }
    // "-la" = "-l" + "-a"
    if (/^-[A-Za-z0-9]{2,}$/.test(flag)) {
      const parts = flag
        .slice(1)
        .split('')
        .map(ch => {
          const txt = findOption(pg, `-${ch}`)
          return txt ? `-${ch}: ${txt}` : undefined
        })
      if (parts.every(Boolean)) return { text: `Combined flags.\n${parts.join('\n')}`, source: pg.source }
    }
  }
  return undefined
}

// Looks up every key in the lines that has no explanation yet in `known`.
export async function lookupLocal($: EngineInterface, lines: Line[]): Promise<Record<string, Entry>> {
  const out: Record<string, Entry> = {}
  const jobs: Promise<void>[] = []
  const seen = new Set<string>()

  for (const t of lines.flat()) {
    if (!t.key || seen.has(t.key)) continue
    seen.add(t.key)
    const key = t.key

    const fixed = DICTIONARY[key]
    if (fixed) {
      out[key] = { text: fixed, source: 'built-in' }
      continue
    }
    if (t.kind === 'command' || t.kind === 'sub') {
      jobs.push(
        page($, t.page ?? t.text).then(pg => {
          if (pg?.summary) out[key] = { text: pg.summary, source: pg.source }
        }),
      )
    } else if (t.kind === 'flag') {
      jobs.push(
        lookupFlag($, t).then(e => {
          if (e) out[key] = e
        }),
      )
    }
  }
  await Promise.all(jobs)
  return out
}
