// Splits code into tokens that can each carry an explanation.
//
// The shell tokenizer is deliberately "lite": it understands enough of bash
// (commands, flags, pipes, redirects, variables, quotes, comments) to point at
// the right man page, without trying to be a full shell parser.

export type Kind =
  | 'command' // first word of a command: ls, grep, sudo
  | 'sub' // a subcommand: the "commit" in "git commit"
  | 'flag' // -l, --all, -la
  | 'operator' // | && || ; > >> 2>&1 $( ...
  | 'variable' // $HOME ${name} $1 $?
  | 'assign' // NAME=value before a command
  | 'string' // 'quoted' or "quoted"
  | 'comment' // # to end of line
  | 'keyword' // if then fi for do done ...
  | 'arg' // anything else: file names, values
  | 'prompt' // the "$ " at the start of a console line
  | 'ident' // an identifier in non-shell code
  | 'space'

export type Token = {
  text: string
  kind: Kind
  // Where its explanation is looked up / saved: "cmd:ls", "flag:ls:-l", ...
  key?: string
  // For flags and subcommands: the man page they belong to ("git-commit").
  page?: string
}

export type Line = Token[]

const SHELL_LANGS = new Set(['bash', 'sh', 'shell', 'zsh', 'console', 'shellscript', 'shell-session', 'terminal', 'fish'])
export const isShell = (lang: string) => SHELL_LANGS.has(lang)

// Commands whose next word is another command (sudo apt install ...).
const WRAPPERS = new Set(['sudo', 'time', 'nohup', 'exec', 'xargs', 'env', 'watch', 'nice', 'doas', 'command', 'builtin', 'stdbuf', 'timeout'])

// Commands with subcommands that have their own man page (man git-commit).
const MULTI = new Set(['git', 'docker', 'systemctl', 'apt', 'apt-get', 'npm', 'pip', 'pip3', 'cargo', 'gh', 'kubectl', 'snap', 'flatpak', 'ufw', 'nmcli', 'ip', 'journalctl', 'podman', 'dnf', 'yum', 'pacman', 'brew', 'go', 'claude'])

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until', 'case', 'esac', 'function', 'select', '[[', ']]', '!'])

// Longest first, so "2>&1" wins over "2>".
const OPERATORS = ['2>&1', '1>&2', '&>>', '2>>', '>>', '&>', '2>', '<<<', '<<', '||', '&&', '|&', ';;', '$(', '|', '>', '<', ';', '&', '(', ')']
const CMD_STARTERS = new Set(['|', '||', '&&', ';', '&', '$(', '(', '|&', ';;'])

const isWordBreak = (ch: string) => /[\s|&;<>()]/.test(ch)

type ShellState = { expectCmd: boolean; cmd: string | null; page: string | null; positional: number }

const fresh = (): ShellState => ({ expectCmd: true, cmd: null, page: null, positional: 0 })

export function tokenizeShell(source: string, lang: string): Line[] {
  const lines: Line[] = []
  let st = fresh()

  for (const raw of source.split('\n')) {
    const line: Line = []
    let i = 0
    let text = raw

    // "$ ls -la" in a console block: the "$ " is the prompt, not code.
    // A console line without a prompt is output: drawn plain.
    if (lang === 'console' || lang === 'shell-session' || lang === 'terminal') {
      const m = /^(\s*[$#] )/.exec(text)
      if (!m) {
        lines.push(text ? [{ text, kind: 'arg' }] : [])
        continue
      }
      const p = m[1] ?? ''
      line.push({ text: p, kind: 'prompt' })
      i = p.length
      st = fresh()
    }

    while (i < text.length) {
      const rest = text.slice(i)
      const ch = text[i]
      const atWordStart = i === 0 || /\s/.test(text[i - 1] ?? '')

      // whitespace
      const ws = /^\s+/.exec(rest)
      if (ws) {
        line.push({ text: ws[0], kind: 'space' })
        i += ws[0].length
        continue
      }

      // comment
      if (ch === '#' && atWordStart) {
        line.push({ text: rest, kind: 'comment', key: 'syn:#' })
        break
      }

      // line continuation: the command goes on on the next line
      if (rest === '\\') {
        line.push({ text: '\\', kind: 'operator', key: 'op:\\' })
        i += 1
        continue
      }

      // operators
      const op = OPERATORS.find(o => rest.startsWith(o) && (!/^[12]/.test(o) || atWordStart))
      if (op) {
        line.push({ text: op, kind: 'operator', key: `op:${op}` })
        i += op.length
        if (CMD_STARTERS.has(op)) st = fresh()
        continue
      }

      // variables: $NAME ${NAME} $1 $? $@ ...
      const v = /^\$(\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*|[0-9?@#$!*-])/.exec(rest)
      if (v) {
        const name = (v[1] ?? '').replace(/^\{#?([A-Za-z_0-9?@#$!*]+).*\}$/, '$1')
        line.push({ text: v[0], kind: 'variable', key: `var:$${name}` })
        i += v[0].length
        continue
      }

      // quoted strings
      if (ch === "'" || ch === '"' || ch === '`') {
        const end = text.indexOf(ch, i + 1)
        const stop = end === -1 ? text.length : end + 1
        line.push({ text: text.slice(i, stop), kind: 'string', key: `syn:${ch}` })
        i = stop
        if (st.expectCmd) st.expectCmd = false
        continue
      }

      // a word (quotes inside it, as in --name="a b", stay part of it)
      let j = i
      while (j < text.length && !isWordBreak(text[j] ?? ' ')) {
        const q = text[j]
        if ((q === '"' || q === "'") && j > i) {
          const end = text.indexOf(q, j + 1)
          j = end === -1 ? text.length : end + 1
        } else j++
      }
      const word = text.slice(i, j)
      i = j
      line.push(classifyWord(word, st))
    }
    lines.push(line)
    // A line that does not end in "\" or "|" starts a fresh command.
    const last = [...line].reverse().find(t => t.kind !== 'space')
    if (!last || !(last.kind === 'operator' && (last.text === '\\' || CMD_STARTERS.has(last.text)))) st = fresh()
  }
  return lines
}

function classifyWord(word: string, st: ShellState): Token {
  if (st.expectCmd) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      const name = word.slice(0, word.indexOf('='))
      return { text: word, kind: 'assign', key: `var:$${name}` }
    }
    if (KEYWORDS.has(word)) return { text: word, kind: 'keyword', key: `kw:${word}` }
    // A flag right after a wrapper (sudo -u root ...) belongs to the wrapper.
    if (word.startsWith('-') && st.cmd) return flagToken(word, st)

    const name = word.replace(/^.*\//, '') // /usr/bin/ls -> ls
    st.cmd = name
    st.page = name
    st.positional = 0
    st.expectCmd = WRAPPERS.has(name)
    if (word === '[' || word === 'test') return { text: word, kind: 'keyword', key: 'kw:[' }
    return { text: word, kind: 'command', key: `cmd:${name}`, page: name }
  }

  if (KEYWORDS.has(word)) return { text: word, kind: 'keyword', key: `kw:${word}` }
  if (word.startsWith('-') && word.length > 1 && word !== '--') return flagToken(word, st)

  st.positional++
  // "git commit": the first plain word after a multi-command is a subcommand.
  if (st.positional === 1 && st.cmd && MULTI.has(st.cmd) && /^[a-z][a-z0-9-]*$/.test(word)) {
    st.page = `${st.cmd}-${word}`
    return { text: word, kind: 'sub', key: `sub:${st.cmd}:${word}`, page: st.page }
  }
  if (word === '~' || word.startsWith('~/')) return { text: word, kind: 'arg', key: 'syn:~' }
  if (word === '/dev/null') return { text: word, kind: 'arg', key: 'syn:/dev/null' }
  if (word === '.' || word === '..' || word === './' || word === '../') return { text: word, kind: 'arg', key: `syn:${word.replace(/\/$/, '')}` }
  if (/[*?]/.test(word) && !word.includes('=')) return { text: word, kind: 'arg', key: 'syn:glob' }
  return { text: word, kind: 'arg' }
}

function flagToken(word: string, st: ShellState): Token {
  const flag = word.replace(/=.*$/, '') // --color=auto -> --color
  const page = st.page ?? st.cmd ?? ''
  return { text: word, kind: 'flag', key: `flag:${page}:${flag}`, page }
}

// Non-shell code: identifiers become hoverable once an explanation for them
// has been saved (after a "More" press in this or an earlier session).
export function tokenizeCode(source: string, lang: string): Line[] {
  return source.split('\n').map(raw => {
    const line: Line = []
    const re = /([A-Za-z_][A-Za-z0-9_]*)|(\s+)|([^A-Za-z_\s]+)/g
    let m: RegExpExecArray | null
    while ((m = re.exec(raw))) {
      if (m[1]) line.push({ text: m[1], kind: 'ident', key: `code:${lang}:${m[1]}` })
      else if (m[2]) line.push({ text: m[2], kind: 'space' })
      else line.push({ text: m[3] ?? '', kind: 'arg' })
    }
    return line
  })
}
