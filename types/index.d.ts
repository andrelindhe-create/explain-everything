// What the AI said about one code block: an overall summary, plus
// explanations of parts that only make sense in that block (file names, ...).
export type BlockAI = { summary: string; parts: Record<string, string> }

declare module 'claude-code' {
  interface PluginState {
    'explain-everything': {
      // General AI explanations by key ("cmd:ls", "flag:ls:-l", "code:python:len").
      ai: Shaped<Record<string, string>>
      // Per-block AI results by block hash.
      blocks: Shaped<Record<string, BlockAI>>
      // Blocks waiting on an AI answer.
      pending: Record<string, boolean>
      // Blocks whose AI summary is shown.
      open: Record<string, boolean>
      // Whether Bash tool rows get a hoverable line.
      toolRows: boolean
    }
  }
}
