import { expect, test } from 'claude-code/testing'

import { tokenizeShell } from './tokenize'

const LS_MAN = `LS(1)                 General Commands Manual                LS(1)

NAME
       ls - list directory contents

OPTIONS
       -a, --all
              do not ignore entries starting with .

       -l     use a long listing format
`

const block = (source: string, language = 'bash') =>
  ({
    plugin: 'explain-everything',
    component: 'CodeBlock',
    surface: 'terminal',
    props: { language, source, isClosed: true },
  }) as const

test('the tokenizer finds commands, flags, operators and variables', async () => {
  const [line] = tokenizeShell('sudo ls -la ~/x | grep "$HOME" 2>&1', 'bash')
  const keyed = (line ?? []).filter(t => t.key).map(t => `${t.kind}=${t.key}`)
  expect(keyed).toEqual([
    'command=cmd:sudo',
    'command=cmd:ls',
    'flag=flag:ls:-la',
    'arg=syn:~',
    'operator=op:|',
    'command=cmd:grep',
    'string=syn:"',
    'operator=op:2>&1',
  ])
})

test('hover cards come from man; More asks the AI and saves', async ($, on) => {
  on('process.run', (_, e) => {
    const argv = (e as { argv: string[] }).argv
    const isLs = argv[0] === 'man' && argv[3] === 'ls'
    return { value: { exitCode: isLs ? 0 : 1, stdout: isLs ? LS_MAN : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.redact', (_, e) => ({ value: (e as { text: string }).text }))
  on('model.complete', () => ({
    value: {
      isAnswered: true,
      text: JSON.stringify({
        summary: 'Lists every file, including hidden ones, in long format.',
        parts: [
          { token: 'ls', explanation: 'Shows the files in a folder.', general: true },
          { token: '-la', explanation: 'Long list, hidden files too.', general: true },
        ],
      }),
      usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    },
  }))
  const saved: Record<string, unknown> = {}
  on('store.set', (_, e) => {
    const { key, value } = e as { key: string; value: unknown }
    saved[key] = value
    return { value: undefined }
  })

  const ui = await $.ui.mount(block('ls -la'))
  expect((await ui.find({ type: 'Text', text: /list directory contents/ }))?.text).toContain('man')
  expect((await ui.find({ type: 'Text', text: /long listing format/ }))?.text).toContain('-l:')

  // keys are `more<id>`: find the More button by its label
  const more = await ui.find({ type: 'Button', text: 'More' })
  expect(more).toBeTruthy()
  await ui.press({ key: (more as { key: string }).key })

  expect((await ui.find({ type: 'Text', text: /including hidden ones/ }))?.text).toContain('hidden')
  expect((await ui.find({ type: 'Text', text: /Shows the files in a folder/ }))?.text).toContain('AI, saved')
  expect(saved['ai:cmd:ls']).toBe('Shows the files in a folder.')
  expect(saved['ai:flag:ls:-la']).toBe('Long list, hidden files too.')
  await ui.unmount()
})

test('on desktop a Bash row gets in-flow cards (not floating, so never cut off)', async ($, on) => {
  on('process.run', (_, e) => {
    const argv = (e as { argv: string[] }).argv
    const isLs = argv[0] === 'man' && argv[3] === 'ls'
    return { value: { exitCode: isLs ? 0 : 1, stdout: isLs ? LS_MAN : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const ui = await $.ui.mount({
    plugin: 'explain-everything',
    component: 'ToolUse',
    surface: 'desktop',
    props: { tool_use_id: 't1', tool: 'Bash', input: { command: 'ls -la' }, isRunning: false, isErrored: false, isInterrupted: false },
  })
  const card = await ui.find({ type: 'Text', text: /list directory contents/ })
  expect(card?.text).toContain('man')
  const tree = JSON.stringify(await ui.find({ type: 'Box', text: /list directory contents/ }))
  expect(tree.includes('"absolute"')).toBe(false)
  await ui.unmount()
})
