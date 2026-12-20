// How the AI ("More") explanations should be written.
//
// This text is sent to the model every time you press More. It decides the
// tone, length and level of every explanation that gets saved, so tune it to
// you: your level, your language, what you find confusing.
//
// TODO(you): rewrite EXPLAIN_STYLE in your own words (5-10 lines).
//   Things worth deciding:
//   - Language: English, Swedish, or both (e.g. Swedish text, English terms)?
//   - Length: one short sentence per part, or a little more with an example?
//   - Level: assume no prior knowledge, or skip the very basics you know now?
//   - Should it warn about risky things (rm -rf, sudo, > overwriting files)?
export const EXPLAIN_STYLE = `
The reader is learning Linux and programming and knows the basics only.
Write in plain, friendly English. Avoid jargon; when a technical term is
unavoidable, explain it in a few words.
Keep each part's explanation to one or two short sentences.
When a part is risky (deletes data, needs sudo, overwrites a file), say so.
`.trim()
