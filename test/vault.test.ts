import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"

// The plugin reads SAJILO_VAULT / SAJILO_ROOT at call time, so a temp vault and
// a temp root per test are enough to aim it at a scratch directory.
type Vault = typeof import("../plugin/sajilo-vault")
let vault: Vault

let root = ""
let sajiloRoot = ""

const note = (rel: string, text: string) => {
  const path = join(root, rel)
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, text, "utf8")
  return path
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "sajilo-vault-"))
  sajiloRoot = mkdtempSync(join(tmpdir(), "sajilo-root-"))
  process.env.SAJILO_VAULT = root
  process.env.SAJILO_ROOT = sajiloRoot
  delete process.env.SAJILO_VAULT_ENABLED
  mkdirSync(join(root, ".obsidian"), { recursive: true })
  note("Projects/Tarka.md", "---\nstatus: live\nnext: ship the staging deploy\ntags: [product, python]\nupdated: 2026-12-10\n---\n\n# Tarka\n\nThe reasoning engine. It keeps the graph in SQLite.\n")
  note("Projects/SajiloKhata.md", "---\nstatus: building\nnext: fix invoice rounding\nupdated: 2026-12-14\n---\n\n# SajiloKhata\n\nAccounting for shops in Nepal. Rounds paisa wrong on credit notes.\n")
  note("Scratch/ideas.md", "# Ideas\n\n- a vault plugin for the harness\n- buy a new keyboard\n")
  vault = await import("../plugin/sajilo-vault")
})

afterEach(() => {
  delete process.env.SAJILO_VAULT
  delete process.env.SAJILO_ROOT
  delete process.env.SAJILO_VAULT_ENABLED
})

describe("frontmatter", () => {
  test("scalars, inline arrays and block lists", () => {
    const { data, body } = vault.parseFrontmatter(
      "---\nstatus: live\ntags: [a, b]\naliases:\n  - one\n  - \"two\"\n---\n\n# Title\n",
    )
    expect(data.status).toBe("live")
    expect(data.tags).toEqual(["a", "b"])
    expect(data.aliases).toEqual(["one", "two"])
    expect(body.trim()).toBe("# Title")
  })

  test("a note with no frontmatter is still a note", () => {
    const { data, body } = vault.parseFrontmatter("# Plain\n\nhello\n")
    expect(data).toEqual({})
    expect(body).toBe("# Plain\n\nhello\n")
  })

  test("a BOM does not hide the frontmatter", () => {
    const path = note("bom.md", "\uFEFF---\nstatus: done\n---\n\n# Bom\n")
    const parsed = vault.readNote(path, root)
    expect(parsed.data.status).toBe("done")
    expect(parsed.title).toBe("Bom")
  })
})

describe("collectNotes", () => {
  test("finds markdown and skips agent/config directories", () => {
    note(".obsidian/workspace.md", "# workspace\n")
    note("node_modules/pkg/README.md", "# readme\n")
    note(".obsidian-skills/plugins/x/SKILL.md", "# skill\n")
    const rels = vault.collectNotes(root).map((n) => n.rel).sort()
    expect(rels).toEqual(["Projects/SajiloKhata.md", "Projects/Tarka.md", "Scratch/ideas.md"])
  })
})

describe("searchNotes", () => {
  test("title beats a body mention", () => {
    const hits = vault.searchNotes(vault.collectNotes(root), { query: "tarka" })
    expect(hits[0].note.rel).toBe("Projects/Tarka.md")
  })

  test("body mention still finds the note, with the line", () => {
    const hits = vault.searchNotes(vault.collectNotes(root), { query: "paisa" })
    expect(hits).toHaveLength(1)
    expect(hits[0].snippet[0]).toContain("Rounds paisa wrong")
  })

  test("tag filter", () => {
    const hits = vault.searchNotes(vault.collectNotes(root), { tag: "product" })
    expect(hits.map((h) => h.note.rel)).toEqual(["Projects/Tarka.md"])
  })

  test("no query lists the vault", () => {
    expect(vault.searchNotes(vault.collectNotes(root)).length).toBe(3)
  })

  test("no match says so", () => {
    const out = vault.formatHits(vault.searchNotes(vault.collectNotes(root), { query: "zzzz" }))
    expect(out).toContain("No notes matched")
  })
})

describe("resolveNote", () => {
  test("by bare name, path and title", () => {
    const notes = vault.collectNotes(root)
    expect(vault.resolveNote(notes, "Tarka").note?.rel).toBe("Projects/Tarka.md")
    expect(vault.resolveNote(notes, "projects/tarka.md").note?.rel).toBe("Projects/Tarka.md")
    expect(vault.resolveNote(notes, "SajiloKhata").note?.rel).toBe("Projects/SajiloKhata.md")
  })

  test("ambiguous names come back as candidates, not a guess", () => {
    note("Archive/Tarka.md", "# Old Tarka\n")
    const resolved = vault.resolveNote(vault.collectNotes(root), "Archive/Tarka")
    expect(resolved.note?.rel).toBe("Archive/Tarka.md")
    const ambiguous = vault.resolveNote(vault.collectNotes(root), "tarka")
    expect(ambiguous.note).toBeUndefined()
    expect(ambiguous.candidates.length).toBe(2)
    expect(vault.formatCandidates(ambiguous.candidates)).toContain("Archive/Tarka.md")
  })

  test("nothing matched", () => {
    expect(vault.resolveNote(vault.collectNotes(root), "nope").candidates).toEqual([])
  })
})

describe("appendLog", () => {
  test("creates a project note and writes the entry", () => {
    const at = new Date(2026, 11, 15, 1, 24)
    const result = vault.appendLog(root, { text: "shipped the vault plugin", project: "ObsidianVault", at })
    expect(result.created).toBe(true)
    const written = readFileSync(join(root, "Projects/ObsidianVault.md"), "utf8")
    expect(written).toContain("status: active")
    expect(written).toContain("## Log")
    expect(written).toContain("### 2026-12-15 01:24")
    expect(written).toContain("shipped the vault plugin")
  })

  test("appends, bumps updated:, and does not rewrite history", () => {
    const first = vault.appendLog(root, { text: "first", project: "Tarka", at: new Date(2026, 11, 15, 9, 0) })
    const second = vault.appendLog(root, { text: "second", project: "Tarka", at: new Date(2026, 11, 16, 9, 0) })
    expect(first.created).toBe(false)
    expect(second.created).toBe(false)
    const text = readFileSync(join(root, "Projects/Tarka.md"), "utf8")
    expect(text).toContain("status: live")
    expect(text).toContain("updated: 2026-12-16")
    expect(text.indexOf("first")).toBeLessThan(text.indexOf("second"))
    expect(text).toContain("It keeps the graph in SQLite.")
  })

  test("daily note gets a one-line pointer, created when the vault has the convention", () => {
    note("2026-12-14.md", "---\ntags: [daily]\n---\n\n# 2026-12-14\n")
    const result = vault.appendLog(root, { text: "fixed rounding\nsecond line", project: "SajiloKhata", at: new Date(2026, 11, 15, 22, 5) })
    expect(result.daily).toBe(join(root, "2026-12-15.md"))
    const daily = readFileSync(join(root, "2026-12-15.md"), "utf8")
    expect(daily).toContain("- **22:05** fixed rounding #SajiloKhata")
    expect(daily).not.toContain("second line")
  })

  test("a vault with no daily-note convention is left alone", () => {
    const result = vault.appendLog(root, { text: "only the project note", project: "Tarka" })
    expect(result.daily).toBeUndefined()
    expect(result.wrote).toEqual([join(root, "Projects/Tarka.md")])
  })

  test("a long entry is cut at a word boundary in the daily note", () => {
    note("2026-12-14.md", "---\ntags: [daily]\n---\n\n# 2026-12-14\n")
    const long = "word ".repeat(60).trim()
    vault.appendLog(root, { text: `${long}\nsecond line`, project: "Tarka", at: new Date(2026, 11, 15, 8, 0) })
    const daily = readFileSync(join(root, "2026-12-15.md"), "utf8")
    const bullet = daily.split("\n").find((line) => line.startsWith("- **08:00**")) ?? ""
    expect(bullet).toContain("word")
    expect(bullet).toContain("... #Tarka")
    expect(bullet.endsWith("word #Tarka")).toBe(false)
    expect(bullet.length).toBeLessThan(200)
  })

  test("a daily-only entry keeps the whole text, not a pointer", () => {
    note("2026-12-14.md", "---\ntags: [daily]\n---\n\n# 2026-12-14\n")
    const long = "word ".repeat(60).trim()
    vault.appendLog(root, { text: long, at: new Date(2026, 11, 15, 9, 30) })
    const daily = readFileSync(join(root, "2026-12-15.md"), "utf8")
    expect(daily).toContain(`- **09:30** ${long}`)
    expect(daily).not.toContain("...")
  })

  test("a daily-only multi-line entry keeps every line inside one bullet", () => {
    note("2026-12-14.md", "---\ntags: [daily]\n---\n\n# 2026-12-14\n")
    vault.appendLog(root, {
      text: "what changed\nwhat broke\n\nwhat is next",
      at: new Date(2026, 11, 15, 9, 45),
    })
    const daily = readFileSync(join(root, "2026-12-15.md"), "utf8")
    expect(daily).toContain("- **09:45** what changed\n  what broke\n  what is next")
  })

  test("empty text is refused", () => {
    expect(() => vault.appendLog(root, { text: "   " })).toThrow()
  })

  test("a traversal-shaped project name cannot escape the Projects folder", () => {
    const result = vault.appendLog(root, { text: "x", project: "../etc/passwd" })
    expect(relative(root, result.project!)).toBe(join("Projects", "etcpasswd.md"))
  })
})

describe("projectIndex", () => {
  test("only top-level Projects notes, newest first", () => {
    note("Projects/Archive/Old.md", "---\nstatus: dead\n---\n# Old\n")
    const rows = vault.projectIndex(vault.collectNotes(root))
    expect(rows.map((r) => r.name)).toEqual(["SajiloKhata", "Tarka"])
    expect(rows[0].next).toBe("fix invoice rounding")
  })
})

describe("contextBlock", () => {
  test("lists projects with status and next, and names the tools", () => {
    const block = vault.contextBlock(root, vault.collectNotes(root))
    expect(block).toContain("Projects on file:")
    expect(block).toContain("Tarka (Projects/Tarka.md)")
    expect(block).toContain("next: fix invoice rounding")
    expect(block).toContain("vault_search")
    expect(block.length).toBeLessThan(1600)
  })

  test("an empty vault says so instead of pretending", () => {
    const empty = mkdtempSync(join(tmpdir(), "sajilo-empty-"))
    expect(vault.contextBlock(empty, vault.collectNotes(empty))).toContain("No project notes yet")
  })
})

describe("auto-capture digest", () => {
  test("keeps the message count, the files and the last assistant line", () => {
    const digest = vault.digestMessages([
      { info: { role: "user" }, parts: [{ type: "text", text: "fix the plugin" }] },
      { info: { role: "assistant" }, parts: [{ type: "tool", input: { path: "plugin/sajilo-vault.ts" } }] },
      { info: { role: "assistant" }, parts: [{ type: "text", text: "done: added capture to plugin/sajilo-vault.ts" }] },
    ])
    expect(digest?.messages).toBe(3)
    expect(digest?.files).toContain("plugin/sajilo-vault.ts")
    expect(digest?.last).toContain("done: added capture")
  })

  test("a transcript with nothing in it is not worth a note", () => {
    expect(vault.digestMessages([])).toBeNull()
    expect(vault.digestMessages([{ info: { role: "user" }, parts: [{ type: "text", text: "hi" }] }])).toBeNull()
  })

  test("absolute windows paths in tool args are picked up, backslash-normalised", () => {
    const digest = vault.digestMessages([
      {
        info: { role: "assistant" },
        parts: [
          { type: "text", text: "editing" },
          { type: "tool", input: { path: "C:\\Users\\Arun\\Downloads\\sajilo\\README.md" } },
        ],
      },
    ])
    expect(digest?.files.some((f) => f.includes("README.md"))).toBe(true)
    expect(digest?.files.every((f) => !f.includes("\\"))).toBe(true)
  })

  test("writes one block per capture into Sessions/<day>.md, creating it once", () => {
    const at = new Date(2026, 11, 15, 2, 5)
    const digest = { messages: 9, files: ["plugin/x.ts"], last: "shipped it" }
    const path = vault.appendDigest(root, "ses_abcdefghijklmnop", digest, at)
    vault.appendDigest(root, "ses_abcdefghijklmnop", { ...digest, messages: 11 }, at)
    expect(path).toBe(join(root, "Sessions", "2026-12-15.md"))
    const text = readFileSync(path, "utf8")
    expect(text).toContain("tags: [sessions]")
    expect(text.match(/^# Sessions/m)?.length).toBe(1)
    expect(text).toContain("### 02:05")
    expect(text).toContain("messages: 9")
    expect(text).toContain("messages: 11")
    expect(text).toContain("touched: `plugin/x.ts`")
  })

  test("setup subscribes to session.idle and captures once the turn ends", async () => {
    const events = {
      async *subscribe() {
        yield { type: "session.idle", properties: { sessionID: "ses_test_idle_1" } }
      },
    }
    const ctx = {
      tool: { transform: async () => ({ dispose: () => {} }) },
      session: {
        hook: async () => ({ dispose: () => {} }),
        context: async () => [
          { info: { role: "assistant" }, parts: [{ type: "text", text: "captured turn about test/vault.test.ts" }] },
        ],
      },
      event: events,
    }
    const cleanup = await (vault.default as any).setup(ctx)
    const day = vault.isoDay(new Date())
    const path = join(root, "Sessions", `${day}.md`)
    for (let i = 0; i < 100 && !(await Bun.file(path).exists()); i++) await new Promise((r) => setTimeout(r, 20))
    const text = await Bun.file(path).text()
    expect(text).toContain("ses_test_idle_")
    expect(text).toContain("test/vault.test.ts")
    cleanup()
  })

  test("a transcript the runtime cannot parse is skipped, not thrown", async () => {
    const events = {
      async *subscribe() {
        yield { type: "session.idle", properties: { sessionID: "ses_test_idle_2" } }
      },
    }
    const ctx = {
      tool: { transform: async () => ({ dispose: () => {} }) },
      session: { hook: async () => ({ dispose: () => {} }), context: async () => ({ unexpected: true }) },
      event: events,
    }
    const cleanup = await (vault.default as any).setup(ctx)
    await new Promise((r) => setTimeout(r, 120))
    const day = vault.isoDay(new Date())
    expect(await Bun.file(join(root, "Sessions", `${day}.md`)).exists()).toBe(false)
    cleanup()
  })
})

describe("vaultRoot", () => {
  test("SAJILO_VAULT wins", () => {
    expect(vault.vaultRoot()).toBe(root)
  })

  test("the state pointer is used when the env var is gone", () => {
    delete process.env.SAJILO_VAULT
    const pointer = join(sajiloRoot, "state")
    mkdirSync(pointer, { recursive: true })
    writeFileSync(join(pointer, "vault.txt"), `${root}\n`, "utf8")
    expect(vault.vaultRoot()).toBe(root)
  })

  test("no vault anywhere resolves to null, not a crash", () => {
    delete process.env.SAJILO_VAULT
    process.env.SAJILO_ROOT = mkdtempSync(join(tmpdir(), "sajilo-bare-"))
    process.env.USERPROFILE = mkdtempSync(join(tmpdir(), "sajilo-nohome-"))
    expect(vault.vaultRoot()).toBeNull()
  })
})

describe("plugin setup", () => {
  test("registers the three vault tools", async () => {
    const tools: any[] = []
    const namespaces: any[] = []
    const hooks: any[] = []
    const ctx = {
      tool: {
        transform: async (callback: any) => {
          callback({ namespace: (n: any) => namespaces.push(n), add: (t: any) => tools.push(t) })
          return { dispose: () => {} }
        },
      },
      session: {
        hook: async (name: string, callback: any) => {
          hooks.push({ name, callback })
          return { dispose: () => {} }
        },
      },
    }
    const cleanup = await (vault.default as any).setup(ctx)
    expect(typeof cleanup).toBe("function")
    expect(namespaces[0].name).toBe("vault")
    expect(tools.map((t) => t.name)).toEqual(["search", "note", "log"])
    expect(tools.every((t) => t.options.namespace === "vault")).toBe(true)
    expect(hooks.map((h) => h.name)).toEqual(["context"])

    const search = tools.find((t) => t.name === "search")
    const hit = await search.execute({ query: "paisa" })
    expect(hit.content).toContain("Projects/SajiloKhata.md")

    const log = tools.find((t) => t.name === "log")
    const wrote = await log.execute({ text: "from the tool", project: "Tarka" })
    expect(wrote.content).toContain("Projects/Tarka.md")
    expect(readFileSync(join(root, "Projects/Tarka.md"), "utf8")).toContain("from the tool")
  })

  test("injects one context block per session, not per request", async () => {
    const hooks: any[] = []
    const ctx = {
      tool: { transform: async () => ({ dispose: () => {} }) },
      session: {
        hook: async (name: string, callback: any) => {
          hooks.push({ name, callback })
          return { dispose: () => {} }
        },
      },
    }
    await (vault.default as any).setup(ctx)
    const inject = hooks[0].callback
    const session = { sessionID: "ses_one", system: [] as any[] }
    inject(session)
    inject(session)
    expect(session.system).toHaveLength(1)
    expect(session.system[0].text).toContain("Vault memory")
    const other = { sessionID: "ses_two", system: [] as any[] }
    inject(other)
    expect(other.system).toHaveLength(1)
  })

  test("no vault configured: setup is a no-op that does not throw", async () => {
    delete process.env.SAJILO_VAULT
    process.env.SAJILO_ROOT = mkdtempSync(join(tmpdir(), "sajilo-bare-"))
    process.env.USERPROFILE = mkdtempSync(join(tmpdir(), "sajilo-nohome-"))
    let called = false
    const ctx = { tool: { transform: async () => ((called = true), { dispose: () => {} }) } }
    const cleanup = await (vault.default as any).setup(ctx)
    expect(called).toBe(false)
    expect(cleanup).toBeUndefined()
  })

  test("SAJILO_VAULT_ENABLED=0 disables it", async () => {
    process.env.SAJILO_VAULT_ENABLED = "0"
    let called = false
    const ctx = { tool: { transform: async () => ((called = true), { dispose: () => {} }) } }
    await (vault.default as any).setup(ctx)
    expect(called).toBe(false)
  })

  test("a runtime without tool.transform does not break setup", async () => {
    const hooks: any[] = []
    const ctx = {
      session: {
        hook: async (name: string, callback: any) => {
          hooks.push({ name, callback })
          return { dispose: () => {} }
        },
      },
    }
    const cleanup = await (vault.default as any).setup(ctx)
    expect(hooks).toHaveLength(1)
    expect(typeof cleanup).toBe("function")
  })
})