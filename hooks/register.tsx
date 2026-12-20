import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { BlockAI } from '../types'
import { lookupLocal } from './local'
import type { Entry } from './local'
import { EXPLAIN_STYLE } from './style'
import { isShell, tokenizeCode, tokenizeShell } from './tokenize'
import type { Kind, Line, Token } from './tokenize'

const ai = atom({ plugin: 'explain-everything', key: 'ai' } as const, {}, { shape: 'ai-1' })
const blocks = atom({ plugin: 'explain-everything', key: 'blocks' } as const, {}, { shape: 'blocks-1' })
const pending = atom({ plugin: 'explain-everything', key: 'pending' } as const, {})
const open = atom({ plugin: 'explain-everything', key: 'open' } as const, {})
const toolRows = atom({ plugin: 'explain-everything', key: 'toolRows' } as const, true)

const MODEL = 'haiku'

// FNV-1a: a short stable id for a code block, so its AI answer is found again.
function hash(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

const COLORS: Partial<Record<Kind, string>> = {
  command: 'suggestion',
  sub: 'suggestion',
  flag: 'warning',
  operator: 'claude',
  keyword: 'claude',
  variable: 'merged',
  assign: 'merged',
  string: 'success',
  ident: 'suggestion',
}

const LABELS: Partial<Record<Kind, string>> = {
  command: 'command',
  sub: 'subcommand',
  flag: 'flag / option',
  operator: 'shell operator',
  keyword: 'shell keyword',
  variable: 'variable',
  assign: 'sets a variable',
  string: 'quoted text',
  comment: 'comment',
  arg: 'argument',
  ident: 'code',
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

type Known = { local: Record<string, Entry>; ai: Record<string, string>; block?: BlockAI }

// Everything known about one token, AI first (plain language), then local.
function entriesFor(t: Token, k: Known): Entry[] {
  const out: Entry[] = []
  const fromBlock = k.block?.parts[t.text]
  const general = t.key ? k.ai[t.key] : undefined
  if (general) out.push({ text: general, source: 'AI' })
  else if (fromBlock) out.push({ text: fromBlock, source: 'AI' })
  const local = t.key ? k.local[t.key] : undefined
  if (local) out.push(local)
  return out
}

// Ask the model about a whole block; save general parts for reuse.
async function askAI($: EngineInterface, id: string, lang: string, source: string, lines: Line[]) {
  if ((await read($, pending))[id]) return
  await update($, pending, p => ({ ...p, [id]: true }))
  try {
    const code = await $.session.redact(source)
    const tokens = [...new Set(lines.flat().filter(t => t.kind !== 'space' && t.text.trim()).map(t => t.text))].slice(0, 120)
    const prompt = [
      `Explain this ${lang || 'code'} snippet to a learner.`,
      '',
      '```' + lang,
      code,
      '```',
      '',
      'Return JSON: {"summary": string, "parts": [{"token": string, "explanation": string, "general": boolean}]}.',
      '"summary": what the whole snippet does, step by step if it has several steps (max ~6 short sentences).',
      '"parts": one entry per meaningful token, using the token text EXACTLY as in this list:',
      JSON.stringify(tokens),
      'Skip punctuation that needs no explanation.',
      '"general": true when the explanation is true wherever the token appears (a command, a flag of that command, an operator, a language keyword or built-in function); false when it depends on this snippet (a file name, a variable this code made up, a specific value).',
    ].join('\n')

    const r = await $.model.complete({
      model: MODEL,
      system: EXPLAIN_STYLE,
      prompt,
      maxTokens: 4000,
      timeoutMs: 60000,
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['summary', 'parts'],
        properties: {
          summary: { type: 'string' },
          parts: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['token', 'explanation', 'general'],
              properties: {
                token: { type: 'string' },
                explanation: { type: 'string' },
                general: { type: 'boolean' },
              },
            },
          },
        },
      },
    })
    if (!r.isAnswered) {
      $.ui.toast(`Explain: no AI answer (${r.reason})`)
      return
    }
    const json = JSON.parse(r.text.replace(/^```(?:json)?\s*|\s*```$/g, '')) as {
      summary: string
      parts: { token: string; explanation: string; general: boolean }[]
    }

    // token text -> lookup key, from our own tokenization
    const keyOf = new Map<string, string>()
    for (const t of lines.flat()) if (t.key && !keyOf.has(t.text)) keyOf.set(t.text, t.key)

    const general: Record<string, string> = {}
    const block: BlockAI = { summary: json.summary, parts: {} }
    for (const p of json.parts) {
      const key = keyOf.get(p.token)
      if (p.general && key) general[key] = p.explanation
      else block.parts[p.token] = p.explanation
    }

    for (const [k, v] of Object.entries(general)) await $.store.set(`ai:${k}`, v)
    await $.store.set(`block:${id}`, block)
    await update($, ai, a => ({ ...a, ...general }))
    await update($, blocks, b => ({ ...b, [id]: block }))
    await update($, open, o => ({ ...o, [id]: true }))
  } catch (err) {
    $.ui.toast(`Explain: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    await update($, pending, p => {
      const { [id]: _, ...rest } = p
      return rest
    })
  }
}

type Ui = ReturnType<EngineInterface['ui']['resolve']>
type Place = {
  avail: number // columns the code wraps at
  left: number // column of the code's first character inside the card container
  top: number // row of the code's first line inside the card container
  below: number // rows the container holds under the code (footer)
  cols: number // terminal width
  prefix: string
  // Draw cards in the flow (they push what is under them down) instead of
  // floating. For surfaces that cut off anything outside the element, like
  // the desktop app: the line grows to fit the whole card.
  inline?: boolean
}

// Draws lines of tokens, and separately the hover cards for them.
//
// The cards are returned apart so the caller puts them LAST in its tree: a
// positioned box is painted over everything drawn before it, so a card drawn
// at the end covers the code instead of hiding under it. Each card is tied to
// its word by a hover `scope`; hovering the word (or the card) reveals it.
function drawLines(ui: Ui, lines: Line[], known: Known, o: Place): { rows: RenderChildren[]; cards: RenderChildren[] } {
  const { Box, Text } = ui
  const width = Math.max(30, Math.min(64, o.cols - 6))

  // Pass 1: where each token lands (rows wrap like flexWrap does).
  type Spot = { t: Token; li: number; ti: number; row: number; col: number; entries: Entry[] }
  const spots: Spot[] = []
  let row = 0
  lines.forEach((line, li) => {
    let col = 0
    line.forEach((t, ti) => {
      if (t.kind !== 'space' && col > 0 && col + t.text.length > o.avail) {
        row++
        col = 0
      }
      const entries = t.kind === 'space' ? [] : entriesFor(t, known)
      if (entries.length) spots.push({ t, li, ti, row, col, entries })
      col += t.text.length
    })
    row++
  })
  const totalRows = row

  const scopeOf = (li: number, ti: number) => `${o.prefix}-${li}-${ti}`
  const hoverable = new Set(spots.map(s => `${s.li}-${s.ti}`))

  const rows = lines.map((line, li) => (
    <Box key={`${o.prefix}l${li}`} flexDirection="row" flexWrap="wrap">
      {line.length === 0 && <Text> </Text>}
      {line.map((t, ti) => {
        const color = COLORS[t.kind]
        if (t.kind === 'space') return <Text>{t.text}</Text>
        if (!hoverable.has(`${li}-${ti}`)) {
          return t.kind === 'comment' ? <Text dimColor>{t.text}</Text> : <Text color={t.kind === 'ident' ? undefined : color}>{t.text}</Text>
        }
        return (
          <Text color={color} dimColor={t.kind === 'comment'} hover={{ scope: scopeOf(li, ti), inverse: true }}>
            {t.text}
          </Text>
        )
      })}
    </Box>
  ))

  // Pass 2: the cards, placed by the spots.
  const inner = width - 4 // border + padding
  const cards = spots.map(s => {
    const texts = s.entries.map(en => `${clip(en.text, 420)} — ${en.source === 'AI' ? 'AI, saved' : en.source}`)
    const height = 3 + texts.reduce((n, x) => n + Math.ceil(x.length / inner), 0)
    const roomBelow = totalRows - (s.row + 1) + o.below
    const left = Math.max(0, Math.min(o.left + s.col, o.cols - width - 2))
    const scope = scopeOf(s.li, s.ti)
    const card = (place: Record<string, number>) => (
      <Box
        position="absolute"
        {...place}
        width={width}
        display="none"
        hover={{ scope, display: 'flex' }}
        flexDirection="column"
        borderStyle="round"
        borderColor="suggestion"
        backgroundColor="userMessageBackground"
        paddingX={1}
      >
        <Text>
          <Text bold>{clip(s.t.text, 40)}</Text>
          <Text dimColor> · {LABELS[s.t.kind] ?? s.t.kind}</Text>
        </Text>
        {s.entries.map((en, i) => (
          <Text>
            {clip(en.text, 420)}
            <Text dimColor> — {en.source === 'AI' ? 'AI, saved' : en.source}</Text>
          </Text>
        ))}
      </Box>
    )
    if (o.inline) {
      return (
        <Box
          display="none"
          hover={{ scope, display: 'flex' }}
          flexDirection="column"
          borderStyle="round"
          borderColor="suggestion"
          paddingX={1}
        >
          <Text>
            <Text bold>{clip(s.t.text, 40)}</Text>
            <Text dimColor> · {LABELS[s.t.kind] ?? s.t.kind}</Text>
          </Text>
          {s.entries.map(en => (
            <Text>
              {clip(en.text, 420)}
              <Text dimColor> — {en.source === 'AI' ? 'AI, saved' : en.source}</Text>
            </Text>
          ))}
        </Box>
      )
    }
    // Fits under the word inside this block: open downward.
    if (height <= roomBelow) return card({ top: o.top + s.row + 1, left })
    // Otherwise open upward: an invisible box reaching down to the word's row,
    // with the card hanging one row above its bottom edge. (Never 0 rows tall:
    // a box with no height is not drawn, and its card with it.)
    return (
      <Box position="absolute" top={0} left={0} height={o.top + s.row + 1} width={1}>
        {card({ bottom: 1, left })}
      </Box>
    )
  })

  return { rows, cards }
}

export const register: Register = on => {
  // Load what earlier sessions saved into this session's state.
  on('session.start', async ($, e, next) => {
    const saved: Record<string, string> = {}
    const savedBlocks: Record<string, BlockAI> = {}
    for (const key of await $.store.keys()) {
      const v = await $.store.get(key)
      if (key.startsWith('ai:') && typeof v === 'string') saved[key.slice(3)] = v
      else if (key.startsWith('block:') && v && typeof v === 'object') savedBlocks[key.slice(6)] = v as BlockAI
      else if (key === 'toolRows' && typeof v === 'boolean') await update($, toolRows, () => v)
    }
    await update($, ai, () => saved)
    await update($, blocks, () => savedBlocks)

    await $.command.register({
      name: 'explain',
      description: 'Explain-everything: show saved count; "/explain tools" toggles the line under Bash calls',
    })
    return next(e)
  })

  on('command.run', { command: 'explain' }, async ($, e) => {
    if (e.args.trim() === 'tools') {
      const now = !(await read($, toolRows))
      await update($, toolRows, () => now)
      await $.store.set('toolRows', now)
      return { text: `Hoverable line under Bash calls: ${now ? 'on' : 'off'}.` }
    }
    const general = Object.keys(await read($, ai)).length
    const perBlock = Object.keys(await read($, blocks)).length
    return {
      text:
        `Explain-everything: ${general} saved AI explanations of commands/flags/code, ` +
        `${perBlock} explained code blocks.\n` +
        'Hover colored words in code blocks for an explanation; press [More] for an AI one (saved for next time).\n' +
        '"/explain tools" toggles the hoverable line under Bash calls.',
    }
  })

  on('ui.render', { component: 'CodeBlock' }, async ($, e, next) => {
    if (!e.props.isClosed || !e.props.source.trim()) return next(e)
    const lang = e.props.language
    const source = e.props.source.replace(/\n$/, '')
    const shell = isShell(lang)
    const lines = shell ? tokenizeShell(source, lang) : tokenizeCode(source, lang || 'text')
    const id = hash(`${lang}\n${source}`)

    const [aiNow, blocksNow, pendingNow, openNow] = await Promise.all([read($, ai), read($, blocks), read($, pending), read($, open)])
    const block = blocksNow[id]
    const local = shell ? await lookupLocal($, lines) : {}
    const known: Known = { local, ai: aiNow, block }

    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    const cols = e.viewport?.columns ?? 100

    // Code with nothing to hover yet keeps its normal (syntax highlighted) look.
    const anyHover = lines.flat().some(t => t.kind !== 'space' && entriesFor(t, known).length > 0)
    const isPending = !!pendingNow[id]
    const isOpen = !!openNow[id] && !!block
    const footerRows = isOpen ? 3 + Math.ceil(block.summary.length / Math.max(20, cols - 10)) : 1
    const drawn = anyHover
      ? drawLines(ui, lines, known, { avail: cols - 4, left: 2, top: 0, below: footerRows, cols, prefix: `b${id}` })
      : { rows: [], cards: [] }
    const body = anyHover ? (
      <Box flexDirection="column" paddingLeft={2}>
        {drawn.rows}
      </Box>
    ) : (
      await next(e)
    )

    const footer = isPending ? (
      <Text dimColor>  Asking Claude ({MODEL}) to explain this…</Text>
    ) : isOpen ? (
      <Box flexDirection="column" paddingLeft={2} borderStyle="round" borderColor="suggestion" paddingX={1}>
        <Text>{block.summary}</Text>
        <Box gap={1}>
          <Text dimColor>AI explanation, saved — hover words for details</Text>
          <Button key={`hide${id}`} label="Hide" onPress={() => update($, open, o => ({ ...o, [id]: false }))} />
        </Box>
      </Box>
    ) : (
      <Box gap={1} paddingLeft={2}>
        <Text dimColor>{anyHover ? 'Hover colored words to explain them.' : ''}</Text>
        {block ? (
          <Button key={`show${id}`} label="AI explanation (saved)" onPress={() => update($, open, o => ({ ...o, [id]: true }))} />
        ) : (
          <Button key={`more${id}`} label="More" onPress={() => askAI($, id, lang, source, lines)} />
        )}
      </Box>
    )

    return (
      <Box flexDirection="column">
        {body}
        {footer}
        {drawn.cards}
      </Box>
    )
  })

  // A hoverable copy of the command under each Bash call Claude runs.
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const input = e.props.input as { command?: unknown } | undefined
    if (e.props.tool !== 'Bash' || typeof input?.command !== 'string' || !(await read($, toolRows))) return next(e)
    const row = await next(e)
    const command = input.command.split('\n').slice(0, 3).join('\n')
    if (command.length > 600) return row
    const lines = tokenizeShell(command, 'bash')
    const known: Known = { local: await lookupLocal($, lines), ai: await read($, ai) }
    const ui = $.ui.resolve(e)
    const { Box, Text } = ui
    const cols = e.viewport?.columns ?? 100
    // Cards open upward here (below: 0), over the tool row drawn before them.
    const inline = e.surface !== 'terminal'
    const drawn = drawLines(ui, lines, known, { avail: cols - 8, left: 4, top: 0, below: 0, cols, prefix: `u${e.props.tool_use_id}`.slice(0, 50), inline })
    return (
      <Box flexDirection="column">
        {row}
        <Box flexDirection="row" paddingLeft={2}>
          <Text dimColor>ⓘ </Text>
          <Box flexDirection="column">
            {drawn.rows}
            {inline && drawn.cards}
          </Box>
          {!inline && drawn.cards}
        </Box>
      </Box>
    )
  })
}
