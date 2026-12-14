/**
 * sajilo-vault.ts - the memory layer of the Sajilo harness.
 *
 * The harness forgets. Every session starts from the same prompt and nothing
 * else: what happened last night, which project is stalled, what the decision
 * was - all of it lives in a transcript the next session never reads.
 *
 * This plugin points the harness at an Obsidian vault - which is only a folder
 * of markdown - and gives it three things:
 *
 *   tools    vault_search / vault_note / vault_log. Find a note, read it,
 *            append to it. Plain filesystem work, so Obsidian does not need to
 *            be running and the harness's isolated HOME is not a problem.
 *   context  one system block per session, built from the frontmatter of
 *            Projects/*.md: name, status, next action. The session opens
 *            already knowing what exists.
 *   nothing else. No embeddings, no summarising, no auto-handoff. Notes rot
 *            when a plugin writes them behind your back; this one writes only
 *            when the model calls vault_log.
 *
 * Retrieval is literal (grep + frontmatter), not semantic. That is deliberate:
 * a wrong "relevant" note is worse than no note, and the vault is small enough
 * that "search for the words you remember" works.
 *
 * Vault resolution, first hit wins:
 *   1. SAJILO_VAULT
 *   2. $SAJILO_ROOT/state/vault.txt      (one line, the vault path)
 *   3. $USERPROFILE/Downloads/Obsidian   (this machine's layout)
 *   4. $USERPROFILE/Obsidian, $USERPROFILE/Documents/Obsidian
 * A missing vault is not an error: the plugin loads, registers nothing, and the
 * harness runs exactly as it did before. Disable with SAJILO_VAULT_ENABLED=0.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { basename, join, relative, sep } from "node:path"

// --------------------------------------------------------------- the vault

/**
 * Directories never worth walking. .obsidian-skills is the upstream skills
 * clone (~thousands of markdown files) and would drown every search; the agent
 * config dirs are not notes either.
 */
const SKIP_DIRS = new Set([
  ".git",
  ".obsidian",
  ".obsidian-skills",
  ".opencode",
  ".claude",
  ".agents",
  ".trash",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
])

export type FrontmatterValue = string | string[]
export type Frontmatter = Record<string, FrontmatterValue>

export interface Note {
  /** absolute path on disk */
  path: string
  /** vault-relative path with forward slashes, e.g. "Projects/Tarka.md" */
  rel: string
  title: string
  data: Frontmatter
  body: string
  /** the whole file, BOM stripped */
  text: string
  mtime: number
}

function str(v: FrontmatterValue | undefined): string {
  if (v === undefined) return ""
  return Array.isArray(v) ? v.join(", ") : v
}

function clean(raw: string): string {
  const s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1)
  }
  return s
}

/**
 * Parse the YAML subset Obsidian actually uses in frontmatter: scalar keys,
 * inline "[a, b]" arrays and "- item" block lists. Anything richer is left as
 * text; a note that fails to parse still parses as a note.
 */
export function parseFrontmatter(text: string): { data: Frontmatter; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!m) return { data: {}, body: text }
  const data: Frontmatter = {}
  let key = ""
  for (const raw of m[1].split(/\r?\n/)) {
    if (!raw.trim() || raw.trimStart().startsWith("#")) continue
    const item = /^\s+-\s*(.*)$/.exec(raw)
    if (item && key) {
      const v = clean(item[1])
      if (!v) continue
      const prev = data[key]
      if (Array.isArray(prev)) prev.push(v)
      else data[key] = prev ? [prev, v] : [v]
      continue
    }
    const kv = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(raw)
    if (!kv) continue
    key = kv[1]
    const rest = kv[2].trim()
    if (!rest) {
      data[key] = ""
      continue
    }
    const inline = /^\[(.*)\]$/.exec(rest)
    data[key] = inline
      ? inline[1]
          .split(",")
          .map((s) => clean(s))
          .filter(Boolean)
      : clean(rest)
  }
  // A key that never got a value was the header of a block list that was
  // empty, or a key the user left blank. Neither is an error.
  for (const [k, v] of Object.entries(data)) if (v === "") delete data[k]
  return { data, body: text.slice(m[0].length) }
}

export function readNote(path: string, root: string): Note {
  let text = ""
  let mtime = 0
  try {
    mtime = statSync(path).mtimeMs
    text = readFileSync(path, "utf8")
  } catch {
    // unreadable note: keep it empty rather than losing the whole listing
  }
  // A BOM survives in plenty of Windows-written notes and would hide the
  // frontmatter's opening "---" from the regex above.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const { data, body } = parseFrontmatter(text)
  const h1 = /^#[ \t]+(.+)$/m.exec(body)
  const title =
    str(data.title) || (h1 ? h1[1].trim() : basename(path).replace(/\.md$/i, ""))
  return {
    path,
    rel: relative(root, path).split(sep).join("/"),
    title,
    data,
    body,
    text,
    mtime,
  }
}

/** Every markdown note in the vault, dot-dirs and agent dirs excluded. */
export function collectNotes(root: string, max = 3000): Note[] {
  const out: Note[] = []
  const walk = (dir: string, depth: number) => {
    if (out.length >= max || depth > 12) return
    let entries: ReturnType<typeof readdirSync>
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= max) return
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(full, depth + 1)
        continue
      }
      if (!entry.name.toLowerCase().endsWith(".md")) continue
      out.push(readNote(full, root))
    }
  }
  walk(root, 0)
  return out
}

export function tagsOf(note: Note): string[] {
  const raw = note.data.tags
  const list = Array.isArray(raw) ? raw : raw ? String(raw).split(/[,\s]+/) : []
  return list
    .map((t) => t.replace(/^#/, "").trim().toLowerCase())
    .filter(Boolean)
}

// ------------------------------------------------------------------ search

export interface SearchOptions {
  query?: string
  tag?: string
  limit?: number
}

export interface Hit {
  note: Note
  score: number
  snippet: string[]
}

export function searchNotes(notes: Note[], options: SearchOptions = {}): Hit[] {
  const query = (options.query ?? "").trim().toLowerCase()
  const tag = (options.tag ?? "").trim().replace(/^#/, "").toLowerCase()
  const limit = Math.max(1, Math.min(options.limit ?? 8, 40))
  const hits: Hit[] = []

  for (const note of notes) {
    if (tag && !tagsOf(note).includes(tag)) continue
    if (!query) {
      // No query: "what is there", newest first.
      hits.push({ note, score: note.mtime, snippet: [] })
      continue
    }
    let score = 0
    if (note.title.toLowerCase().includes(query)) score += 40
    if (note.rel.toLowerCase().includes(query)) score += 20
    const frontmatter = Object.entries(note.data)
      .map(([k, v]) => `${k}: ${str(v)}`)
      .join(" ")
      .toLowerCase()
    if (frontmatter.includes(query)) score += 12
    const snippet: string[] = []
    for (const line of note.body.split(/\r?\n/)) {
      if (!line.toLowerCase().includes(query)) continue
      const trimmed = line.trim()
      if (!trimmed) continue
      snippet.push(trimmed.slice(0, 160))
      if (snippet.length >= 3) break
    }
    if (snippet.length) score += 6 + snippet.length
    if (score === 0) continue
    hits.push({ note, score, snippet })
  }

  hits.sort((a, b) => b.score - a.score || b.note.mtime - a.note.mtime)
  return hits.slice(0, limit)
}

const META_KEYS = ["status", "next", "next_action", "updated", "repo", "tags"]

export function formatHits(hits: Hit[]): string {
  if (!hits.length) return "No notes matched. Try fewer or different words, or no query to list the vault."
  return hits
    .map((hit) => {
      const meta = META_KEYS.map((key) => {
        const value = str(hit.note.data[key])
        return value ? `${key}: ${value}` : ""
      })
        .filter(Boolean)
        .join(" | ")
      const head = `- ${hit.note.rel} - ${hit.note.title}${meta ? `  (${meta})` : ""}`
      const lines = hit.snippet.map((s) => `    ${s}`)
      return [head, ...lines].join("\n")
    })
    .join("\n")
}

// ------------------------------------------------------------- note lookup

export interface Resolve {
  note?: Note
  candidates: Note[]
}

/**
 * Resolve a reference the way a person would say it: "Tarka", "Projects/Tarka",
 * "projects/tarka.md", or the note's title. One match wins; several are
 * returned as candidates so the model can pick instead of guessing.
 */
export function resolveNote(notes: Note[], ref: string): Resolve {
  const want = ref
    .trim()
    .replace(/\\/g, "/")
    .replace(/\.md$/i, "")
    .toLowerCase()
  if (!want) return { candidates: [] }

  const tiers: Note[][] = [
    notes.filter((n) => n.rel.replace(/\.md$/i, "").toLowerCase() === want),
    notes.filter((n) => n.rel.toLowerCase().endsWith(`/${want}`)),
    notes.filter((n) => basename(n.rel).replace(/\.md$/i, "").toLowerCase() === want),
    notes.filter((n) => n.title.toLowerCase() === want),
  ]
  for (const tier of tiers) {
    if (tier.length === 1) return { note: tier[0], candidates: tier }
    if (tier.length > 1) return { candidates: tier.slice(0, 8) }
  }
  const loose = notes.filter(
    (n) => n.rel.toLowerCase().includes(want) || n.title.toLowerCase().includes(want),
  )
  if (loose.length === 1) return { note: loose[0], candidates: loose }
  return { candidates: loose.slice(0, 8) }
}

export function formatCandidates(candidates: Note[]): string {
  if (!candidates.length) return "No note matched that name."
  return (
    "More than one note matched. Ask for one of these paths:\n" +
    candidates.map((n) => `- ${n.rel} - ${n.title}`).join("\n")
  )
}

// -------------------------------------------------------------------- write

const pad = (n: number) => String(n).padStart(2, "0")

export function isoDay(at: Date): string {
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
}

export function clock(at: Date): string {
  return `${pad(at.getHours())}:${pad(at.getMinutes())}`
}

function appendBlock(path: string, block: string) {
  let prefix = ""
  try {
    const current = readFileSync(path, "utf8")
    if (current && !current.endsWith("\n")) prefix = "\n"
  } catch {
    // new file: append to nothing is fine
  }
  appendFileSync(path, prefix + block, "utf8")
}

/**
 * One line for the daily note: the first line of the entry, cut at a word
 * boundary so a long entry does not end mid-word.
 */
function oneLine(line: string, max = 160): string {
  const text = line.trim()
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const space = cut.lastIndexOf(" ")
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}...`
}

/**
 * The whole entry as one markdown bullet: every non-empty line, the rest
 * indented so it stays inside the list item. Used when the daily note is the
 * only place the entry is written, and there is nothing to point at.
 */
function bulletText(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n  ")
}

/** Today's daily note, and whether the vault's convention says to create it. */
export function dailyFile(root: string, day: string): { path: string; exists: boolean } {
  const atRoot = join(root, `${day}.md`)
  if (existsSync(atRoot)) return { path: atRoot, exists: true }
  const inFolder = join(root, "Daily", `${day}.md`)
  if (existsSync(inFolder)) return { path: inFolder, exists: true }
  let rootConvention = false
  try {
    rootConvention = readdirSync(root).some((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name))
  } catch {
    // unreadable vault: no convention to follow
  }
  if (rootConvention) return { path: atRoot, exists: false }
  if (existsSync(join(root, "Daily"))) return { path: inFolder, exists: false }
  return { path: "", exists: false }
}

export interface LogOptions {
  text: string
  project?: string
  at?: Date
}

export interface LogResult {
  project?: string
  created: boolean
  daily?: string
  wrote: string[]
}

function safeFileName(name: string): string {
  return (
    name
      .replace(/[\\/:*?"<>|]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      // A leading dot would make ".." survive as a name fragment, and "."
      // prefixed files are hidden in Obsidian anyway.
      .replace(/^[.\s]+/, "") || "Inbox"
  )
}

/**
 * Append a log entry. The project note is the durable record; the daily note
 * gets a one-line pointer so the user can read their day without opening every
 * project. Nothing is rewritten - the log is append-only, which is what makes
 * it safe to run from an agent.
 */
export function appendLog(root: string, options: LogOptions): LogResult {
  const text = options.text.trim()
  if (!text) throw new Error("nothing to log")
  const at = options.at ?? new Date()
  const day = isoDay(at)
  const stamp = `${day} ${clock(at)}`
  const wrote: string[] = []
  const result: LogResult = { created: false, wrote }

  let projectLabel = ""
  if (options.project && options.project.trim()) {
    const name = safeFileName(options.project)
    const base = name.replace(/\.md$/i, "")
    const dir = join(root, "Projects")
    const path = join(dir, `${base}.md`)
    if (!existsSync(path)) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        path,
        `---\nstatus: active\ncreated: ${day}\nupdated: ${day}\n---\n\n# ${base}\n\n## Log\n`,
        "utf8",
      )
      result.created = true
    } else {
      // Bump "updated:" so the index sorts by real activity.
      const current = readFileSync(path, "utf8")
      const next = /^updated:.*$/m.test(current)
        ? current.replace(/^updated:.*$/m, `updated: ${day}`)
        : current
      if (next !== current) writeFileSync(path, next, "utf8")
    }
    appendBlock(path, `\n### ${stamp}\n\n${text}\n`)
    result.project = path
    wrote.push(path)
    projectLabel = ` #${base.replace(/\s+/g, "")}`
  }

  const daily = dailyFile(root, day)
  if (daily.path) {
    // The project note is the record and holds the entry in full, so the daily
    // note only needs a one-line pointer at it. With no project note there is
    // nowhere else the entry is written: the daily note IS the record, so it
    // keeps every line. Cutting it to the first line used to drop the rest of
    // the entry while still reporting success.
    const first = oneLine(text.split(/\r?\n/).find((line) => line.trim()) ?? "")
    const body = result.project ? first : bulletText(text)
    appendBlock(daily.path, `\n- **${clock(at)}** ${body}${projectLabel}\n`)
    result.daily = daily.path
    wrote.push(daily.path)
  }

  return result
}

// ------------------------------------------------------------------- index

export interface ProjectRow {
  name: string
  rel: string
  status: string
  next: string
  updated: string
}

/** Top-level Projects/*.md notes, the only thing the session context reads. */
export function projectIndex(notes: Note[]): ProjectRow[] {
  const rows: ProjectRow[] = []
  for (const note of notes) {
    const parts = note.rel.split("/")
    if (parts.length !== 2 || parts[0] !== "Projects") continue
    rows.push({
      name: note.title,
      rel: note.rel,
      status: str(note.data.status),
      next: str(note.data.next) || str(note.data.nextAction),
      updated: str(note.data.updated),
    })
  }
  rows.sort((a, b) => (b.updated || "").localeCompare(a.updated || "") || a.name.localeCompare(b.name))
  return rows
}

/**
 * The block injected once per session. Kept under ~2000 characters on purpose:
 * it is billed on every request of the session, and an index longer than this
 * means the vault needs a status field, not a bigger prompt. Ten projects is
 * the newest ten by "updated"; the rest stay reachable through vault_search.
 */
export function contextBlock(root: string, notes: Note[]): string {
  const rows = projectIndex(notes)
  const lines = [
    "# Vault memory",
    `The user keeps a markdown vault at ${root} (they read it in Obsidian). It is the durable memory across sessions - this conversation will not be remembered, that vault will.`,
    "",
  ]
  if (rows.length) {
    lines.push("Projects on file:")
    for (const row of rows.slice(0, 10)) {
      const bits = [
        row.status && `status ${row.status}`,
        row.next && `next: ${row.next}`,
        row.updated && `touched ${row.updated}`,
      ]
        .filter(Boolean)
        .join(" | ")
      lines.push(`- ${row.name} (${row.rel})${bits ? ` - ${bits}` : ""}`)
    }
  } else {
    lines.push("No project notes yet (the convention is Projects/<Name>.md with status/next in frontmatter).")
  }
  lines.push(
    "",
    "Vault tools:",
    "- vault_search {query?, tag?, limit?} - find notes; call it before asking the user to repeat past context",
    "- vault_note {note} - read one note in full (path, name or title)",
    "- vault_log {text, project?} - append what you did to Projects/<project>.md and to today's daily note",
    "",
    "Read the project note before starting work on it, and log a 3-5 line result before you finish.",
  )
  const text = lines.join("\n")
  return text.length > 2000 ? `${text.slice(0, 1980)}\n...` : text
}

// ------------------------------------------------------------------- tools

type Input = Record<string, unknown>

interface ToolContext {
  signal?: AbortSignal
}

const NAMESPACE = { namespace: "vault", codemode: true }

export function buildTools(root: string) {
  return [
    {
      name: "search",
      description:
        "Search the user's Obsidian vault, which is the durable memory across sessions: project notes, decisions, past work. Returns matching notes with their frontmatter status and the matching lines. Use it before asking the user to repeat context from an earlier session.",
      input: {
        type: "object",
        properties: {
          query: { type: "string", description: "words to look for in titles, frontmatter and note bodies" },
          tag: { type: "string", description: "only notes carrying this tag, without the #" },
          limit: { type: "integer", minimum: 1, maximum: 40, description: "how many hits, default 8" },
        },
        required: [],
        additionalProperties: false,
      },
      options: NAMESPACE,
      execute: async (input: Input) => {
        const notes = collectNotes(root)
        const hits = searchNotes(notes, {
          query: typeof input.query === "string" ? input.query : "",
          tag: typeof input.tag === "string" ? input.tag : "",
          limit: typeof input.limit === "number" ? input.limit : undefined,
        })
        return { content: formatHits(hits) }
      },
    },
    {
      name: "note",
      description:
        "Read one note from the user's Obsidian vault in full. Accepts a vault path (Projects/Tarka.md), a file name (Tarka) or the note's title.",
      input: {
        type: "object",
        properties: {
          note: { type: "string", description: "vault path, file name or title of the note" },
        },
        required: ["note"],
        additionalProperties: false,
      },
      options: NAMESPACE,
      execute: async (input: Input) => {
        const ref = typeof input.note === "string" ? input.note : ""
        const resolved = resolveNote(collectNotes(root), ref)
        if (!resolved.note) return { content: formatCandidates(resolved.candidates) }
        const note = resolved.note
        const head = `${note.rel} (title: ${note.title}, modified ${new Date(note.mtime).toISOString().slice(0, 10)})`
        const body = note.text.length > 12000 ? `${note.text.slice(0, 12000)}\n... (truncated)` : note.text
        return { content: `${head}\n\n${body}` }
      },
    },
    {
      name: "log",
      description:
        "Append a short log entry to the user's vault: the project note (Projects/<project>.md, created if missing) and today's daily note. Use it at the end of a session or a milestone, with what changed, what broke and what is left. Append-only; it never rewrites existing text.",
      input: {
        type: "object",
        properties: {
          text: { type: "string", description: "the entry, 1-5 lines: what changed, what broke, what is next" },
          project: { type: "string", description: "project note name, e.g. SajiloHarness. Omit for a daily-only entry." },
        },
        required: ["text"],
        additionalProperties: false,
      },
      options: NAMESPACE,
      execute: async (input: Input) => {
        const text = typeof input.text === "string" ? input.text : ""
        if (!text.trim()) return { content: "Nothing to log: text was empty." }
        const result = appendLog(root, {
          text,
          project: typeof input.project === "string" ? input.project : undefined,
        })
        const parts = [`Logged to ${result.wrote.map((p) => relative(root, p).split(sep).join("/")).join(" and ")}.`]
        if (result.created) parts.push("Created the project note.")
        if (!result.daily) parts.push("No daily note in this vault yet, so only the project note was written.")
        return { content: parts.join(" ") }
      },
    },
  ]
}

// ---------------------------------------------------------------- resolver

export function vaultRoot(): string | null {
  const candidates: string[] = []
  const envRoot = process.env.SAJILO_VAULT?.trim()
  if (envRoot) candidates.push(envRoot)

  const sajiloRoot = (process.env.SAJILO_ROOT ?? "").trim()
  if (sajiloRoot) {
    const pointer = join(sajiloRoot, "state", "vault.txt")
    try {
      const value = readFileSync(pointer, "utf8").trim()
      if (value) candidates.push(value)
    } catch {
      // no pointer file: fall through to the well-known locations
    }
  }

  const profile = (process.env.USERPROFILE ?? process.env.HOME ?? "").trim()
  if (profile) {
    candidates.push(
      join(profile, "Downloads", "Obsidian"),
      join(profile, "Obsidian"),
      join(profile, "Documents", "Obsidian"),
    )
  }

  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isDirectory()) continue
      // A vault has an .obsidian folder, or at least one markdown note.
      if (existsSync(join(candidate, ".obsidian")) || collectNotes(candidate, 1).length > 0) {
        return candidate
      }
    } catch {
      continue
    }
  }
  return null
}

// -------------------------------------------------------------- auto-capture

/**
 * Sessions end and the transcript is gone. `session.idle` is the moment the
 * agent stopped working, so that is when this plugin writes a compact digest
 * into Sessions/YYYY-MM-DD.md: how many messages the turn took, which files
 * were touched, and the last thing the assistant said.
 *
 * The digest is raw material, not truth. It never writes into a project note:
 * those stay curated by vault_log, so an auto-written line can never overwrite
 * or dilute a decision. Searching the vault finds the digest, and the digest
 * points at the session id for the full transcript.
 *
 * Everything here reads the transcript defensively: the message shape is the
 * runtime's, not ours, so a change there degrades to "nothing captured" rather
 * than breaking the session.
 */

const PATH_RE = /(?:[A-Za-z]:\\[^\s"'`<>|]+|(?:plugin|test|src|app|scripts|docs)\/[\w./-]+\.[A-Za-z0-9]+)/g

function collectText(value: unknown, out: { text: string[]; files: Set<string> }, depth = 0): void {
  if (depth > 6 || value === null || value === undefined) return
  if (typeof value === "string") {
    out.text.push(value)
    for (const hit of value.matchAll(PATH_RE)) out.files.add(hit[0].replace(/\\/g, "/"))
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out, depth + 1)
    return
  }
  if (typeof value !== "object") return
  const record = value as Record<string, unknown>
  // tool arguments are where the touched files live
  for (const key of ["path", "file", "filePath", "filepath", "filename", "command", "argument"]) {
    const candidate = record[key]
    if (typeof candidate === "string") {
      for (const hit of candidate.matchAll(PATH_RE)) out.files.add(hit[0].replace(/\\/g, "/"))
    }
  }
  if (typeof record.text === "string") {
    out.text.push(record.text)
    for (const hit of record.text.matchAll(PATH_RE)) out.files.add(hit[0].replace(/\\/g, "/"))
    return
  }
  for (const key of ["content", "parts", "value"]) {
    if (key in record) collectText(record[key], out, depth + 1)
  }
}

export interface Digest {
  messages: number
  files: string[]
  last: string
}

const oneLineText = (text: string, max = 220) => {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 3).trimEnd()}...`
}

/** Turn a transcript into a digest, or null when there is nothing worth keeping. */
export function digestMessages(messages: unknown[]): Digest | null {
  if (!Array.isArray(messages) || messages.length === 0) return null
  const files = new Set<string>()
  let last = ""
  for (const message of messages.slice(-40)) {
    const record = (message ?? {}) as Record<string, unknown>
    const info = (record.info ?? record) as Record<string, unknown>
    const role = String(info.role ?? record.role ?? "")
    const out = { text: [] as string[], files }
    // scan the whole message for paths first, so tool results count too
    try {
      for (const hit of JSON.stringify(message).matchAll(PATH_RE)) files.add(hit[0].replace(/\\/g, "/"))
    } catch {
      // circular message object: skip the raw scan
    }
    if (role === "assistant") {
      collectText(record.parts ?? record.content ?? record.text, out)
      const text = out.text.join(" ").replace(/\s+/g, " ").trim()
      if (text) last = text
    }
  }
  if (!last && files.size === 0) return null
  return { messages: messages.length, files: [...files].slice(0, 12), last }
}

/** Append one digest block to Sessions/YYYY-MM-DD.md; returns the path. */
export function appendDigest(root: string, sessionID: string, digest: Digest, at: Date = new Date()): string {
  const dir = join(root, "Sessions")
  mkdirSync(dir, { recursive: true })
  const day = isoDay(at)
  const path = join(dir, `${day}.md`)
  if (!existsSync(path)) {
    writeFileSync(
      path,
      `---\ntags: [sessions]\n---\n\n# Sessions - ${day}\n\nAuto-captured when a session goes idle: message count, files touched, the last thing the assistant said. Raw material for vault_search; the full transcript is the session id.\n`,
      "utf8",
    )
  }
  const short = sessionID.length > 14 ? `${sessionID.slice(0, 14)}...` : sessionID
  const lines = [`\n### ${clock(at)} · ${short}`, `- messages: ${digest.messages}`]
  if (digest.files.length) lines.push(`- touched: ${digest.files.map((f) => `\`${f}\``).join(", ")}`)
  if (digest.last) lines.push(`- last: ${oneLineText(digest.last)}`)
  appendBlock(path, `${lines.join("\n")}\n`)
  return path
}

const sessionIdFrom = (event: unknown): string => {
  const text = (() => {
    try {
      return JSON.stringify(event)
    } catch {
      return ""
    }
  })()
  const match = /ses_[A-Za-z0-9_]+/.exec(text)
  return match ? match[0] : ""
}

// ------------------------------------------------------------------ plugin

type Ctx = {
  tool?: { transform?: (callback: (editor: unknown) => void) => Promise<unknown> }
  session?: {
    hook?: (name: string, callback: (event: unknown) => void) => Promise<unknown>
    context?: (input: { sessionID: string }) => Promise<unknown>
  }
  event?: { subscribe?: (options: Record<string, unknown>) => AsyncIterable<unknown> }
  options?: Record<string, unknown>
  [key: string]: unknown
}

let injectedSessions = new Set<string>()

function note(message: string) {
  const root = (process.env.SAJILO_ROOT ?? "").trim()
  if (!root) return
  try {
    const dir = join(root, "state")
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, "vault.log"), `[${new Date().toISOString()}] ${message}\n`, "utf8")
  } catch {
    // never let logging break the harness
  }
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))

export default {
  id: "sajilo.vault",
  async setup(ctx: Ctx) {
    if ((process.env.SAJILO_VAULT_ENABLED ?? "").toLowerCase() === "0") return
    const root = vaultRoot()
    if (!root) {
      note("no vault found - vault tools not registered")
      return
    }

    const disposers: Array<() => unknown> = []

    try {
      if (ctx.tool?.transform) {
        const registration = (await ctx.tool.transform((editor: unknown) => {
          const target = editor as {
            namespace?: (definition: { name: string; description: string }) => void
            add?: (tool: unknown) => void
          }
          target.namespace?.({
            name: "vault",
            description: "The user's Obsidian vault: durable memory across sessions (search, read, append)",
          })
          for (const tool of buildTools(root)) target.add?.(tool)
        })) as { dispose?: () => unknown } | undefined
        if (registration?.dispose) disposers.push(() => registration.dispose?.())
        note(`vault tools registered for ${root}`)
      }
    } catch (error) {
      note(`tool registration failed: ${reason(error)}`)
    }

    try {
      if (ctx.session?.hook) {
        const registration = (await ctx.session.hook(
          "context",
          (event: unknown) => {
            const payload = event as { sessionID?: string; system?: Array<{ type: string; text: string }> }
            const sessionID = String(payload.sessionID ?? "")
            if (!sessionID || !Array.isArray(payload.system)) return
            if (injectedSessions.has(sessionID)) return
            injectedSessions.add(sessionID)
            // The set only exists to avoid re-injecting into one session; a
            // long-lived harness would otherwise grow it forever.
            if (injectedSessions.size > 400) injectedSessions = new Set([sessionID])
            try {
              payload.system.push({ type: "text", text: contextBlock(root, collectNotes(root)) })
            } catch (error) {
              note(`context injection failed: ${reason(error)}`)
            }
          },
        )) as { dispose?: () => unknown } | undefined
        if (registration?.dispose) disposers.push(() => registration.dispose?.())
        note("vault context hook registered")
      }
    } catch (error) {
      note(`context hook failed: ${reason(error)}`)
    }

    // Auto-capture: one digest per idle turn. A session that produced the same
    // digest twice (reconnect, harmless repeat) is skipped.
    const captured = new Map<string, string>()
    try {
      const events = (ctx as { event?: { subscribe?: (options: Record<string, unknown>) => AsyncIterable<unknown> } }).event
      if (events?.subscribe && ctx.session?.context) {
        const controller = new AbortController()
        disposers.push(() => controller.abort())
        const context = ctx.session.context.bind(ctx.session)
        void (async () => {
          try {
            for await (const event of events.subscribe!({ types: ["session.idle"], signal: controller.signal })) {
              try {
                const sessionID = sessionIdFrom(event)
                if (!sessionID) {
                  note("idle event without a session id - skipped")
                  continue
                }
                const raw = await context({ sessionID })
                const messages = Array.isArray(raw)
                  ? raw
                  : Array.isArray((raw as { messages?: unknown[] })?.messages)
                    ? (raw as { messages: unknown[] }).messages
                    : []
                const digest = digestMessages(messages)
                if (!digest) continue
                const signature = `${digest.messages}|${digest.files.join(",")}|${digest.last}`
                if (captured.get(sessionID) === signature) continue
                captured.set(sessionID, signature)
                if (captured.size > 200) captured.clear()
                const path = appendDigest(root, sessionID, digest)
                note(`captured ${sessionID} -> ${relative(root, path).split(sep).join("/")}`)
              } catch (error) {
                note(`capture failed: ${reason(error)}`)
              }
            }
          } catch (error) {
            if (!controller.signal.aborted) note(`event stream ended: ${reason(error)}`)
          }
        })()
        note("auto-capture subscribed to session.idle")
      }
    } catch (error) {
      note(`auto-capture setup failed: ${reason(error)}`)
    }

    return () => {
      for (const dispose of disposers) {
        try {
          void dispose()
        } catch {
          // unloading must not throw
        }
      }
    }
  },
}