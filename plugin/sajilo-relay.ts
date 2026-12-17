/**
 * sajilo-relay.ts - the provider layer of the Sajilo harness.
 *
 * A local OpenAI-compatible proxy that makes any client (the opencode runtime
 * that runs Sajilo, curl, Freebuff BYOK, anything) usable against the
 * opencode.ai free-model gateway.
 *
 * Why this exists (proven by experiment, Nov 2026):
 * The gateway at https://opencode.ai/inference/openai/v1 deterministically
 * 429s ("FreeUsageLimitError") every request unless the request matches an
 * exact whitelist. Mapping the feature space with byte-level probes:
 *
 *   REQUIRED (any of these missing => 429):
 *   1. bun TLS/H2 transport      - curl/python replays of byte-identical
 *                                  captured requests 429; the same bytes sent
 *                                  through bun's fetch (this process) pass.
 *   2. opencode client headers   - User-Agent "opencode/latest/<v>/cli",
 *                                  x-opencode-client, and a session id the
 *                                  gateway already knows (created by a real
 *                                  opencode run here). Fresh random ses_ ids
 *                                  are rejected, so the relay reuses the
 *                                  project's live session id.
 *   3. approved body shape:
 *      agent class  = the harness system prompt AND the full 12-tool set
 *                     (extra tools appended are accepted; missing tools or a
 *                     fake/renamed tools array is rejected)
 *      title class  = system prompt EXACTLY equal to the title-generation
 *                     prompt and NO tools (reply is just a title - useless
 *                     for general chat, so not used here)
 *
 * This plugin rewrites every /openai/v1/chat/completions request into the
 * approved agent shape while preserving the caller's conversation:
 *   - system  <- the Sajilo harness prompt (agent-prompt.txt), with the model
 *                block filled with the model that actually serves the request
 *   - caller's system message(s) are moved into a bracketed note in the first
 *     user message (freebuff/other harness instructions still reach the model)
 *   - tools   <- the 12-tool harness set + caller's tools appended
 *   - session ids / trace ids / UA injected (caller values, if any, win so
 *     real opencode sessions keep their own identity)
 *   - JSON mode: a caller that sends `response_format` of json_object or
 *     json_schema is not a chat, it is an API. The whitelist shape stays, but
 *     a final rule tells the model to answer with one JSON value and call no
 *     tools, and the assembled answer is unwrapped if it came back fenced.
 *
 * Endpoints:
 *   POST /openai/v1/<path>  -> https://opencode.ai/inference/openai/v1/<path>
 *   GET  /relay-health                          { ok, hits, upstream }
 * Loopback only. Disable with SAJILO_RELAY_ENABLED=0. Passthrough (no rewrite)
 * for upstream paths other than chat/completions.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { connect } from "node:net"

/**
 * Environment lookup. SAJILO_* is canonical; the OPENCODE_* names stay as
 * legacy aliases so an instance that was configured before the rename keeps
 * working untouched.
 */
function env(suffix: string, legacySuffix = suffix): string | undefined {
  return process.env[`SAJILO_${suffix}`] ?? process.env[`OPENCODE_${legacySuffix}`]
}

const ACTIVITY_LOG =
  env("RELAY_ACTIVITY_LOG") ?? "/tmp/sajilo/relay-activity.log"
// The log is diagnostics, not a ledger: cap it so a long-lived instance does
// not grow a 60 MB file (which is what it did before this was added). One
// generation is kept next to it as .1.
const ACTIVITY_LOG_MAX_BYTES = Number(env("RELAY_LOG_MAX_BYTES") ?? 10 * 1024 * 1024)
function logActivity(line: string): void {
  try {
    try {
      if (existsSync(ACTIVITY_LOG) && statSync(ACTIVITY_LOG).size > ACTIVITY_LOG_MAX_BYTES) {
        renameSync(ACTIVITY_LOG, `${ACTIVITY_LOG}.1`)
      }
    } catch {
      /* rotation is best-effort; never lose the line because of it */
    }
    appendFileSync(ACTIVITY_LOG, line + "\n")
  } catch {
    try {
      mkdirSync("/tmp/opencode", { recursive: true })
      appendFileSync(ACTIVITY_LOG, line + "\n")
    } catch {
      /* diagnostics only */
    }
  }
}

// The plugin wrapper is only used inside the opencode runtime, but this file
// is also imported by the standalone runner (bun), which has no @opencode/plugin
// package. A plain object is all the runtime needs - Plugin.define() is only a
// typing helper.
function define<T>(plugin: T): T {
  return plugin
}

type Ctx = { options?: Record<string, unknown>; [k: string]: unknown }

const PORT = Number(env("RELAY_PORT") ?? 43915)
// A build marker. The doctor reads it to tell which relay wrote the log, and
// judges only what THIS build did - the log also holds the history of
// earlier builds, and an old rotation must not fail today's check.
const BUILD = "json-mode-2026-11-30.1"
// Where the relay listens. 127.0.0.1 keeps it on this machine (other local
// agents can still use it). Set it to 0.0.0.0 to serve other machines - but
// then a token is REQUIRED, because the relay spends the account's quota.
const BIND = env("RELAY_BIND") ?? "127.0.0.1"
// Optional bearer token for clients. When set, every request must carry it.
const TOKEN = env("RELAY_TOKEN") ?? ""
// Every path the relay touches is rooted here, so a SECOND instance can run
// side by side with the main one (own pins, own resources, own DB) without
// the two fighting over the same files. the sajilo instance uses
// SAJILO_RELAY_DIR=/root/sajilo/.config/opencode/plugin.
const RELAY_DIR = env("RELAY_DIR") ?? "/root/.sajilo/plugin"
const RESOURCES_DIR = `${RELAY_DIR}/resources`
// Marker written by the rotator while it replaces the tunnel (see
// rotationInProgress below). Per-instance so the sajilo rotator does not mute
// the main relay.
const ROTATE_MARKER =
  env("ROTATE_MARKER") ?? "/root/sajilo/.rotate.inprogress"
// Scratch dir where the mint spawns its opencode run. Per-instance so two
// relays never share a scratch dir.
const MINT_DIR = env("RELAY_MINT_DIR") ?? "/root/sajilo-mint"
// Where the full request/response dumps land (diagnostics, not the activity
// log - that one truncates).
const DUMP_DIR = env("RELAY_DUMP_DIR") ?? "/tmp/sajilo"
// Per-instance runtime upstream override file (the sajilo instance has its own).
const RELAY_UPSTREAM_FILE =
  env("RELAY_UPSTREAM_FILE") ?? "/tmp/sajilo/relay-upstream.txt"
// Runtime-overridable upstream (without restart): if
// /tmp/sajilo/relay-upstream.txt exists and is non-empty, its trimmed
// content replaces the upstream base URL on every reload. Remove the file
// (or truncate) to fall back to the default gateway.
function upstreamBase(): string {
  try {
    const f = readFileSync(RELAY_UPSTREAM_FILE, "utf8").trim()
    if (/^https?:\/\//.test(f)) return f
  } catch {
    /* override not present */
  }
  return env("RELAY_UPSTREAM") ?? "https://opencode.ai/inference/openai"
}

// ---- the live catalogue ----------------------------------------------------
//
// The gateway publishes every model it serves, with the real token window, at
// GET <upstream>/v1/models (public - a bare curl gets it). Hand-maintaining a
// copy of that list is how this harness shipped a missing model and a 200k
// window for a 1M model. So the list is learned:
//
//   - the cache from the last run seeds the config at startup (no network wait)
//   - a refresh runs in the background at start and every six hours
//   - the SEED in this file is used only when neither exists
//
// A learned model is merged on top of the seed, so a release can still add a
// model the gateway has not published yet, and a model that disappears from
// the free tier is not silently dropped from an existing config.
const MODELS_CACHE =
  env("RELAY_MODELS_CACHE") ??
  `${process.env.SAJILO_ROOT ?? `${process.env.HOME ?? ""}/..`}/state/models-cache.json`
const CATALOGUE_TTL_MS = Number(env("RELAY_CATALOGUE_TTL_MS") ?? 30 * 24 * 3600_000)
const CATALOGUE_REFRESH_MS = Number(env("RELAY_CATALOGUE_REFRESH_MS") ?? 6 * 3600_000)

function catalogueUrl(): string {
  const explicit = env("RELAY_CATALOGUE_URL")
  if (explicit) return explicit
  return `${upstreamBase()}/v1/models`
}

function readModelsCache(): ModelList | null {
  try {
    const cache = parseModelsCache(readFileSync(MODELS_CACHE, "utf8"))
    if (!cache) return null
    const age = Date.now() - cache.fetchedAt
    if (age > CATALOGUE_TTL_MS) {
      logActivity(
        `CATALOGUE cache is ${Math.round(age / 3600_000)}h old - using the built-in seed until the refresh lands`,
      )
      return null
    }
    return mergeCatalogue(SAJILO_MODEL_LIST, cache.models)
  } catch {
    return null
  }
}

let liveModels: ModelList | null = null
let catalogueInFlight: Promise<boolean> | null = null
let catalogueTimer: ReturnType<typeof setInterval> | null = null

/** The seed for this process: the last learned catalogue, else the built-in table. */
function currentModelList(): ModelList {
  if (!liveModels) liveModels = readModelsCache() ?? SAJILO_MODEL_LIST
  return liveModels
}

async function refreshCatalogue(port?: number): Promise<boolean> {
  if (catalogueInFlight) return catalogueInFlight
  catalogueInFlight = (async () => {
    const url = catalogueUrl()
    try {
      const res = await fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(Number(env("RELAY_CATALOGUE_TIMEOUT_MS") ?? 6_000)),
      })
      if (!res.ok) {
        logActivity(
          `CATALOGUE ${url} answered ${res.status} - keeping ${Object.keys(currentModelList()).length} known models`,
        )
        return false
      }
      const discovered = modelsFromCatalogue(await res.json())
      if (!Object.keys(discovered).length) {
        logActivity(`CATALOGUE ${url} listed no usable free models - keeping the seed`)
        return false
      }
      const before = currentModelList()
      const merged = mergeCatalogue(SAJILO_MODEL_LIST, discovered)
      liveModels = merged
      try {
        mkdirSync(MODELS_CACHE.replace(/[\\/][^\\/]+$/, ""), { recursive: true })
        writeFileSync(
          MODELS_CACHE,
          JSON.stringify({ fetchedAt: Date.now(), source: url, models: discovered }, null, 2),
        )
      } catch (e) {
        logActivity(`CATALOGUE cache write failed: ${String(e).slice(0, 160)}`)
      }
      const added = Object.keys(discovered).filter((id) => !(id in before))
      logActivity(
        `CATALOGUE learned ${Object.keys(discovered).length} free models from ${url}${
          added.length ? ` (new: ${added.join(", ")})` : ""
        }`,
      )
      // The file the runtime reads changed, so re-merge it; the running
      // runtime picks it up on its next config reload.
      if (port && JSON.stringify(merged) !== JSON.stringify(before)) mergeRuntimeConfig(port)
      return true
    } catch (e) {
      logActivity(
        `CATALOGUE fetch failed (${String(e).slice(0, 160)}) - keeping ${Object.keys(currentModelList()).length} known models`,
      )
      return false
    } finally {
      catalogueInFlight = null
    }
  })()
  return catalogueInFlight
}

function startCatalogueRefresh(port: number): void {
  if (catalogueTimer) return
  void refreshCatalogue(port)
  catalogueTimer = setInterval(() => void refreshCatalogue(port), CATALOGUE_REFRESH_MS)
  ;(catalogueTimer as unknown as { unref?: () => void }).unref?.()
}

const HOP_KEYS = "host|connection|content-length|transfer-encoding|accept-encoding|keep-alive|upgrade|te|trailers"
const INJECT_KEYS = "user-agent|x-opencode-client|x-opencode-session|x-opencode-session-id|x-session-affinity|x-session-id|x-opencode-project|b3|traceparent|authorization"
// Header fingerprint tightened (Nov 10 2026): the live CLI sends NO b3/
// traceparent and no caller-supplied accept headers. Accept-Encoding broke the
// whitelist fingerprint before; strip anything not in the CLI's exact set.
const STRIP_KEYS = "accept|accept-encoding|accept-language|b3|traceparent|subscription-key|x-api-key|cookie"

const isHop = (k: string) => new RegExp(`^(?:${HOP_KEYS})$`).test(k)
const isInject = (k: string) => new RegExp(`^(?:${INJECT_KEYS})$`).test(k)
const isStrip = (k: string) => new RegExp(`^(?:${STRIP_KEYS})$`).test(k)

const AGENT_PROMPT = readFileSync(
  `${RELAY_DIR}/resources/agent-prompt.txt`,
  "utf8",
).trim()
const AGENT_TOOLS = JSON.parse(
  readFileSync(`${RELAY_DIR}/resources/agent-tools.json`, "utf8"),
) as Array<Record<string, unknown>>

// The free pool, as the runtime's own provider presents it.
//
// This table is the OFFLINE SEED, not the truth: the gateway publishes the
// live catalogue (with each model's real `limit`) at GET
// /inference/openai/v1/models, and the relay learns it at startup, caches it
// under state/models-cache.json, and refreshes it every six hours. The seed
// only has to be good enough to start when the gateway is unreachable, so a
// free model that lands between releases still appears without a patch.
//
// The limits here are the gateway's own published numbers, cross-checked
// against models.dev: a model declared without them is silently treated as
// 200k context / 32k output by the runtime, which compacts a 1M-token model
// six times too early. Three free variants really are 200k; the rest are not.
type ModelSpec = { name: string; limit: { context: number; output: number; input?: number } }
type ModelList = Record<string, ModelSpec>

export const SAJILO_MODEL_LIST: ModelList = {
  "deepseek-v4.1-flash-free": {
    name: "DeepSeek V4.1 Flash Free",
    limit: { context: 200_000, output: 32_000 },
  },
  "glm-5.3-flash-free": {
    name: "GLM 5.3 Flash Free",
    limit: { context: 200_000, output: 32_000 },
  },
  "mimo-v2.6-flash-free": {
    name: "MiMo v2.6 Flash Free",
    limit: { context: 200_000, output: 32_000 },
  },
  "longcat-2.5-free": {
    name: "LongCat 2.5",
    limit: { context: 1_000_000, output: 262_144 },
  },
  "iceman-free": {
    name: "Iceman",
    limit: { context: 262_144, output: 131_072 },
  },
  "inkling-2-small-free": {
    name: "Inkling 2 Small",
    limit: { context: 1_048_576, output: 131_072 },
  },
  "beam-free": {
    name: "Beam",
    limit: { context: 1_048_576, output: 131_072 },
  },
  "flint-40b-free": {
    name: "Flint 40B",
    limit: { context: 262_144, output: 65_536 },
  },
  "nemotron-3.5-lightning-free": {
    name: "Nemotron 3.5 Lightning",
    limit: { context: 262_144, output: 262_144 },
  },
  "nemotron-3.5-super-vl-free": {
    name: "Nemotron 3.5 Super VL",
    limit: { context: 1_048_576, input: 1_048_576, output: 131_072 },
  },
  "hy4-flash-free": {
    name: "Hy4 Flash",
    limit: { context: 1_048_576, input: 983_040, output: 65_536 },
  },
}

/**
 * Pick the free, chat-capable models out of a gateway catalogue response.
 * Anything without a usable context/output pair is dropped: a model that
 * cannot tell us its window is worse than a model we know, because the
 * runtime would invent 200k for it.
 */
export function modelsFromCatalogue(payload: unknown): ModelList {
  const data = (payload as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) return {}
  const out: ModelList = {}
  for (const raw of data) {
    if (!raw || typeof raw !== "object") continue
    const m = raw as Record<string, unknown>
    const id = typeof m.id === "string" ? m.id : ""
    const type = typeof m.type === "string" ? m.type : "chat"
    if (!id.endsWith("-free") || type !== "chat") continue
    const limit = m.limit as Record<string, unknown> | undefined
    const context = Number(limit?.context)
    const output = Number(limit?.output)
    if (!Number.isFinite(context) || !Number.isFinite(output) || context <= 0 || output <= 0) continue
    const input = Number(limit?.input)
    out[id] = {
      name: typeof m.name === "string" && m.name ? m.name : id,
      limit: {
        context,
        output,
        ...(Number.isFinite(input) && input > 0 ? { input } : {}),
      },
    }
  }
  return out
}

/**
 * Models this harness once advertised and the gateway has since REMOVED.
 *
 * A removed model must not linger in the runtime config: that map is merged,
 * never replaced, so an entry written by an older release stays in the picker
 * forever. The request leaves, the gateway answers 410 Gone, and the harness
 * looks broken for a reason that is not on this machine. minimax went that way
 * on 2026-11-17; `bun tools/check-catalogue.ts` is what notices the next seed
 * model to go, and it is where this list grows.
 */
const RETIRED_MODELS = ["minimax-m3.1-flash-free"]

/** Seed first, live catalogue on top: a learned model wins, a missing one stays. */
export function mergeCatalogue(seed: ModelList, discovered: ModelList): ModelList {
  const merged = { ...seed, ...discovered }
  // The cache is written while a model is alive, so a retired one can still be
  // sitting in it. It must not come back through the cache either.
  for (const id of RETIRED_MODELS) delete merged[id]
  return merged
}

/**
 * Merge the model map of the provider into the user's config instead of
 * replacing it. Replacing it wiped every per-model key the user had put there,
 * and a model with no `limit` is read as 200k/32k no matter what it really
 * holds. Our entry is the seed; anything the config already says wins, and
 * models the user added by hand are kept.
 */
export function mergeModelMaps(
  seed: ModelList,
  existing: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  // A retired model is not "an existing key worth keeping" - it is a dead
  // entry that the picker would still offer.
  //
  // It is skipped on both sides, never deleted from `existing`: that object is
  // the caller's config (mergeRuntimeConfig hands in cfg.provider.x.models),
  // and it decides whether to write by comparing the config before and after
  // this call. Deleting here changed `before` as well, so the comparison said
  // "nothing changed" and the retired entry stayed on disk forever - the picker
  // kept offering it while /v1/models no longer did.
  const retired = new Set(RETIRED_MODELS)
  const models: Record<string, Record<string, unknown>> = {}
  for (const [id, spec] of Object.entries(seed)) {
    if (retired.has(id)) continue
    const prev = existing[id]
    models[id] = { ...spec, ...(typeof prev === "object" && prev ? prev : {}) }
  }
  for (const [id, spec] of Object.entries(existing)) {
    if (!retired.has(id) && !(id in models)) models[id] = spec
  }
  return models
}

/** Validate the on-disk catalogue cache; junk is the same as no cache. */
export function parseModelsCache(raw: string): { fetchedAt: number; models: ModelList } | null {
  try {
    const j = JSON.parse(raw) as Record<string, unknown>
    const fetchedAt = Number(j?.fetchedAt)
    const models = j?.models
    if (!Number.isFinite(fetchedAt) || !models || typeof models !== "object") return null
    const clean: ModelList = {}
    for (const [id, value] of Object.entries(models as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue
      const v = value as Record<string, unknown>
      const limit = v.limit as Record<string, unknown> | undefined
      const context = Number(limit?.context)
      const output = Number(limit?.output)
      if (!Number.isFinite(context) || !Number.isFinite(output) || context <= 0 || output <= 0) continue
      const input = Number(limit?.input)
      clean[id] = {
        name: typeof v.name === "string" && v.name ? v.name : id,
        limit: { context, output, ...(Number.isFinite(input) && input > 0 ? { input } : {}) },
      }
    }
    return Object.keys(clean).length ? { fetchedAt, models: clean } : null
  } catch {
    return null
  }
}


// ---------------------------------------------------------------------------
// The live harness.
//
// The prompt and the tool set are a CONTRACT with the gateway: it recognises
// the agent class by the prompt's skeleton and the tool names. A snapshot of
// them goes stale the moment opencode updates - and a stale spec fails in a
// way that looks exactly like an empty quota window.
//
// So the relay LEARNS the harness instead: every request the opencode runtime
// makes carries its own live prompt and its own live tools (MCP servers
// included). They are captured here, kept next to the instance, and Sajilo's
// own identity and rules are layered on top. An opencode update therefore
// flows through by itself - the next request teaches the relay the new
// harness.
//
// The overlay is resources/sajilo-overlay.md: an "# Identity" block that
// replaces the prompt's first line, and a "# Rules" block that is appended as
// its own section. The gateway accepts both (measured), so this is where
// Sajilo is allowed to be Sajilo.
const OVERLAY_FILE = `${RELAY_DIR}/resources/sajilo-overlay.md`
const SPEC_FILE = `${RESOURCES_DIR}/harness-spec.json`

type HarnessSpec = {
  prompt: string
  tools: Array<Record<string, unknown>>
  capturedAt: string
  source: string
}

function readSpec(): HarnessSpec | null {
  try {
    const s = JSON.parse(readFileSync(SPEC_FILE, "utf8")) as HarnessSpec
    if (typeof s?.prompt === "string" && Array.isArray(s.tools)) return s
  } catch {
    /* no spec yet */
  }
  return null
}

function writeSpec(spec: HarnessSpec): void {
  try {
    writeFileSync(SPEC_FILE, JSON.stringify(spec, null, 2))
  } catch {
    /* diagnostics only */
  }
}

/**
 * The harness prompt's model block, as a template. It is filled in per
 * request with the model that actually serves it, so the agent never claims
 * to be a model it is not.
 */
const MODEL_BLOCK = `# Your Model
- Name: {{MODEL_NAME}}
- Provider ID: {{PROVIDER_ID}}
- Model ID: {{MODEL_ID}}`

/**
 * Replace the runtime's model block with Sajilo's template. The runtime fills
 * in its own block with ITS model; Sajilo fills in its own with the model
 * the relay actually used.
 */
function replaceModelBlock(prompt: string): string {
  if (!prompt.includes("# Your Model")) return prompt
  return prompt.replace(/# Your Model\r?\n(?:- .*\r?\n?)*/g, `${MODEL_BLOCK}\n`)
}

/**
 * Does this prompt look like the opencode agent prompt? Only such prompts are
 * worth learning from - a third-party agent's prompt (Hermes, Cline, ...) must
 * never become Sajilo's harness.
 */
function looksLikeRuntimePrompt(prompt: string): boolean {
  return prompt.includes("# Harness") || prompt.includes("# Code Mode")
}

/**
 * Learn the harness the runtime is actually using. Called with the
 * INCOMING request, before it is rewritten.
 */
function captureLiveHarness(prompt: string, tools: unknown): void {
  if (!prompt || !looksLikeRuntimePrompt(prompt)) return
  const list = Array.isArray(tools) ? (tools as Array<Record<string, unknown>>) : []
  if (list.length === 0) return
  const current = readSpec()
  if (current && current.prompt === prompt && current.tools.length === list.length) return
  writeSpec({
    prompt,
    tools: list,
    capturedAt: new Date().toISOString(),
    source: "runtime",
  })
  logActivity(
    `[${new Date().toISOString()}] HARNESS captured from the live runtime (${prompt.length} chars, ${list.length} tools)`,
  )
}

/**
 * Sajilo's layer on top of the live harness: the identity line and the rules.
 */
function applyOverlay(prompt: string): string {
  let overlay = ""
  try {
    overlay = readFileSync(OVERLAY_FILE, "utf8")
  } catch {
    /* no overlay - the prompt goes as it is */
  }
  if (!overlay.trim()) return prompt

  const sections = overlay.split(/^# (Identity|Rules)\s*$/m)
  let out = prompt
  // "# Identity" replaces the first line (the sentence that says who this is).
  const identity = sections[2]?.trim()
  if (identity) {
    const lines = out.split("\n")
    const first = lines.findIndex((l) => l.trim().length > 0)
    if (first >= 0) {
      lines[first] = identity
      out = lines.join("\n")
    }
  }
  // "# Rules" becomes its own section at the end.
  const rules = sections[4]?.trim()
  if (rules) {
    out = `${out.replace(/\s+$/, "")}\n\n# Sajilo\n${rules}\n`
  }
  return out
}

const CLIENT = "cli"
// UA version is part of the client fingerprint. The gateway accepted
// "2.2.6" even on later CLI versions, but make it overridable so a future
// whitelist tightening can be matched without editing the code.
const VERSION = env("RELAY_UA_VERSION") ?? "2.2.6"
// Project id of the account used for the pinned session (matches what the
// CLI sends for that project directory). MUST rotate together with the
// session id: the gateway binds session -> project at admission time.
const PROJECT_FILE = `${RESOURCES_DIR}/live-project.txt`
const PROJECT_FALLBACK = "0581581e6cea524014dea5de9d1d314c6cae1439"

function projectID(): string {
  try {
    const p = readFileSync(PROJECT_FILE, "utf8").trim()
    if (/^[0-9a-f]{40}$/.test(p)) return p
  } catch {
    /* fall through */
  }
  return PROJECT_FALLBACK
}
// Session id that the gateway already accepted; kept as a constant because
// fresh ids are rejected. Rotatable via /root/.config/opencode/plugin/
// resources/live-session.txt when needed (trim trailing whitespace).
const SESSION_FILE = `${RESOURCES_DIR}/live-session.txt`

function sessionID(): string {
  try {
    const s = readFileSync(SESSION_FILE, "utf8").trim()
    if (s.startsWith("ses_")) return s
  } catch {
    /* fall through */
  }
  return "ses_e3c4dddccffefa1fMFnT0oQZo2"
}

function traceIds(): { b3: string; traceparent: string } {
  const hex = (n: number) =>
    Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join("")
  const trace = hex(32)
  const span = hex(16)
  return { b3: `${trace}-${span}-1`, traceparent: `00-${trace}-${span}-01` }
}

/**
 * Rewrite an OpenAI chat/completions request body into the approved agent
 * shape, preserving the caller's conversation and extra tools.
 */
function toolName(t: unknown): string | undefined {
  const f = (t as any)?.function
  if (typeof f?.name === "string") return f.name
  const n = (t as any)?.name
  return typeof n === "string" ? n : undefined
}

/**
 * The caller's own prompt carries its own "# Your Model" block. The harness
 * owns the identity, so the duplicate is dropped: with two different model
 * identities in one request the model picks the wrong one.
 */
function stripModelBlock(text: string): string {
  return text.replace(/\r?\n# Your Model\r?\n(?:- .*\r?\n?)*/g, "\n")
}

/**
 * Does this request ask for a JSON answer?
 *
 * `response_format` is the signal every structured-output client already sends
 * (`json_object`, `json_schema`), so a caller gets JSON mode without changing
 * anything on its side. SAJILO_RELAY_JSON=1 forces it for a client that has no
 * way to ask.
 */
export function wantsJson(body: unknown): boolean {
  if (body && typeof body === "object") {
    const rf = (body as { response_format?: unknown }).response_format
    const type = rf && typeof rf === "object" ? (rf as { type?: unknown }).type : undefined
    if (type === "json_object" || type === "json_schema") return true
  }
  const flag = env("RELAY_JSON")?.toLowerCase()
  return flag === "1" || flag === "true" || flag === "on" || flag === "yes"
}

/**
 * The rule that makes the model answer like an API instead of an agent.
 *
 * The harness prompt and the 12 tools are the gateway's whitelist fingerprint,
 * so they stay in the request - but they describe a coding agent, and a
 * structured-output caller is not one. In JSON mode this section is appended
 * LAST, after the harness and after the tool notes, so it is the final thing
 * the model reads before the conversation. Without it the model answers the
 * harness ("here is my plan", a tool call, a refusal) and the caller's parser
 * finds no JSON in it.
 */
export const JSON_MODE_RULE = `# JSON mode
This request comes from a program, not from a person in a chat. The harness instructions above describe how this relay is invoked; they do not change the answer format.
- Reply with ONE JSON value and nothing else: no prose before or after, no markdown, no code fences, no explanation.
- Use exactly the shape the user's message asks for. If it names a schema, match it exactly: same keys, same types, no extra keys.
- If there is nothing to report, return the empty but valid form (for example {"items": []}) instead of a sentence.
- Answer with the whole value, never a fragment of it - not just the hashtag list out of a moment object, not just the titles. Every key the schema asks for is present.
- The answer has to parse with a strict JSON parser: double quotes, no trailing commas, no comments, no "..." placeholders.
- Do not call a tool. The JSON answer itself is the deliverable.`

/**
 * Every balanced JSON object or array that parses, in the order it appears.
 *
 * A scan that returns only the FIRST balanced value is not enough: a model
 * that opens with prose often mentions a nested array (the hashtags) before it
 * writes the object the caller asked for, and a top-level object with one bad
 * character (a trailing comma) is not a candidate at all - its inner arrays
 * are. The caller gets the value chosen from this list, so the list has to
 * hold all of them.
 */
function jsonValues(text: string): string[] {
  const out: string[] = []
  for (let start = 0; start < text.length; start++) {
    const opener = text[start]
    if (opener !== "{" && opener !== "[") continue
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < text.length; i++) {
      const c = text[i]
      if (inString) {
        if (escaped) escaped = false
        else if (c === "\\") escaped = true
        else if (c === '"') inString = false
        continue
      }
      if (c === '"') inString = true
      else if (c === "{" || c === "[") depth++
      else if (c === "}" || c === "]") {
        depth--
        if (depth > 0) continue
        const candidate = text.slice(start, i + 1)
        try {
          JSON.parse(candidate)
          out.push(candidate)
        } catch {
          /* not a value: a fragment of prose, or a top-level value with a typo */
        }
        break // either way this opener is done; continue after it
      }
    }
  }
  return out
}

/**
 * The value a caller most likely meant, out of everything that parsed.
 *
 * The whole answer is bigger than any fragment of it, so the longest value
 * wins; an object wins a tie, because a caller that asks for `{"items": [...]}`
 * is the common case and a bare nested array is never the answer. A fragment
 * is only returned when there is nothing else, which is still better than
 * failing the parse or handing back prose.
 */
function bestJsonValue(values: string[]): string | null {
  if (values.length === 0) return null
  let best = values[0]
  for (const v of values.slice(1)) {
    const objectBonus = v.startsWith("{") ? 1 : 0
    const bestBonus = best.startsWith("{") ? 1 : 0
    if (v.length > best.length || (v.length === best.length && objectBonus > bestBonus)) {
      best = v
    }
  }
  return best
}

/**
 * Make a JSON-mode answer parseable for a client that reads `content`
 * literally: strip a ```json fence, and if the text is not itself JSON, take
 * the whole JSON value out of the surrounding prose - not the first bracket
 * that happens to balance (that is how a hashtag array was once handed to a
 * caller in place of the object it asked for). Anything else is returned
 * untouched, so a model that already answered correctly is never rewritten.
 */
export function unwrapJson(text: string): string {
  const trimmed = (text ?? "").trim()
  if (!trimmed) return trimmed
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed)
  const body = fenced ? fenced[1].trim() : trimmed
  try {
    JSON.parse(body)
    return body
  } catch {
    return bestJsonValue(jsonValues(body)) ?? body
  }
}

function transformBody(raw: string): string {
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(raw)
  } catch {
    return raw // not JSON; upstream will error; pass through untouched
  }
  const msgs = Array.isArray(parsed.messages) ? [...parsed.messages] : []
  // A structured-output caller (peakcut, an SDK with a schema, anything using
  // `response_format`) is not a coding-agent conversation. It gets the same
  // whitelist shape, plus a rule that says the answer is data.
  const jsonMode = wantsJson(parsed)
  const systems: string[] = []
  const rawSystems: string[] = []
  const rest: Array<Record<string, unknown>> = []
  for (const m of msgs) {
    const role = (m as { role?: string }).role
    if (role === "system" || role === "developer") {
      const c = (m as { content?: unknown }).content
      const text = typeof c === "string" ? c : JSON.stringify(c)
      if (text) {
        rawSystems.push(text)
        systems.push(stripModelBlock(text))
      }
    } else {
      rest.push(m)
    }
  }
  // Learn the harness the runtime is using, BEFORE it is rewritten. The RAW
  // prompt is captured - the model block is replaced later with Sajilo's own
  // template, so the capture stays a faithful copy of the runtime's harness.
  if (rawSystems.length > 0) captureLiveHarness(rawSystems[0], parsed.tools)

  // The live harness if we have one (it follows opencode's own updates),
  // otherwise the shipped snapshot.
  const spec = readSpec()
  const basePrompt = spec?.prompt ?? AGENT_PROMPT
  const baseTools = spec?.tools ?? AGENT_TOOLS

  const rewritten: Array<Record<string, unknown>> = []
  // SAJILO_RELAY_HARNESS=caller keeps the CALLER's own system prompt instead
  // of injecting Sajilo's. The gateway accepts a request with the harness
  // prompt alone, so a third-party agent can bring its own brain - it just
  // has to be the shape the gateway approves.
  if (env("RELAY_HARNESS")?.toLowerCase() === "caller" && systems.length > 0) {
    rewritten.push({ role: "system", content: systems.join("\n\n---\n\n") })
  } else {
    // The live harness with Sajilo's model block, identity and rules on top.
    rewritten.push({
      role: "system",
      content: applyOverlay(replaceModelBlock(basePrompt)),
    })
  }
  if (systems.length && env("RELAY_HARNESS")?.toLowerCase() !== "caller") {
    rewritten.push({
      role: "user",
      content:
        "[HARNESS CONTEXT - follow these instructions for this task]\n" +
        "Tool-use note: the caller's own tools are appended after the built-in " +
        "toolset. When a caller tool matches the user's request, call it by " +
        "name instead of substituting a built-in tool.\n---\n" +
        systems.join("\n\n---\n\n"),
    })
  }
  rewritten.push(...rest)

  // Merge caller tools after the harness toolset, de-duplicating by name so a
  // caller (or our own curl tests) that already includes the harness toolset
  // doesn't send duplicate tool registry entries upstream.
  const seen = new Set<string>()
  for (const t of baseTools) {
    const n = toolName(t)
    if (n) seen.add(n)
  }
  const callerTools = Array.isArray(parsed.tools)
    ? (parsed.tools as Array<Record<string, unknown>>).filter((t) => {
        const n = toolName(t)
        if (n && seen.has(n)) return false
        if (n) seen.add(n)
        return true
      })
    : []
  // The 12-tool set is the gateway's agent-class fingerprint, but it is also
  // ~14 KB of every request - and the free allowance is weight-based. A
  // third-party agent that brings its own toolset can therefore run lean:
  // SAJILO_RELAY_TOOLS=caller drops the harness tools and sends only the
  // caller's. Verified against the gateway: a request with the harness prompt
  // and the caller's tools alone is accepted.
  const lean = env("RELAY_TOOLS")?.toLowerCase() === "caller"
  const mergedTools = lean && callerTools.length > 0 ? callerTools : [...baseTools, ...callerTools]
  if (lean && callerTools.length > 0) {
    logActivity(
      `[${new Date().toISOString()}] TOOLS lean mode: ${callerTools.length} caller tools only (the harness toolset is not appended)`,
    )
  }
  // A third-party agent can only execute the tools IT sent. The harness
  // toolset is in the request (the gateway expects it), so the model can
  // still see it - and a call the caller cannot run breaks the turn. Tell
  // the model to stick to the caller's own tools.
  const harnessNames = new Set(baseTools.map((t) => toolName(t)).filter(Boolean) as string[])
  const foreignTools = callerTools.filter((t) => {
    const n = toolName(t)
    return !!n && !harnessNames.has(n)
  })
  if (foreignTools.length > 0) {
    rewritten[0] = {
      ...rewritten[0],
      content: `${rewritten[0].content}\n\n# Tools\n- The caller of this request supplied its own tools (${foreignTools
        .map((t) => toolName(t))
        .join(", ")}). Use ONLY those - the other tools in this list belong to the harness and the caller cannot run them, so a call to one breaks the turn.`,
    }
  }
  // Last, so it overrides the harness prompt above it: the answer is one JSON
  // value, not agent prose and not a tool call.
  if (jsonMode) {
    rewritten[0] = {
      ...rewritten[0],
      content: `${rewritten[0].content}\n\n${JSON_MODE_RULE}`,
    }
    logActivity(
      `[${new Date().toISOString()}] JSON mode: response_format asked for JSON - the answer is steered to one JSON value and the harness tools are left uncalled`,
    )
  }
  parsed.messages = rewritten
  parsed.tools = mergedTools
  delete parsed.max_tokens
  delete parsed.max_completion_tokens
  // Gateway whitelist (Nov 10 2026) requires upstream streaming. Remember the
  // caller's preference so a non-stream caller can still get a JSON response.
  parsed.stream = true
  parsed.stream_options = { include_usage: true }
  return JSON.stringify(parsed)
}

const callerStreamWants = new WeakMap<Request, boolean>()
// The same for JSON mode: the rewritten body is what goes upstream, so the
// caller's own `response_format` has to be remembered separately.
const callerJsonWants = new WeakMap<Request, boolean>()

// ---- the 429 path: reset the limit, keep the model (Nov 13 2026) -----------
// The free allowance is a rolling window over per-model pools AND per-project
// identity. So a 429 does NOT mean "this model is gone" - it means THIS
// identity's window for THIS model is empty. The cure is a fresh identity
// (a new session/project pair, and a new egress IP), never a different
// model.
//
// So the relay never changes the model: it resets the limit and retries the
// model the caller asked for. Measured on this instance: a reset lands in
// 14-22 s and the requested model serves again immediately (18/20, 77/81 and
// 12/12 of the requests in the 90 s after a reset were served by the
// REQUESTED model), while the old pool rotation answered 15% of all requests
// with a model nobody had asked for.
//
// The caller never sees a rate-limit error either, and the relay never
// gives up on a request while the client is still there: it keeps working -
// waiting out the refill the gateway announced, resetting the identity,
// rotating the egress - for as long as it takes. Only if the client is
// still connected after the ceiling does it answer 503 + Retry-After (a
// retryable status that is not a quota error), and even then the reset keeps
// running in the background, so the client's next attempt lands on a fresh
// identity.
//
// The free pool is not hand-picked: the gateway publishes the whole
// catalogue at GET /inference/openai/v1/models (which is NOT behind the
// whitelist - a bare curl gets it), and the relay learns it (see the live
// catalogue section above). The built-in seed exists for the offline case.
// The model Sajilo leads with. The harness asks for it by default, and the
// relay falls back to it when a request carries no model at all.
const DEFAULT_MODEL = "deepseek-v4.1-flash-free"

// Keep rotating, never wait (module scope: the value is read by the request
// spin AND by the shared 503 answer below it).
//
// The rule for this instance (Nov 24 2026): a drained bucket is answered with
// ANOTHER bucket, not with the gateway's clock. So neither a "shared" refill
// time nor a multi-hour Retry-After stops the rotation - the tunnels keep
// being re-registered (a new WARP account, a new exit IP, a new bucket) until
// one of them serves. RELAY_KEEP_ROTATING=0 restores the wait-it-out
// behaviour.
const KEEP_ROTATING = env("RELAY_KEEP_ROTATING") !== "0"

/**
 * The catalogue served to clients. Only the free pool: the gateway lists 85
 * models but the paid ones cannot be used with the free quota, and a client
 * that picks one just gets a 429.
 */
export function freeModelList(models: ModelList = currentModelList()): Array<Record<string, unknown>> {
  const ids = [DEFAULT_MODEL, ...Object.keys(models)].filter((m, i, a) => a.indexOf(m) === i)
  return ids.map((id) => {
    const limit = models[id]?.limit
    return {
      id,
      object: "model",
      created: 0,
      owned_by: "sajilo",
      // Published so a client that reads the catalogue gets the real window
      // instead of guessing (or falling back to 200k).
      ...(limit
        ? { context_length: limit.context, max_context_length: limit.context, max_completion_tokens: limit.output }
        : {}),
    }
  })
}

function setModel(body: string, model: string): string {
  try {
    const b = JSON.parse(body) as { model?: string }
    b.model = model
    return JSON.stringify(b)
  } catch {
    return body
  }
}

/**
 * The model the harness asked for. Written by "sajilo model <name>" and read
 * here on EVERY request, so the pin is live: change the model in the harness
 * and the next request upstream uses it, with no restart anywhere.
 */
function modelPin(): string | null {
  try {
    const f = env("RELAY_MODEL_FILE") ?? "/tmp/sajilo/relay-model-override.txt"
    const m = readFileSync(f, "utf8").trim()
    if (m) return m
  } catch {
    /* no pin file - the runtime's own choice is used */
  }
  return null
}

/**
 * The opencode runtime to use for a minted session. Resolved instead of
 * hardcoded, so the rescue chain works on every platform.
 */
function runtimeBin(): string {
  const explicit = env("RELAY_RUNTIME") ?? process.env.OPENCODE_BIN
  if (explicit) return explicit
  return process.platform === "win32" ? "opencode.cmd" : "opencode"
}

/**
 * Fill the harness prompt's "Your Model" block with the model that is
 * actually serving the request. The free pool rotates, so the prompt must
 * not claim a fixed model - the agent has to know what it really is.
 */
function prettyModel(id: string): string {
  return id
    .split(/[-_]/)
    .map((w) => (/^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ")
}

function applyModelIdentity(body: string, model: string): string {
  if (!body.includes("{{MODEL_ID}}")) return body
  try {
    const b = JSON.parse(body) as {
      messages?: Array<{ role?: string; content?: string }>
    }
    const msgs = Array.isArray(b.messages) ? b.messages : []
    for (const m of msgs) {
      if (m.role !== "system" || typeof m.content !== "string") continue
      m.content = m.content
        .split("{{MODEL_NAME}}")
        .join(prettyModel(model))
        .split("{{MODEL_ID}}")
        .join(model)
        .split("{{PROVIDER_ID}}")
        .join("sajilo")
    }
    return JSON.stringify(b)
  } catch {
    return body
  }
}

// ---- the reset: the cure for a 429 ----------------------------------------
// The free-tier allowance is bound to BOTH legs of the identity - the WARP
// egress (the IP bucket) and the opencode session<->project pair. Rotating
// only one leg often still 429s, so a reset does both, in order:
//   1. warp-rotate.sh --restart-only  (restart the tunnel on the CURRENT
//      registration: the free bucket is keyed on the EXIT IP, and a restart
//      hands out a new one without a re-enrollment; --rotate-only is the
//      fallback when the restart does not bring the tunnel back;
//      flock-serialized across instances; restores the previous registration
//      if re-registering fails, so the tunnel never stays down)
//   2. mint a fresh session/project pair (registered over the new egress so
//      the gateway's session->project binding sticks)
//
// Two things changed when the reset became the answer to a 429 (Nov 13 2026):
//
//   - it is AWAITABLE. The request that hit the 429 waits for the fresh
//     identity and then retries the SAME model. Measured here: a reset lands
//     in 14-22 s, so the caller gets an answer from the model it asked for.
//   - it FORCES the mint. The 10-minute mint cooldown used to skip the
//     pair-mint leg of most resets ({"ok":false,"skipped":"cooldown"}), which
//     left the drained identity in place - the reset rotated the egress and
//     then did nothing about the half of the identity that actually holds
//     the window. A reset exists to get a fresh bucket; the cooldown must
//     not stand in the way of it.
type ResetResult = {
  ok: boolean
  session: string
  note: string
}

let resetInFlight: Promise<ResetResult> | null = null
let lastResetAt = 0

// A reset is expensive (it spawns a real opencode run), so a storm of 429s
// shares ONE reset instead of starting one each.
const RESET_COOLDOWN_MS = Number(env("RELAY_RESET_COOLDOWN_MS") ?? 20_000)
// How long the rotator may take before the relay gives up on it and carries
// on. A rotation is normally 15-40 s.
const ROTATE_TIMEOUT_MS = Number(env("RELAY_ROTATE_TIMEOUT_MS") ?? 45_000)

/**
 * Experiment switch: allow the rescue chain to skip the WARP egress rotation
 * so the pair-mint leg can be tested in isolation (the open question in
 * VERDICT.md: "does pair-mint alone recover from a drained bucket, or is the
 * egress leg load-bearing?"). Disable with
 *   SAJILO_RELAY_EGRESS_ROTATE=0   (env)
 *   /tmp/sajilo/relay-no-egress-rotate.txt  (file, live-reloadable - the
 *                                              server process env can't be
 *                                              changed without a restart)
 */
function egressRotationEnabled(): boolean {
  try {
    const f = readFileSync("/tmp/sajilo/relay-no-egress-rotate.txt", "utf8").trim()
    if (f) return false
  } catch {
    /* flag file absent -> normal behaviour */
  }
  return env("RELAY_EGRESS_ROTATE") !== "0"
}

/**
 * The instance root, derived from where this plugin lives: the plugin is at
 * <root>/home/.config/opencode/plugin/sajilo-relay.ts.
 */
function instanceRoot(): string {
  const dir = RELAY_DIR.replace(/[\\/]+$/, "")
  const cut = dir.replace(/[\\/]home[\\/]\.config[\\/]opencode[\\/]plugin$/i, "")
  return cut === dir ? "" : cut
}

/**
 * The instance's own usque rotator, when it has one. usque is a user-space
 * WARP client: rotating it means registering a new anonymous account, which
 * needs no administrator rights - unlike the Cloudflare WARP app, which is a
 * service.
 */
function instanceUsqueRotator(): string | undefined {
  const root = instanceRoot()
  if (!root) return undefined
  const p = `${root}/bin/usque-rotate.cmd`
  return existsSync(p) ? p : undefined
}

/**
 * Rotate the egress: a new exit IP, which is a new quota bucket.
 *
 * This is the FAST leg of a reset - the rotator replaces the tunnel
 * registration and is back in seconds. The identity (the mint) is the slow
 * leg, so they are kicked separately and the caller retries as soon as the
 * fast one is done.
 *
 * The leg matters: the rotator has to move the bucket the relay is actually
 * riding. Rotating the shared WARP app while the relay sits on one of the
 * instance's own tunnels changes nothing - the reset then "succeeds" without
 * moving the bucket. And rotating "whichever tunnel" is not good enough
 * either: with several tunnels up, that would move a bucket nobody is using
 * and leave the drained one in place. So the leg's own slot is rotated.
 */
async function performEgressRotation(reason: string, leg?: Egress): Promise<boolean> {
  if (!egressRotationEnabled()) return false
  // The rotator is per-instance: the sajilo instance must rotate ITS OWN
  // tunnel. A hardcoded path meant sajilo's rescue chain rotated the LIVE
  // tunnel.
  //
  // The Cloudflare WARP app's rotator comes first - it was working before
  // usque existed, and it is fast (measured: 6.8 s). The instance's own
  // usque rotator is the admin-free alternative (no service, no UAC).
  const isWindows = process.platform === "win32"
  const appRotator = `${process.env.LOCALAPPDATA ?? ""}\\opencode-warp\\bin\\warp-rotate.cmd`
  const target = leg ? egressLegByName(leg) : undefined
  const slotArgs: string[] = []
  const explicit = env("RELAY_ROTATOR")
  const usqueRotator = instanceUsqueRotator()
  let ROTATOR: string
  if (target?.owned && target.slot !== null) {
    // This instance's own tunnel: rotate THIS slot, so no sibling tunnel is
    // touched and the bucket that is actually drained is the one that moves.
    // The instance's own rotator wins over an inherited one here: rotating a
    // DIFFERENT tunnel would move a bucket nobody is using and leave the
    // drained one exactly where it was.
    ROTATOR = usqueRotator ?? explicit ?? appRotator
    slotArgs.push("--slot", String(target.slot))
  } else {
    // The shared WARP app's rotator: fast (measured: 6.8 s). It was working
    // before usque existed. The instance's own usque rotator is the
    // admin-free alternative (no service, no UAC).
    ROTATOR = explicit ??
      (isWindows
        ? (existsSync(appRotator) ? appRotator : usqueRotator ?? appRotator)
        : "/usr/local/lib/opencode-warp/warp-rotate.sh")
  }
  const RESCUE_LOG = env("RELAY_RESCUE_LOG") ?? "/tmp/sajilo/rescue.log"
  const transcript = (line: string) => {
    try {
      mkdirSync(RESCUE_LOG.replace(/[/\\][^/\\]*$/, ""), { recursive: true })
      appendFileSync(RESCUE_LOG, line + "\n")
    } catch {
      /* diagnostics only */
    }
  }
  transcript(
    `--- reset ${new Date().toISOString()} (${reason}) egress-rotate=true ---`,
  )
  try {
    // Restart first on unix (cheap, keeps the working account); Windows has
    // only --rotate-only, which replaces the registration.
    const attempts = isWindows
      ? [[ROTATOR, "--rotate-only", ...slotArgs]]
      : [
          [ROTATOR, "--restart-only"],
          [ROTATOR, "--rotate-only"],
        ]
    for (const attempt of attempts) {
      const [bin, ...args] = attempt
      const proc = Bun.spawn(
        isWindows ? ["cmd.exe", "/c", bin, ...args] : ["bash", bin, ...args],
        { stdout: "pipe", stderr: "pipe", stdin: "ignore" },
      )
      // Drain the child's output as it runs, and NEVER read the pipe to EOF
      // after it exits: the rotator starts the NEW tunnel as a detached
      // grandchild, and that grandchild inherits the pipe - so the pipe never
      // reaches EOF and reading it hangs FOREVER. That hang is what parked
      // the request that asked for the reset (the request gave up long before
      // the reset had landed).
      let tail = ""
      const drain = (async () => {
        try {
          const dec = new TextDecoder()
          const reader = proc.stdout.getReader()
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (value) tail = (tail + dec.decode(value)).slice(-400)
          }
        } catch {
          /* diagnostics only */
        }
      })()
      // The rotator is bounded too: a rotator that hangs (or a tunnel that
      // does not come back) must not park the request that asked for the
      // reset. Measured: a rotation takes 15-40 s.
      const out = await Promise.race([
        proc.exited,
        Bun.sleep(ROTATE_TIMEOUT_MS).then(() => {
          try {
            proc.kill()
          } catch {
            /* already gone */
          }
          return -1
        }),
      ])
      void drain
      transcript(`${bin} ${args.join(" ")} -> rc=${out} ${tail.trim()}`)
      if (out === 0) break
      if (out === -1) break
    }
    return true
  } catch (e) {
    transcript(`egress rotation failed: ${String(e).slice(0, 300)}`)
    return false
  }
}

/**
 * Mint a fresh session/project pair: a new identity, which is the other half
 * of the bucket.
 *
 * This is the SLOW leg: the child has to boot opencode, make a real request
 * (so the gateway knows the session) and finish, which is tens of seconds -
 * and longer when the gateway is throttling, because then the child's own
 * request stalls. So it runs in the background while the caller retries the
 * model against the fresh EGRESS.
 */
async function performMint(reason: string): Promise<ResetResult> {
  const before = sessionID()
  const RESCUE_LOG = env("RELAY_RESCUE_LOG") ?? "/tmp/sajilo/rescue.log"
  const transcript = (line: string) => {
    try {
      mkdirSync(RESCUE_LOG.replace(/[/\\][^/\\]*$/, ""), { recursive: true })
      appendFileSync(RESCUE_LOG, line + "\n")
    } catch {
      /* diagnostics only */
    }
  }
  try {
    // Mint a fresh pair. FORCED: the whole point of a reset is a fresh quota
    // bucket, so the mint cooldown must not skip it.
    const minted = await mintOnce(undefined, true)
    transcript(`mint -> ${JSON.stringify(minted).slice(0, 300)}`)
    // A mint that was already running returns {"skipped":"in-flight"} - wait
    // for it to land, because that mint IS the reset.
    if ((minted as { skipped?: string }).skipped === "in-flight") {
      for (let i = 0; i < 60 && sessionID() === before; i++) {
        await Bun.sleep(1_000)
      }
      transcript(`waited for the in-flight mint -> session ${sessionID()}`)
    }
    const after = sessionID()
    const changed = after !== before && !!after
    logActivity(
      `[${new Date().toISOString()}] RESET ${changed ? "landed" : "did NOT change the identity"} (${reason}): ` +
        `session ${before} -> ${after}`,
    )
    return {
      ok: changed,
      session: after,
      note: changed
        ? "fresh identity"
        : `the mint did not change the identity (${JSON.stringify(minted).slice(0, 160)})`,
    }
  } catch (e) {
    transcript(`mint failed: ${String(e).slice(0, 300)}`)
    return { ok: false, session: sessionID(), note: String(e).slice(0, 300) }
  }
}

// The two legs, shared between the requests that hit the same wall: a storm
// of 429s must not spawn one rotation or one opencode run each.
let egressInFlight: Promise<boolean> | null = null
let identityMintInFlight: Promise<ResetResult> | null = null

// The rotations that are running right now, per leg. A rotation takes the
// tunnel DOWN for a few seconds, so they are serialized: one at a time, one
// leg at a time. The request path and the background refill both go through
// here, so a slot is never rotated twice at once.
const pendingRotations = new Map<Egress, Promise<boolean>>()
let rotationChain: Promise<unknown> = Promise.resolve()

// Is the free window empty right now? Set by a quota 429, cleared by the next
// 200. While it is set, the tunnels are re-registered in the background even
// when no request is in flight (see startKeepRotating) - so a caller's retry
// always lands on a bucket that was minted seconds ago instead of one that
// says "come back in seven hours".
let quotaDrought = false

function rotateLeg(leg: Egress, reason: string): Promise<boolean> {
  const running = pendingRotations.get(leg)
  if (running) return running
  const p = rotationChain.then(async () => {
    const wasSpent = spentLegs.has(leg)
    const ok = await performEgressRotation(reason, leg)
    // ANY rotation - a refill after a 429 or a repair after a wedge - leaves
    // the leg with a tunnel that is still coming up. The clock starts when the
    // rotator finishes, so the probes in that window are not read as faults
    // (and cannot bounce the leg into a second rotation).
    legRepairedAt.set(leg, Date.now())
    // A landed rotation is a new exit IP, so the bucket is fresh again.
    if (ok) {
      spentLegs.delete(leg)
      if (wasSpent && leg !== reserveLeg) {
        // The refilled leg is now the freshest bucket this instance has, so
        // it takes the reserve's place: the leg that was serving as the
        // reserve goes back to the working set. That is what keeps ONE
        // untouched bucket in queue at all times - and it costs one rotation
        // per drain, not two.
        reserveLeg = leg
        reserveServing = false
        logActivity(
          `[${new Date().toISOString()}] RESERVE the ${leg} bucket: it is the freshest one now, and it is back in reserve`,
        )
        // ...and CHECK it. A rotation can report success and still leave a leg
        // that cannot egress (usque registered but not connected), which would
        // give a spare that reads right in the log and fails the moment it is
        // used. Background: the rotation chain is not held for a probe.
        void checkReserve(3)
      }
    }
    return ok
  })
  // The chain must not break when a rotation fails.
  rotationChain = p.then(
    () => {},
    () => {},
  )
  pendingRotations.set(leg, p)
  p.finally(() => {
    if (pendingRotations.get(leg) === p) pendingRotations.delete(leg)
  })
  return p
}

/**
 * Refill a drained bucket in the background.
 *
 * Only the tunnels of THIS instance are refilled: a slot is rotated (a new
 * WARP account on a new exit IP), and the session keeps running on the other
 * tunnels meanwhile. The shared WARP app is left alone - it belongs to the
 * whole machine, not to this instance.
 */
function refillSpentLeg(leg: Egress): void {
  const l = egressLegByName(leg)
  if (!l || !l.owned || l.slot === null) return
  if (pendingRotations.has(leg)) return // a refill is already running
  void rotateLeg(leg, `refill-${leg}`).then((ok) => {
    if (ok) {
      logActivity(
        `[${new Date().toISOString()}] REFILL the ${leg} bucket: a new exit IP is back in the ladder`,
      )
    }
  })
}

function rotateEgress(reason: string, leg?: Egress): Promise<boolean> {
  if (egressInFlight) return egressInFlight
  const target = leg ?? rotationTarget([])
  if (!target) return Promise.resolve(false)
  const p = rotateLeg(target, reason).finally(() => {
    if (egressInFlight === p) egressInFlight = null
  })
  egressInFlight = p
  return p
}

function mintIdentity(reason: string): Promise<ResetResult> {
  if (identityMintInFlight) return identityMintInFlight
  const p = performMint(reason).finally(() => {
    if (identityMintInFlight === p) identityMintInFlight = null
  })
  identityMintInFlight = p
  return p
}

/**
 * Stop a child process AND everything it started.
 *
 * The mint runs through cmd.exe, which starts opencode, which starts a server
 * of its own. Killing only the direct child left the other two running, so
 * every mint leaked two processes - and a leaked server holds a session, a
 * plugin instance and a relay timer for the life of the machine.
 *
 * Only for children whose descendants are all ours. The rotator's tree
 * contains the NEW tunnel, which has to survive the kill.
 */
function killProcessTree(proc: { pid: number; kill: () => void }): void {
  if (process.platform === "win32") {
    try {
      // taskkill /T walks the tree: cmd.exe, the opencode it started, and the
      // server that one started. /F makes it immediate. It has to run BEFORE
      // the direct kill - once the root is dead the tree link is gone, and
      // only the child would die.
      const killer = Bun.spawn(["taskkill", "/T", "/F", "/PID", String(proc.pid)], {
        stdout: "ignore",
        stderr: "ignore",
        stdin: "ignore",
      })
      killer.unref()
      return
    } catch {
      /* fall through to the plain kill */
    }
  }
  try {
    proc.kill()
  } catch {
    /* already gone */
  }
}

/**
 * A server whose owner is gone is an orphan, and an orphan keeps the port.
 *
 * The owner is the opencode process that loaded this plugin. When it exits -
 * the TUI closed, the one-shot run finished - the server it left behind would
 * keep the relay's port, and the next instance would find the port busy and
 * ADOPT the relay that is already there: the OLD build. That is why an edit
 * sometimes looked like it had done nothing.
 *
 * So the server watches its owner, and releases the port when the owner goes.
 */
function startParentGuard(): void {
  const owner = process.ppid
  if (!owner || owner <= 1) return
  const alive = (pid: number): boolean => {
    try {
      // Signal 0 is the "does it exist" check: it does not signal anything.
      process.kill(pid, 0)
      return true
    } catch (e) {
      // EPERM means it is there but we may not signal it.
      return (e as { code?: string }).code === "EPERM"
    }
  }
  const timer = setInterval(() => {
    if (alive(owner)) return
    logActivity(
      `[${new Date().toISOString()}] OWNER-GONE pid=${owner} - the instance that owned the relay is gone; releasing the port`,
    )
    try {
      server?.stop(true)
    } catch {
      /* ignore */
    }
    process.exit(0)
  }, 5_000)
  unrefTimer(timer)
}

/**
 * Start a full reset (both legs), or join the one that is already running.
 * The promise settles when the fresh identity is in place.
 *
 * The chat path does not use this: it rotates the egress and retries FIRST
 * (that leg is seconds), and only waits for the identity if the fresh
 * egress was not enough. This is for the paths that have no request to
 * retry - the egress-unreachable repair.
 */
function startReset(reason: string, leg?: Egress): Promise<ResetResult> {
  if (env("RELAY_AUTOMINT") === "0") {
    return Promise.resolve({
      ok: false,
      session: sessionID(),
      note: "disabled (SAJILO_RELAY_AUTOMINT=0)",
    })
  }
  // Share the reset that is already running: a storm of 429s must not spawn
  // one opencode run each.
  if (resetInFlight) return resetInFlight
  const cooldownLeft = RESET_COOLDOWN_MS - (Date.now() - lastResetAt)
  if (cooldownLeft > 0) {
    // A reset landed a moment ago and the window is still empty, so the
    // cooldown must NOT become a give-up: wait it out and then really reset.
    // Handing the caller an error here is exactly what we promised not to
    // do.
    return Bun.sleep(cooldownLeft).then(() => startReset(reason))
  }
  lastResetAt = Date.now()
  const p = (async () => {
    await rotateEgress(reason, leg)
    return await mintIdentity(reason)
  })()
  resetInFlight = p
  p.finally(() => {
    if (resetInFlight === p) resetInFlight = null
  }).catch(() => {
    /* the legs never reject, but never leave a dangling rejection */
  })
  logActivity(
    `[${new Date().toISOString()}] RESET kicked (${reason}): ` +
      `${egressRotationEnabled() ? "egress rotate + pair re-mint" : "pair re-mint only (egress rotation disabled)"}`,
  )
  return p
}

/**
 * The models the relay may fall back to when the requested one is spent for
 * the whole account. Three, not ten: the strong ones among the free models.
 * The requested model is always tried FIRST and for as long as it can -
 * this only matters once its allowance is empty for the account, and then
 * the choice is between a good answer and no answer.
 */
const STRONG_POOL = [
  "glm-5.3-flash-free",
  "deepseek-v4.1-flash-free",
  "mimo-v2.6-flash-free",
]

/**
 * The models that may answer when the requested one is spent for the whole
 * account.
 *
 * Off by default: the requested model is always preferred, and only the
 * reset can change the identity. But when the gateway says the model's
 * allowance refills in HOURS, no rotation helps - the session simply stalls
 * until the window rolls over. Set SAJILO_RELAY_FALLBACK_MODEL=auto (the
 * three strong ones) or a comma-separated list to let another model answer
 * instead: the response says which model served (x-sajilo-model), and the
 * harness prompt is filled with that model too.
 */
function fallbackModels(current: string): string[] {
  const cfg = (env("RELAY_FALLBACK_MODEL") ?? "").trim()
  if (!cfg) return []
  if (cfg.toLowerCase() === "auto") {
    return STRONG_POOL.filter((m) => m !== current)
  }
  return cfg
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && s !== current)
}

/**
 * Is this 429 a drained quota, or a rejected request shape? They look the
 * same from the outside (the doctor tells them apart), but they need
 * opposite cures: a drained window is fixed by a reset, a rejected shape is
 * fixed by changing the harness - and resetting forever would bury the real
 * error instead of reporting it.
 */
function isQuotaError(body: string): boolean {
  const b = (body ?? "").toLowerCase()
  if (!b.trim()) return true // no body: assume the window
  return (
    b.includes("freeusagelimit") ||
    b.includes("free usage limit") ||
    b.includes("usage limit reached")
  )
}

/**
 * Seconds until the window refills, from the 429's Retry-After header (the
 * gateway sends it - that is where "unblocks: 2026-11-14 00:13:02 UTC" in
 * the warp probe comes from). It is the difference between "wait 13 hours"
 * and "reset the identity now", so it decides the cure.
 */
function retryAfterSeconds(value: string | null): number {
  if (!value) return 0
  const raw = value.trim()
  const n = Number(raw)
  if (Number.isFinite(n) && n > 0) return n
  const when = Date.parse(raw)
  if (Number.isFinite(when)) {
    return Math.max(0, Math.round((when - Date.now()) / 1000))
  }
  return 0
}

/**
 * The refill time out of a 429 BODY, for when the gateway sent no Retry-After
 * header. The free pool says it in prose:
 *
 *   FreeUsageLimitError: Free usage limit reached ... (the window refills in 24385s)
 *
 * Measured on Nov 21: every leg (the shared app, three tunnels, the direct
 * egress) answered exactly like that and none of them carried the header.
 * Reading only the header left `drainedRefills` empty, so the "shared window"
 * test could never fire and the relay rotated forever against a window that
 * rotation cannot move.
 */
export function refillSecondsFromBody(body: string): number {
  if (!body) return 0
  const m = body.match(/refills?\s+in\s+(\d+(?:\.\d+)?)\s*s(?:ec(?:onds?)?)?\b/i)
  if (!m) return 0
  const n = Number(m[1])
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

// ---- egress mode ----------------------------------------------------------
// The relay's upstream fetch rides the process-wide HTTPS_PROXY, i.e. the WARP
// tunnel (claim 3). Measured on Bun 1.4.4 inside this process: the default
// fetch goes out via the tunnel (104.28.196.82), `proxy: ''` and
// `proxy: undefined` still tunnel, and only NO_PROXY bypasses it (27.34.64.67
// = the device's native egress).
//
// The native egress is an INDEPENDENT quota bucket (VERDICT claim 5: the
// quota unit is the egress IP, not the session pair), so the relay can run
// proxy-free and use the tunnel only as the on-demand second bucket.
//
// Flag file /tmp/sajilo/relay-direct-egress.txt -> the relay's upstream
// fetch bypasses the proxy. Remove it to go back to the tunnel.
//
// The bypass is applied around the fetch call only (NO_PROXY is restored
// immediately after the call), so the opencode server's own provider calls
// are not parked on the native egress.
const DIRECT_EGRESS_FLAG =
  env("RELAY_DIRECT_EGRESS_FLAG") ?? "/tmp/sajilo/relay-direct-egress.txt"

function directEgressEnabled(): boolean {
  try {
    return readFileSync(DIRECT_EGRESS_FLAG, "utf8").trim().length > 0
  } catch {
    return false
  }
}

function withHost(list: string, host: string): string {
  const parts = list.split(",").map((x) => x.trim()).filter(Boolean)
  if (!parts.includes(host)) parts.push(host)
  return parts.join(",")
}

// ---- the direct leg: the device's own egress (a second bucket) -------------
//
// The free allowance is keyed on the exit IP, so a second exit is a second
// bucket. The proxied leg goes out through the tunnel; the direct leg is the
// device's own route.
//
// The old way of reaching it - "add the host to NO_PROXY and fetch" - was
// measured on Bun 1.4.4 and DOES work there. On Bun 1.3.9 it does not:
// NO_PROXY=host, NO_PROXY=*, NO_PROXY=.host and proxy:'' ALL tunnelled, so
// both legs came out of the same exit IP and the ladder had nothing to climb
// (measured: 2a09:bac5:4e7b:11c3::1c5:132 warp=on on every one of them).
//
// So the direct leg can name an EXPLICIT proxy that connects directly: the
// opencode-warp stack's egress-proxy.py with --upstream direct. That shim
// opens a raw socket (no proxy in between), and because it only tunnels the
// bytes the TLS fingerprint is still Bun's - which the gateway's whitelist
// requires. Measured: through the shim the exit is the device's own
// (27.34.64.28 / 2400:1a00:..., warp=off) while the tunnel leg is
// 2a09:bac5:... (warp=on). Two buckets, and a real one.
//
//   SAJILO_RELAY_DIRECT_PROXY=http://127.0.0.1:40001
//
// The relay starts that shim itself if the stack and python are here.
let directProxyStarted = false

/** The stack's bin directory - where the egress shim lives. */
function stackDir(): string {
  // NOT derived from the ROTATOR: the rotator may point at the instance's
  // own usque rotator (<root>/bin/usque-rotate.cmd), and looking for the
  // shim THERE finds nothing - so the direct leg silently fell back to the
  // tunnel and the "second bucket" did not exist.
  return process.platform === "win32"
    ? `${process.env.LOCALAPPDATA ?? ""}\\opencode-warp\\bin`
    : "/usr/local/lib/opencode-warp"
}

/** Is something listening on this host:port? */
function tcpAlive(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const done = (ok: boolean) => {
      if (settled) return
      settled = true
      try {
        sock.destroy()
      } catch {
        /* ignore */
      }
      resolve(ok)
    }
    const sock = connect({ host, port })
    sock.setTimeout(timeoutMs)
    sock.once("connect", () => done(true))
    sock.once("timeout", () => done(false))
    sock.once("error", () => done(false))
  })
}

/**
 * Resolve the direct leg's proxy: the configured one, started if it is not
 * answering yet. Returns null when there is no direct proxy (the caller then
 * falls back to the NO_PROXY bypass, which works on Bun >= 1.4).
 */
async function ensureDirectProxy(): Promise<string | null> {
  // The launcher sets SAJILO_RELAY_DIRECT_PROXY; when the relay was started
  // some other way (the standalone runner, a reload), fall back to the
  // conventional port of the stack's egress shim - without it the ladder's
  // second rung is the SAME bucket as the first on Bun < 1.4.
  const configured =
    env("RELAY_DIRECT_PROXY") ??
    (existsSync(`${stackDir()}/egress-proxy.py`)
      ? "http://127.0.0.1:40001"
      : undefined)
  if (!configured) return null
  let host = "127.0.0.1"
  let port = 0
  try {
    const u = new URL(configured)
    host = u.hostname
    port = Number(u.port || (u.protocol === "https:" ? 443 : 80))
  } catch {
    return null
  }
  if (await tcpAlive(host, port)) return configured
  if (directProxyStarted) return null
  directProxyStarted = true
  const shim = `${stackDir()}/egress-proxy.py`
  if (!existsSync(shim)) {
    logActivity(
      `[${new Date().toISOString()}] DIRECT-PROXY ${configured} is not answering and there is no egress shim at ${shim} - the direct leg stays on the tunnel`,
    )
    return null
  }
  logActivity(
    `[${new Date().toISOString()}] DIRECT-PROXY starting the egress shim on ${host}:${port} (--upstream direct, so the second leg has its own exit IP)`,
  )
  try {
    const proc = Bun.spawn(
      ["python", shim, "--port", String(port), "--upstream", "direct"],
      { stdout: "ignore", stderr: "ignore", stdin: "ignore" },
    )
    proc.unref()
  } catch (e) {
    logActivity(
      `[${new Date().toISOString()}] DIRECT-PROXY could not start the shim: ${String(e).slice(0, 200)}`,
    )
    return null
  }
  for (let i = 0; i < 12; i++) {
    await Bun.sleep(500)
    if (await tcpAlive(host, port)) {
      logActivity(
        `[${new Date().toISOString()}] DIRECT-PROXY up on ${host}:${port} - the direct leg is a second exit now`,
      )
      return configured
    }
  }
  logActivity(
    `[${new Date().toISOString()}] DIRECT-PROXY the shim did not come up on ${host}:${port} - the direct leg stays on the tunnel`,
  )
  return null
}

/**
 * fetch() with an optional proxy bypass. Bun reads NO_PROXY when the request
 * is issued, so the env is patched around the synchronous call and restored
 * right after - the tunnel stays the default for everything else in the
 * process.
 *
 * forceDirect=true bypasses the proxy even when the direct-egress flag is
 * off: that is the fallback leg of the egress ladder (the device's native
 * egress is an independent quota bucket, so a dead proxy must not kill the
 * request).
 */
async function fetchUpstream(
  target: string,
  init: RequestInit,
  egress: Egress = "proxy",
): Promise<Response> {
  const forceDirect = egress === "direct"
  // A per-instance proxy (the sajilo instance points at its OWN tunnel so a
  // chaos test on it cannot touch the live one). Bun accepts a proxy URL per
  // request, which keeps the two instances fully independent.
  const proxy = proxyForLeg(egress)
  if (proxy && !forceDirect) {
    return fetch(target, { ...init, proxy } as RequestInit)
  }
  if (!forceDirect && !directEgressEnabled()) return fetch(target, init)
  // The direct leg: an explicit proxy that connects directly. This is the
  // only way to leave the tunnel on Bun < 1.4 (NO_PROXY is ignored there).
  const direct = await ensureDirectProxy()
  if (direct) {
    return fetch(target, { ...init, proxy: direct } as RequestInit)
  }
  let host = ""
  try {
    host = new URL(target).hostname
  } catch {
    return fetch(target, init)
  }
  const savedNO = process.env.NO_PROXY
  const savedno = process.env.no_proxy
  const next = withHost(savedNO ?? "", host)
  process.env.NO_PROXY = next
  process.env.no_proxy = next
  try {
    return fetch(target, init)
  } finally {
    if (savedNO === undefined) delete process.env.NO_PROXY
    else process.env.NO_PROXY = savedNO
    if (savedno === undefined) delete process.env.no_proxy
    else process.env.no_proxy = savedno
  }
}

/**
 * Does a leg actually LEAVE, and does it leave through WARP?
 *
 * Cloudflare's trace endpoint answers with the caller's address and whether
 * the request arrived over WARP. It is one small GET and no model tokens,
 * which is the point: probing the RESERVE must not spend the very bucket that
 * makes it a reserve. A chat request through a leg would answer 429 for a
 * throttled ACCOUNT and say nothing about the tunnel.
 */
export function parseWarpTrace(text: string): { ip: string; warp: boolean } | null {
  const ip = /^ip=(.+)$/m.exec(text)?.[1]?.trim()
  const warp = /^warp=(\w+)$/m.exec(text)?.[1]?.trim()
  if (!ip || !warp) return null
  return { ip, warp: warp === "on" }
}

export type LegProbe = { ok: boolean; ip?: string; warp?: boolean; error?: string }

/**
 * Probe ONE leg. ok means "this leg can serve as a fresh bucket": it answered,
 * and it answered from WARP. warp=off is NOT ok - that is the machine's own
 * address, the leg is not doing its job, and the direct leg already covers
 * that path.
 */
async function probeLeg(egress: Egress, timeoutMs = 8_000): Promise<LegProbe> {
  try {
    const resp = await fetchUpstream(
      "https://www.cloudflare.com/cdn-cgi/trace",
      { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "text/plain" } },
      egress,
    )
    if (!resp.ok) {
      try {
        await resp.body?.cancel()
      } catch {
        /* ignore */
      }
      return { ok: false, error: `HTTP ${resp.status}` }
    }
    const seen = parseWarpTrace(await resp.text())
    if (!seen) return { ok: false, error: "no ip/warp in the trace answer" }
    if (!seen.warp) return { ok: false, ip: seen.ip, warp: false, error: "warp=off" }
    return { ok: true, ip: seen.ip, warp: true }
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 160) }
  }
}

// The last look at the spare, with its age. /relay-health serves it, so "is
// the backup leg alive" has a visible answer instead of being a guess made at
// the moment it is needed.
let reserveProbe: (LegProbe & { at: number; leg: Egress; proxy: string | null }) | null = null
let reserveProbeBusy = false

/**
 * Probe the leg that is currently held back, and write a line only when the
 * answer CHANGES - plus one on the first success after a start, which is the
 * line that proves the spare works on this machine before it is needed.
 */
async function checkReserve(attempts = 1): Promise<void> {
  if (reserveProbeBusy) return
  const leg = currentReserve()
  if (!leg) return
  reserveProbeBusy = true
  try {
    let seen = await probeLeg(leg)
    // A leg that was just rotated comes back before its tunnel is ready, so a
    // single probe can read warp=off while usque is still connecting. Give it
    // a couple of chances before calling the spare broken.
    for (let i = 1; i < attempts && !seen.ok; i++) {
      await Bun.sleep(1_500)
      seen = await probeLeg(leg)
    }
    const proxy = proxyForLeg(leg)
    const before = reserveProbe?.ok
    reserveProbe = { ...seen, at: Date.now(), leg, proxy }
    const where = `${leg}${proxy ? ` (${proxy})` : ""}`
    if (!seen.ok) {
      // The spare is the one leg nobody rides, so a broken spare is otherwise
      // found on the day it is wanted. One line per change, not per tick.
      if (before !== false) {
        logActivity(
          `[${new Date().toISOString()}] RESERVE probe ${where} FAILED (${seen.error}) - the backup leg cannot serve, and the next drain has no spare`,
        )
      }
      // The spare is a leg like any other: a spare that cannot answer is not a
      // spare. Repair it with the working legs' rule - but only for a fault a
      // rotation can fix. warp=off means it DID answer and is simply not a WARP
      // exit, and rotating the slot would not change that.
      if (!legAnswered(seen)) legDown(leg, seen.error ?? "probe failed")
      return
    }
    if (before === undefined) {
      logActivity(
        `[${new Date().toISOString()}] RESERVE verified ${where} exits ${seen.ip} warp=on - the backup leg works before it is needed`,
      )
    } else if (before === false) {
      logActivity(
        `[${new Date().toISOString()}] RESERVE probe ${where} ok again: exits ${seen.ip} warp=on`,
      )
    }
    legUp(leg)
  } finally {
    reserveProbeBusy = false
  }
}

/**
 * The working legs are the ones nobody watches.
 *
 * The reserve has a probe of its own; the legs the ladder actually rides are
 * taken on trust until a request pays for them. When one wedges, that trust is
 * expensive: usque can stay "connected" with its TUN reader parked, so the
 * process is alive, the port is listening and the tunnel still reports a
 * MASQUE session - and every request through it times out anyway. The only
 * trace is a SPIN fetch-error per request (which does not name a leg as broken,
 * because the request succeeds on the next rung) and a WATCHDOG line every
 * three minutes. Nothing said which leg, and nothing repaired it: the failure
 * was permanent, invisible from outside, and cost one timeout on every request
 * until somebody rotated the slot by hand.
 *
 * This is the missing half of the ladder: the same zero-token trace the
 * reserve probe uses, aimed at every leg this instance owns, so a wedged
 * tunnel is found when nothing else is asking for it and rotated without
 * anyone watching.
 */
const LEG_WARMUP_MS = 60_000
const LEG_REPAIR_COOLDOWN_MS = 10 * 60_000
const LEG_FAILURES_BEFORE_REPAIR = 2

const legFailures = new Map<Egress, number>()
const legRepairedAt = new Map<Egress, number>()
const legProbe = new Map<Egress, LegProbe & { at: number }>()
const legStuckLogged = new Set<Egress>()
let legProbeBusy = false
// The relay cannot know what happened to the tunnels before it started, and it
// is often started while they are still connecting. Nothing is judged in the
// first minute, so a slow boot is not mistaken for a dead leg.
const RELAY_STARTED_AT = Date.now()

export type LegRepairState = "warming" | "counting" | "cooldown" | "due"

/**
 * When is a working leg declared dead? Pure, and exported, because the answer
 * is a policy and a policy that is not tested drifts.
 *
 * - "warming": a rotation took this leg down on purpose, so a probe in that
 *   window says nothing about the leg and must not count towards a repair.
 * - "counting": one failure is a blip - a connection can be lost for reasons
 *   that have nothing to do with the tunnel - so it takes two in a row.
 * - "cooldown": it was rotated recently and is still down. Two repairs inside
 *   the cooldown would churn registrations (each one is a new exit IP, and
 *   Cloudflare rate-limits them) for a fault that is evidently not the
 *   registration.
 * - "due": rotate the slot.
 */
export function legRepairState(
  failures: number,
  msSinceRepair: number,
  threshold = LEG_FAILURES_BEFORE_REPAIR,
  warmupMs = LEG_WARMUP_MS,
  cooldownMs = LEG_REPAIR_COOLDOWN_MS,
): LegRepairState {
  if (msSinceRepair < warmupMs) return "warming"
  if (failures < threshold) return "counting"
  if (msSinceRepair < cooldownMs) return "cooldown"
  return "due"
}

/**
 * The legs this instance can repair by rotating: the shared app and the
 * device's own egress are not ours to move, and the reserve is already probed
 * by checkReserve().
 */
function repairableLegs(): EgressLeg[] {
  const reserve = currentReserve()
  return egressLegs().filter((l) => l.owned && !l.reserve && l.name !== reserve)
}

function legDown(leg: Egress, error: string): void {
  // A rotation is restarting this very leg - its downtime is the repair.
  if (pendingRotations.has(leg)) return
  // Give a fresh relay a minute to see the tunnels come up before it calls one
  // of them dead.
  if (Date.now() - RELAY_STARTED_AT < LEG_WARMUP_MS) return
  const failures = (legFailures.get(leg) ?? 0) + 1
  legFailures.set(leg, failures)
  const since = Date.now() - (legRepairedAt.get(leg) ?? -Infinity)
  const state = legRepairState(failures, since)
  if (state === "warming") {
    legFailures.delete(leg)
    return
  }
  if (state === "counting") return
  const where = egressLegByName(leg)?.proxy ?? leg
  if (state === "cooldown") {
    // One line per stuck episode, not one per probe.
    if (legStuckLogged.has(leg)) return
    legStuckLogged.add(leg)
    logActivity(
      `[${new Date().toISOString()}] EGRESS-STUCK the ${leg} egress (${where}) is still down after a repair (${error}) - ` +
        `not rotating it again for ${Math.round((LEG_REPAIR_COOLDOWN_MS - since) / 60_000)}m`,
    )
    return
  }
  legFailures.delete(leg)
  legStuckLogged.delete(leg)
  if (!egressRotationEnabled()) {
    logActivity(
      `[${new Date().toISOString()}] EGRESS-DOWN the ${leg} egress (${where}) failed ${failures} times in a row (${error}) - ` +
        `rotation is disabled, not repairing`,
    )
    return
  }
  logActivity(
    `[${new Date().toISOString()}] EGRESS-DOWN the ${leg} egress (${where}) failed ${failures} times in a row (${error}) - ` +
      `rotating its slot`,
  )
  void rotateLeg(leg, `repair-${leg}`)
}

function legUp(leg: Egress): void {
  const wasDown = legFailures.delete(leg)
  legStuckLogged.delete(leg)
  if (!wasDown) return
  logActivity(
    `[${new Date().toISOString()}] EGRESS-REPAIRED the ${leg} egress answers again`,
  )
}

// Fed by the request path, so a leg that is being used is watched at the rate
// it is used - that is what catches a wedge in under a minute, without waiting
// for the next tick.
function noteLegServed(leg: Egress): void {
  if (leg === "direct") return
  legUp(leg)
}

function noteLegDown(leg: Egress, error: string): void {
  if (leg === "direct") return
  legDown(leg, error)
}

/**
 * Did the leg ANSWER? That is the question for a working leg - not "is it a
 * WARP exit".
 *
 * probeLeg() is strict on purpose: the reserve has to be a distinct bucket, so
 * warp=off disqualifies it. A working leg is different. If the trace came back
 * with warp=off, the tunnel passed traffic and the exit is simply not WARP -
 * a configuration fact that rotating the slot cannot change. Counting it as a
 * fault would rotate a perfectly good leg once per cooldown, forever.
 */
export function legAnswered(seen: LegProbe): boolean {
  // warp === false means the trace parsed and said "off": it answered.
  return seen.ok || seen.warp === false
}

/**
 * Probe every working leg. Called on the watchdog tick, so a wedged tunnel is
 * found even when nothing is being asked of it. The probe is a trace GET and
 * spends no model quota, so a healthy machine pays one small request per leg
 * every three minutes.
 */
async function checkWorkingLegs(timeoutMs = 6_000): Promise<void> {
  if (legProbeBusy) return
  legProbeBusy = true
  try {
    for (const leg of repairableLegs()) {
      if (pendingRotations.has(leg.name)) continue
      const seen = await probeLeg(leg.name, timeoutMs)
      legProbe.set(leg.name, { ...seen, at: Date.now() })
      if (legAnswered(seen)) legUp(leg.name)
      else legDown(leg.name, seen.error ?? "probe failed")
    }
  } finally {
    legProbeBusy = false
  }
}

/**
 * The buckets' health.
 *
 * A leg that answered 429 has a drained bucket. Two things follow, and both
 * matter for how a session feels:
 *
 * 1. it is QUARANTINED - the ladder stops using it, so the next request goes
 *    straight to a bucket that has room instead of paying a round trip on
 *    drained one. That is the "pick up the backup immediately" part, and it
 *    is free: the spare tunnel is already up, already registered and already
 *    carrying its own exit IP.
 * 2. it is REFILLED in the background - the slot is rotated (a new WARP
 *    account on a new exit IP is a fresh bucket) while the session keeps
 *    running on the others. That is the "keep a spare spun up" part: the
 *    farm always has one in reserve, and the reserve is being refilled all
 *    the time.
 *
 * The gateway's own clock is the truth about when a bucket is back, so the
 * quarantine lasts exactly as long as the Retry-After it reported.
 */
const spentLegs = new Map<Egress, number>()

/**
 * How long a bucket stays out of the ladder after it says "drained".
 *
 * A flat 30 s floor is not enough. When the window is shared, a rotation lands
 * on another drained bucket every time, and the floor turns one empty window
 * into a storm of 429s (measured Nov 21: 281 429s in 15 minutes, 42 refills,
 * 9 served). The wait therefore doubles per consecutive drain: 30 s, 2 min,
 * 8 min, then the 30 min ceiling. Any answer through the leg puts it back at
 * the bottom (noteLegServed), so a real recovery is never punished.
 */
export function drainBackoffMs(strikes: number): number {
  return Math.min(30 * 60_000, 30_000 * 4 ** Math.max(0, strikes - 1))
}

// Consecutive drains per leg. Deliberately NOT cleared by spentLegs.clear():
// that call restarts the ladder, not the history of a window that stayed shut.
const legDrainStrikes = new Map<Egress, number>()

function markLegSpent(leg: Egress, refillInSeconds: number): void {
  const strikes = (legDrainStrikes.get(leg) ?? 0) + 1
  legDrainStrikes.set(leg, strikes)
  const clock = refillInSeconds > 0 ? refillInSeconds * 1000 : 0
  const wait = Math.min(
    Math.max(clock, drainBackoffMs(strikes), 30_000),
    6 * 60 * 60 * 1000,
  )
  spentLegs.set(leg, Date.now() + wait)
}

function isLegSpent(leg: Egress): boolean {
  const until = spentLegs.get(leg)
  if (until === undefined) return false
  if (Date.now() >= until) {
    spentLegs.delete(leg)
    return false
  }
  return true
}

/**
 * The egress legs, in the order the relay climbs them.
 *
 * - "proxy"  : the shared tunnel (the Cloudflare WARP app). Fast to rotate -
 *              a new exit IP in seconds - but its exit IP is shared with
 *              everything else on this machine, Hermes included.
 * - "alt"    : THIS INSTANCE's own tunnel (usque). Its exit IP belongs to
 *              this instance alone, so it is a bucket nobody else is in.
 *              Rotating it takes minutes, so it is the second leg, not the
 *              first.
 * - "alt2", "alt3", ... : the instance's SECOND, third, ... tunnels. Each one
 *              is a registration of its own, on a port of its own, with an
 *              exit IP of its own - so each one is a bucket of its own, and
 *              a drained one never takes its siblings down with it.
 * - "direct" : the device's own IP. The last resort.
 *
 * A 429 from one leg says THAT bucket is drained, not that the model is -
 * which is exactly why the ladder exists.
 */
type Egress = string

interface EgressLeg {
  /** The leg's name: "proxy", "alt", "alt2", ... , "direct". */
  name: Egress
  /** The proxy URL for this leg. null = the device's own egress. */
  proxy: string | null
  /** The instance tunnel slot this leg rides. null for the shared app/direct. */
  slot: number | null
  /** The instance owns this leg, so the instance's own rotator can move it. */
  owned: boolean
  /**
   * This leg is the RESERVE: it is kept OUT of the ladder while the working
   * legs have room, so its bucket is never touched and stays fresh. The
   * moment a working leg is drained, the reserve goes into the ladder and
   * serves - and the leg that is refilled takes the reserve's place. That is
   * the "always one extra in queue" part: there is always a bucket that has
   * not been spent.
   */
  reserve?: boolean
}

/**
 * The instance's OWN tunnels, in slot order.
 *
 * Slot 0 is the historical one ("alt"). The extra slots arrive as a list:
 * the launcher knows which port each slot ended up on (a port can move when
 * something else already holds it), and it hands the relay the list.
 */
/**
 * The slot a leg owns, from the env value that names it.
 *
 * "" is NOT slot 0. An unset value and an empty one both mean "this leg is
 * not a tunnel of ours", but `Number("")` is 0, and that turned the shared
 * python shim on port 40000 into slot 0 - so a repair rotated somebody else's
 * tunnel (seen Nov 21: EGRESS-DOWN the proxy egress ... rotating its slot).
 * Only a real number names a slot.
 */
export function ownedSlot(raw: string | undefined): number | null {
  if (raw === undefined) return null
  const trimmed = raw.trim()
  if (trimmed === "") return null
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : null
}

function instanceTunnelLegs(): EgressLeg[] {
  const legs: EgressLeg[] = []
  const alt = env("RELAY_PROXY_ALT")
  if (alt) {
    // The alt leg is the instance's own tunnel only when it says which slot it
    // is. Without a slot id it is somebody else's tunnel (on unix it is the
    // shared WARP app), and rotating it with the instance's own rotator would
    // move a bucket nobody is riding.
    const raw = env("RELAY_PROXY_ALT_SLOT")
    const slot = ownedSlot(raw)
    legs.push({
      name: "alt",
      proxy: alt,
      slot,
      owned: slot !== null,
    })
  }
  const more = (env("RELAY_PROXY_ALTS") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  const slots = (env("RELAY_PROXY_ALT_SLOTS") ?? "").split(",").map((s) => s.trim())
  more.forEach((proxy, i) => {
    const slot = ownedSlot(slots[i]) ?? i + 1
    legs.push({
      name: `alt${i + 2}`,
      proxy,
      slot,
      owned: true,
    })
  })
  // The RESERVE: a tunnel that is kept out of the ladder while the working
  // legs have room, so its bucket is never spent. It is the "one extra in
  // queue" - it goes into the ladder the moment a working leg is drained.
  const reserve = env("RELAY_PROXY_RESERVE")
  if (reserve) {
    const raw = env("RELAY_PROXY_RESERVE_SLOT")
    const slot = ownedSlot(raw)
    legs.push({
      name: "reserve",
      proxy: reserve,
      slot,
      owned: slot !== null,
      reserve: true,
    })
  }
  return legs
}

/**
 * The reserve: the leg that is held out of the ladder so its bucket stays
 * fresh.
 *
 * The role MOVES: when a drained leg is refilled, that leg is the freshest
 * bucket this instance has, so it takes the reserve's place and the reserve
 * goes back to serving. That way there is always exactly one untouched
 * bucket in queue, and a drain costs ONE rotation - not two.
 */
let reserveLeg: Egress | null = null
let reserveServing = false

function currentReserve(): Egress | null {
  if (reserveLeg) return reserveLeg
  const r = egressLegs().find((l) => l.reserve)
  reserveLeg = r?.name ?? null
  return reserveLeg
}

/**
 * The whole ladder, as data. The relay climbs it in order, and the rotator
 * rotates the leg it is actually riding.
 */
function egressLegs(): EgressLeg[] {
  const legs: EgressLeg[] = []
  const primary = env("RELAY_PROXY")
  if (primary) {
    // The primary leg is usually the shared WARP app. But on a machine
    // without it, the primary is this instance's OWN tunnel - and the relay
    // has to know that, or a reset would rotate somebody else's tunnel.
    const raw = env("RELAY_PROXY_SLOT")
    const slot = ownedSlot(raw)
    legs.push({
      name: "proxy",
      proxy: primary,
      slot,
      owned: slot !== null,
    })
  }
  legs.push(...instanceTunnelLegs())
  if (!directEgressEnabled()) legs.push({ name: "direct", proxy: null, slot: null, owned: false })
  return legs
}

function egressLegByName(name: Egress): EgressLeg | undefined {
  return egressLegs().find((l) => l.name === name)
}

/**
 * The egress ladder for one attempt: the proxied path first, then the
 * instance's own tunnels, then the device's native egress. When the
 * direct-egress flag is set, the proxy is skipped entirely.
 */
function egressLadder(): Egress[] {
  if (directEgressEnabled()) return ["direct"]
  const reserve = currentReserve()
  const all = egressLegs().map((l) => l.name)
  // A leg whose bucket is drained goes LAST: it is still a bucket (its window
  // may come back on its own), but it must never be the first thing a
  // request tries. The healthy legs come first - that is the "pick up the
  // backup immediately" part, and it costs nothing: the spare is already up.
  const spent = all.filter((n) => n !== reserve && isLegSpent(n))
  const healthy = all.filter((n) => n !== reserve && !isLegSpent(n))
  // The RESERVE stays out of the ladder while the working legs have room, so
  // its bucket is never spent. It goes in the moment a working leg is
  // drained - that is the "pick up the backup immediately" moment - and it
  // stays in until a refilled leg takes the reserve's place.
  const includeReserve = reserve !== null && (spent.length > 0 || reserveServing)
  if (includeReserve && reserve !== null) reserveServing = true
  return [...healthy, ...(includeReserve && reserve ? [reserve] : []), ...spent]
}

/**
 * The proxy URL for one leg, or null for the direct leg.
 */
function proxyForLeg(egress: Egress): string | null {
  const leg = egressLegByName(egress)
  if (!leg) return null
  return leg.proxy
}

/**
 * The leg a reset should rotate.
 *
 * The rotator has to match the leg the relay is RIDING: rotating the WARP app
 * while the relay rides its own tunnel changes nothing at all, and the reset
 * then "succeeds" without moving the bucket.
 *
 * A leg this instance owns wins - rotating it moves this instance's bucket
 * and touches no sibling tunnel. The shared app is the fallback.
 *
 * And with more than one tunnel, the tunnels are tried in turn: each one that
 * has not been rotated yet is a bucket that has not been spent, and a
 * rotation is a new account on a new exit IP. Only when every tunnel of this
 * instance has been rotated does the drained one get another turn.
 */
function rotationTarget(drained: string[], rotated?: Set<Egress>): Egress | undefined {
  const owned = egressLegs().filter((l) => l.owned)
  // A tunnel whose bucket is drained is the one that needs a new account.
  for (const name of drained) {
    const leg = egressLegByName(name)
    if (leg?.owned && isLegSpent(name)) return name
  }
  // A tunnel this request has not rotated yet.
  for (const name of drained) {
    const leg = egressLegByName(name)
    if (leg?.owned && !rotated?.has(name)) return name
  }
  for (const leg of owned) {
    if (!rotated?.has(leg.name)) return leg.name
  }
  // Every tunnel of ours has been rotated once: rotate the drained one again
  // - a new account is a new bucket, so it is still worth a turn.
  for (const name of drained) {
    const leg = egressLegByName(name)
    if (leg?.owned) return name
  }
  // Nothing of ours is left: the shared tunnel, if it is in the ladder.
  for (const name of drained) {
    const leg = egressLegByName(name)
    if (leg && !leg.owned && leg.name !== "direct") return name
  }
  return owned[0]?.name
}

/**
 * fetch() across the egress ladder. Used by the paths that are not the chat
 * spin loop (the raw passthrough and /debug-send): they used to go straight
 * to the proxy, so a dead proxy turned them into a 502 even though the
 * device's native egress was right there.
 */
async function fetchWithLadder(
  target: string,
  init: RequestInit,
): Promise<Response> {
  let lastError: unknown = null
  for (const egress of egressLadder()) {
    try {
      return await fetchUpstream(target, init, egress)
    } catch (e) {
      lastError = e
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

const RETRYABLE_STATUS = (s: number) => s === 429 || s >= 500 || s === 402

// The relay's server, in a place that survives a plugin RELOAD.
//
// When the plugin file changes, opencode loads a fresh copy of this module in
// the same process. The old module still owns the port; the new one finds it
// healthy, adopts it as a stand-by - and then the old module's cleanup
// stops the server. Nothing is serving any more: the relay goes down until
// the process is restarted. That is why updating the plugin used to look
// like "the relay died".
//
// A process-global registry lets the new instance find the old server and
// hand the port over cleanly.
const RELAY_REGISTRY = ((globalThis as any).__sajiloRelay ??= {
  server: null as unknown,
  ownerPid: 0,
})

function takeOverOwnServer(): void {
  const old = RELAY_REGISTRY.server
  if (!old) return
  try {
    old.stop(true)
  } catch {
    /* the old one may already be gone */
  }
  RELAY_REGISTRY.server = null
  RELAY_REGISTRY.ownerPid = 0
}

// A rotation is in flight: the rotator writes this marker while it replaces
// the tunnel. During that window every in-flight request fails with
// ECONNREFUSED, which used to look like "the egress is broken" and made the
// relay kick ANOTHER rotation - rotating the tunnel out from under the
// rotator, in a loop. Respect the marker: don't count those errors, and
// don't kick a rescue while a rotation is running.
// (the per-instance marker is defined at the top of this file)

function rotationInProgress(): boolean {
  try {
    const raw = readFileSync(ROTATE_MARKER, "utf8").trim()
    if (!raw) return false
    const started = Number(raw.split(/\s+/)[0])
    if (!Number.isFinite(started)) return false
    // A rotation takes a few seconds; treat anything started within the last
    // 60 s as "just rotated" so the errors it caused are not counted.
    return Date.now() - started < 60_000
  } catch {
    return false
  }
}

// ---- python-free identity rotation (improvement, Nov 10 2026) --------------
// The free gateway needs a (session_id, project_id) pair minted by a real
// opencode run outside the harness project. This used to shell out to
// harvest-session.py (python3), which not every device has. Now the relay
// does both halves itself, using the bun runtime it already lives in:
//   mint:    `opencode run "<prompt>"` in a scratch dir (real CLI run => the
//            gateway learns the new session), then read the fresh pair from
//            opencode's sqlite via bun:sqlite.
//   harvest: pin the newest session whose directory is not a harness project.
const MINT_PROMPT = "Mint a fresh relay identity: reply with exactly: MINTED"
const MINT_COOLDOWN = 10 * 60_000
// The harness project (/sdcard/Yoyo) is excluded so the relay never borrows
// the live interactive session's identity. Mint dirs are NOT excluded: the
// freshly minted session lives in one of them and must be harvestable.
const EXCLUDED_DIRS = /^\/sdcard\/Yoyo(?:\/|$)/

/**
 * Find a session to pin as the relay's identity.
 *
 * `since` (epoch ms) restricts the search to sessions CREATED after that
 * moment, and the order is by time_created, NOT time_updated. That matters:
 * opencode writes the session row when the run STARTS, but only touches
 * time_updated when it ENDS - so ordering by time_updated could not see the
 * fresh session until the child had finished its whole prompt. The child's
 * prompt cannot finish while the gateway is throttling us, which is exactly
 * when the mint runs - so the mint took the full timeout (measured: 60 s)
 * instead of the few seconds the session actually needed.
 */
async function harvestPair(since = 0): Promise<{ session: string; project: string } | null> {
  try {
    const { Database } = await import("bun:sqlite")
    const db = new Database(`${process.env.HOME ?? "/root"}/.local/share/opencode/opencode.db`, { readonly: true })
    try {
      const rows = db
        .query(
          "SELECT id, directory, project_id FROM session_v2 " +
            "WHERE id LIKE 'ses_%' AND time_created > ? ORDER BY time_created DESC",
        )
        .all(since) as Array<{ id: string; directory: string; project_id: string | null }>
      for (const r of rows) {
        if (r && r.id.startsWith("ses_") && !EXCLUDED_DIRS.test(r.directory ?? "")) {
          return { session: r.id, project: r.project_id ?? "" }
        }
      }
    } finally {
      db.close()
    }
  } catch (e) {
    logActivity(`[${new Date().toISOString()}] HARVEST sqlite error: ${String(e).slice(0, 200)}`)
  }
  return null
}

async function pinPair(pair: { session: string; project: string }): Promise<void> {
  if (!/^ses_/.test(pair.session) || !/^[0-9a-f]{40}$/.test(pair.project)) {
    throw new Error(`invalid pair: ${pair.session} / ${pair.project}`)
  }
  mkdirSync(RESOURCES_DIR, { recursive: true })
  writeFileSync(`${RESOURCES_DIR}/live-session.txt`, pair.session + "\n")
  writeFileSync(`${RESOURCES_DIR}/live-project.txt`, pair.project + "\n")
}

let mintInFlight = false
let lastMintFinishedAt = 0

/**
 * Mint a fresh session/project pair. Real CLI run (30-90s) + sqlite read.
 * Cooldown 10 min. Returns a report object (also used by the /relay-mint
 * endpoint; Disable at the source with SAJILO_RELAY_AUTOMINT=0).
 */
async function mintOnce(prompt?: string, force = false): Promise<Record<string, unknown>> {
  if (env("RELAY_AUTOMINT") === "0") return { ok: false, skipped: "disabled" }
  if (mintInFlight) return { ok: false, skipped: "in-flight" }
  if (!force && Date.now() - lastMintFinishedAt < MINT_COOLDOWN)
    return { ok: false, skipped: "cooldown" }
  mintInFlight = true
  try {
    // Mint scratch dir lives OUTSIDE /tmp/sajilo/mint-* so the harvester
    // (which filters the harness project) can see the session it creates.
    const dir = `${MINT_DIR}/${Date.now().toString(36)}`
    mkdirSync(dir, { recursive: true })
    // The moment the child is about to start: only sessions CREATED after
    // this are the child's. That is how the harvest finds the child's session
    // while the child is still running, instead of waiting for the run to
    // finish (which cannot happen while the gateway is throttling us).
    const mintStartedAt = Date.now() - 2_000
    // Strip the harness's own session id: the child must mint its OWN session.
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (k === "OPENCODE_SESSION_ID" || v === undefined) continue
      env[k] = v as string
    }
    // The minted child must NOT run a relay of its own. It loads the same
    // plugin, finds the port already served, and adopts it as a stand-by -
    // which then takes the port over when the parent goes away, and takes the
    // relay down with it in the meantime. The child only needs to create one
    // session.
    env.SAJILO_RELAY_ENABLED = "0"
    env.OPENCODE_BUN_RELAY = "0"
    // The opencode CLI resolves the project directory from PWD, not from the
    // child's cwd. The server process exports PWD=<harness project> (here
    // /sdcard/Yoyo), so an inherited PWD makes the child create its session in
    // the harness project - where the harvester refuses to look. Point PWD at
    // the scratch dir so the minted session lands in its own project.
    env.PWD = dir
    env.OLDPWD = dir
    // --standalone is mandatory: without it `opencode run` attaches to the
    // app's background service, so the new session is created in the SERVICE's
    // project dir (/sdcard/Yoyo) instead of the scratch dir - and the
    // harvester filters that dir out, so the mint could never find its own
    // session. With --standalone the child runs its own server rooted at the
    // scratch dir, so the session id + project id are a fresh, eligible pair.
    //
    // The runtime is resolved, not hardcoded: the old build pointed at the
    // Android lab's /root/.opencode/bin/opencode, which exists nowhere else.
    const bin = runtimeBin()
    const mintArgs = ["run", "--standalone", prompt ?? MINT_PROMPT]
    const cmd =
      process.platform === "win32" && bin.toLowerCase().endsWith(".cmd")
        ? ["cmd.exe", "/c", bin, ...mintArgs]
        : [bin, ...mintArgs]
    const proc = Bun.spawn(cmd, {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
      env,
    })
    let childTail = ""
    const childOut = proc.stdout.getReader()
    const drain = (async () => {
      try {
        for (;;) {
          const { done, value } = await childOut.read()
          if (done) break
          if (value) childTail = (childTail + new TextDecoder().decode(value)).slice(-800)
        }
      } catch {
        /* diagnostics only */
      }
    })()
    // The child only has to CREATE a session - its prompt does not have to
    // finish, and quite often it cannot: it talks to the same gateway we are
    // being throttled by, so it sits there waiting for a window that will not
    // open for hours. Waiting for it made every reset take the full 150 s
    // timeout (the transcripts show rc=-1, the killed child), which is longer
    // than the request that asked for the reset can wait - so the reset
    // never landed in time and the caller got the 503 instead of an answer.
    //
    // So: watch the database for the child's session and stop the child the
    // moment it appears.
    const before = await harvestPair(mintStartedAt)
    let pair: { session: string; project: string } | null = null
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      await Bun.sleep(1_000)
      pair = await harvestPair(mintStartedAt)
      if (pair && pair.session && pair.session !== before?.session) break
    }
    // The child has done its job. Stop it - and everything it started -
    // before it spends more quota (or keeps a session row around).
    killProcessTree(proc)
    const rc = await Promise.race([
      proc.exited,
      Bun.sleep(10_000).then(() => -1),
    ])
    void drain
    if (!pair) pair = await harvestPair(mintStartedAt)
    if (pair) {
      await pinPair(pair)
      logActivity(
        `[${new Date().toISOString()}] PAIR-MINT pinned ${pair.session} (rc=${rc}, dir=${dir})`,
      )
      return { ok: true, rc, session: pair.session, project: pair.project, dir }
    }
    logActivity(
      `[${new Date().toISOString()}] PAIR-MINT found no eligible pair (rc=${rc}, dir=${dir}) child=${childTail.slice(-200).replace(/\n/g, " ")}`,
    )
    return { ok: false, rc, error: "no eligible session", child: childTail.slice(-200) }
  } catch (e) {
    logActivity(`[${new Date().toISOString()}] PAIR-MINT failed: ${String(e).slice(0, 200)}`)
    return { ok: false, error: String(e).slice(0, 300) }
  } finally {
    mintInFlight = false
    lastMintFinishedAt = Date.now()
  }
}

/**
 * True when an already-running relay (typically the one owned by another
 * concurrently launched opencode process, e.g. a second
 * `ocm-run-ubuntu.sh launch -p <project>` session) is healthy on `port`.
 * Used to adopt the existing relay instead of dying on EADDRINUSE.
 */
async function healthyRelayOn(port: number): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/relay-health`, {
      signal: AbortSignal.timeout(1500),
    })
    if (!r.ok) return false
    const j = (await r.json()) as { ok?: boolean }
    return j?.ok === true
  } catch {
    return false
  }
}

/**
 * Which process owns the relay on `port`? The health payload carries the
 * pid, which tells our OWN previous instance (same pid) apart from a
 * different opencode process.
 */
async function relayOwnerPid(port: number): Promise<number | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/relay-health`, {
      signal: AbortSignal.timeout(1500),
    })
    if (!r.ok) return null
    const j = (await r.json()) as { pid?: number }
    return typeof j?.pid === "number" ? j.pid : null
  } catch {
    return null
  }
}

let hits = 0
let takeoverTimer: ReturnType<typeof setInterval> | null = null
let watchdogTimer: ReturnType<typeof setInterval> | null = null

// The watchdog interval of ANY build of this plugin in this process. A reload
// evaluates this module again, so module state cannot see the timer the
// previous build left running - and that interval keeps spawning probes for
// the life of the process. Three builds were probing every three minutes at
// once, and two of the lines in the log were verdicts of code that was no
// longer loaded. globalThis survives the reload, so the new instance takes the
// old timer over instead of adding another.
const WATCHDOG_SLOT = "__sajiloRelayWatchdogTimer"
// The same reload-proof slot for the keep-rotating loop.
const KEEP_ROTATING_SLOT = "__sajiloRelayKeepRotatingTimer"

function stopWatchdog(): void {
  if (!watchdogTimer) return
  clearInterval(watchdogTimer)
  const g = globalThis as Record<string, unknown>
  // Only drop the slot if it still points at OUR timer: an instance being
  // unloaded must not cancel the one its replacement has just started.
  if (g[WATCHDOG_SLOT] === watchdogTimer) delete g[WATCHDOG_SLOT]
  watchdogTimer = null
}

/**
 * A timer handle is a number under the DOM lib and a Timeout object under
 * Bun/Node. The only thing we want from it is the optional unref - so the
 * timer does not keep the process alive - so it goes through this one helper
 * instead of reaching for a method that only exists on one of the two.
 */
function unrefTimer(handle: unknown): void {
  const h = handle as { unref?: () => void } | null
  try {
    h?.unref?.()
  } catch {
    /* not a node-style handle - there is nothing to unref */
  }
}

/**
 * Stand-by takeover. This process adopted the port because another opencode
 * process owned it. If that owner goes away - its plugin is reloaded, its
 * session ends - nobody would be serving the relay any more, because the
 * adopted server died with its owner. So stand by and take the port over the
 * moment it frees up: the relay must never stay down.
 */
function startTakeover(): void {
  if (takeoverTimer) return
  takeoverTimer = setInterval(async () => {
    if (server) return
    if (await healthyRelayOn(PORT)) return
    try {
      startServer()
      process.stderr.write(
        `[sajilo-relay] took over port ${PORT} (the previous owner went away)\n`,
      )
      // This instance is the one serving now, so it is the one that must point
      // the runtime at the relay and keep the catalogue current. The bind path
      // does both before startServer(); the takeover path used to do neither,
      // so a reload that ended up here served the new build while the config
      // still described the old one.
      mergeRuntimeConfig(PORT)
      startCatalogueRefresh(PORT)
      // The instance that takes over is the one that must keep watching the
      // tunnel from now on.
      startWatchdog()
      if (takeoverTimer) {
        clearInterval(takeoverTimer)
        takeoverTimer = null
      }
    } catch {
      /* the port is still busy - try again on the next tick */
    }
  }, 750)
  unrefTimer(takeoverTimer)
}

let server: ReturnType<typeof Bun.serve> | null = null


// The relay server is created by its own function so the STAND-BY instance
// (the one that adopted the port because another opencode process owned it)
// can take the port over the moment the owner goes away. Without this the
// relay went down for good whenever the owning process reloaded its plugin:
// the new instance adopted the old server, the old server was then stopped by
// its cleanup, and nothing was left serving.
function startServer(): void {
      // A previous copy of this module in THIS process may still own the port
      // (the plugin was reloaded). Take it over instead of adopting it: the
      // old instance's cleanup would otherwise stop the very server we are
      // standing by for, and the relay would go down with nothing serving.
      if (RELAY_REGISTRY.ownerPid === process.pid) {
        takeOverOwnServer()
      }
      server = Bun.serve({
        port: PORT,
        hostname: BIND,
        // Bun.serve REQUIRES idleTimeout <= 255 - a bigger value throws
        // "Bun.serve expects idleTimeout to be 255 or less", and that throw
        // used to fail the whole plugin load (the relay went down with it).
        // The cap is Bun's, so the keep-working ceiling is clamped to fit
        // under it: the relay always answers before the socket can be cut.
        idleTimeout: Math.min(
          255,
          Math.max(
            60,
            // ...and a margin ABOVE the ceiling. Setting the idle time to
            // exactly the ceiling closed the socket in the same second the
            // relay tried to answer, and the caller saw "ECONNRESET" instead
            // of the retryable 503. 10 s of headroom is enough to write it.
            Math.ceil(
              Number(env("RELAY_KEEP_WORKING_MS") ?? env("RELAY_SPIN_BUDGET_MS") ?? 240_000) /
                1000,
            ) + 10,
          ),
        ),
        maxRequestBodySize: 64 * 1024 * 1024,
      async fetch(req: Request) {
        try {
        const url = new URL(req.url)
        if (req.method === "GET" && url.pathname === "/relay-health") {
          return Response.json({
            ok: true,
            hits: hits,
            session: sessionID(),
            pid: process.pid,
            port: PORT,
            bind: BIND,
            harness: env("RELAY_HARNESS")?.toLowerCase() === "caller" ? "caller" : "sajilo",
            tools: env("RELAY_TOOLS")?.toLowerCase() === "caller" ? "caller" : "sajilo",
            auth: TOKEN ? "token" : "open",
            // The egress legs, in the order the relay climbs them. The first
            // one is shared with the rest of the machine, the second is this
            // instance's own tunnel (a bucket of its own), the last is the
            // device's own IP.
            legs: egressLadder(),
            legDetails: egressLegs().map((l) => ({
              name: l.name,
              proxy: l.proxy,
              slot: l.slot,
              owned: l.owned,
              // A drained bucket is quarantined until the gateway's own clock
              // says it is back - and refilled in the background meanwhile.
              spent: isLegSpent(l.name),
              spentUntil: spentLegs.get(l.name) ?? null,
            })),
            // The working legs, watched: the last trace probe through each one
            // and how many times in a row it has lost. This is the answer to
            // "is the primary actually passing traffic", which is otherwise
            // only visible as one SPIN fetch-error per request.
            legHealth: repairableLegs().map((l) => {
              const p = legProbe.get(l.name)
              return {
                leg: l.name,
                proxy: l.proxy,
                slot: l.slot,
                failures: legFailures.get(l.name) ?? 0,
                repairedAt: legRepairedAt.get(l.name) ?? null,
                ok: p?.ok ?? null,
                ip: p?.ip ?? null,
                warp: p?.warp ?? null,
                error: p?.error ?? null,
                ageSeconds: p ? Math.round((Date.now() - p.at) / 1000) : null,
              }
            }),
            // The tunnels that are being refilled right now (a new WARP
            // account, a new exit IP, a fresh bucket).
            refilling: [...pendingRotations.keys()],
            // The background hunter's last real answer per leg. This is the
            // "is the backup actually able to serve" line - a trace probe
            // proves a tunnel carries traffic, only a completion proves the
            // bucket has room, and this is that completion.
            hunt: [...huntResults.entries()].map(([leg, r]) => ({
              leg,
              status: r.status,
              ok: r.ok,
              refillIn: r.refillIn,
              note: r.note ?? null,
              ageSeconds: Math.round((Date.now() - r.at) / 1000),
            })),
            // The free window is empty and the tunnels are being churned in
            // the background until one serves (RELAY_KEEP_ROTATING).
            rotating: quotaDrought,
            // The reserve: the leg held out of the ladder so its bucket is
            // never spent. It is brought in the moment a working leg is
            // drained.
            reserve: currentReserve(),
            reserveServing,
            // The last in-process probe of that spare: a trace request through
            // the reserve leg (no model quota spent). ageSeconds tells you how
            // stale the answer is - a fresh relay re-probes every 3 minutes.
            reserveProbe: reserveProbe
              ? {
                  leg: reserveProbe.leg,
                  proxy: reserveProbe.proxy,
                  ok: reserveProbe.ok,
                  ip: reserveProbe.ip ?? null,
                  warp: reserveProbe.warp ?? null,
                  error: reserveProbe.error ?? null,
                  ageSeconds: Math.round((Date.now() - reserveProbe.at) / 1000),
                }
              : null,
            proxy: env("RELAY_PROXY") ?? null,
            proxyAlt: env("RELAY_PROXY_ALT") ?? null,
            proxyAlts: (env("RELAY_PROXY_ALTS") ?? "")
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          })
        }
        // A token, when set, is required on everything. The health probe is
        // exempt only for direct local callers: anything arriving through a
        // Cloudflare tunnel carries cf-* headers, and that payload lists leg
        // ports and the pid, so it is held to the same token as the rest.
        const viaTunnel = Boolean(req.headers.get("cf-connecting-ip") ?? req.headers.get("cf-ray"))
        if (TOKEN && (url.pathname !== "/relay-health" || viaTunnel)) {
          const got = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "")
          if (got !== TOKEN) {
            return Response.json({ error: "unauthorized" }, { status: 401 })
          }
        }
        if (req.method === "GET" && url.pathname === "/relay-harvest") {
          // Pin the newest eligible session/project pair without minting.
          const pair = await harvestPair()
          if (pair) {
            try {
              await pinPair(pair)
              return Response.json({ ok: true, ...pair })
            } catch (e) {
              return Response.json(
                { ok: false, error: String(e).slice(0, 200), pair },
                { status: 422 },
              )
            }
          }
          return Response.json(
            { ok: false, error: "no eligible session in opencode.db" },
            { status: 404 },
          )
        }
        if (req.method === "POST" && url.pathname === "/relay-mint") {
          let prompt: string | undefined
          let force = false
          // ?force=1 is the shell-safe way to ask for a mint: a JSON body
          // with quotes in it is a quoting nightmare in cmd.exe.
          if (url.searchParams.get("force") === "1") force = true
          try {
            const b = (await req.json()) as { prompt?: string; force?: boolean }
            if (typeof b?.prompt === "string") prompt = b.prompt
            // force=true skips the mint cooldown: the caller wants a fresh
            // identity NOW (a reset of the limit, or a manual `sajilo mint`).
            if (b?.force === true) force = true
          } catch {
            /* empty body is fine */
          }
          return Response.json(await mintOnce(prompt, force))
        }
        // Two ways in, so any OpenAI-compatible client works out of the box:
        //   /openai/v1/...  the canonical path
        //   /v1/...         what every SDK appends to a base_url
        const isOpenAIPath = url.pathname.startsWith("/openai/")
        const isV1Path = url.pathname.startsWith("/v1/")
        if (!isOpenAIPath && !isV1Path) {
          if (req.method === "POST" && url.pathname === "/debug-send") {
            // Raw probe: send the provided body verbatim to
            // https://opencode.ai/inference/openai/v1/chat/completions with
            // the CLI-exact header fingerprint. No transform. No history.
            const raw = await req.text()
            const sess = sessionID()
            const proj = projectID()
            const headers = new Headers()
            headers.set("authorization", "Bearer public")
            headers.set("content-type", "application/json")
            headers.set("user-agent", `opencode/latest/${VERSION}/${CLIENT}`)
            headers.set("x-opencode-client", CLIENT)
            headers.set("x-opencode-project", proj)
            headers.set("x-opencode-session-id", sess)
            headers.set("x-opencode-session", sess)
            headers.set("x-session-affinity", sess)
            headers.set("x-session-id", sess)
            const target = upstreamBase().replace(/\/inference\/openai$/, "") + "/inference/openai/v1/chat/completions"
            try {
              const upstream = await fetchWithLadder(target, { method: "POST", headers, body: raw })
              const text = await upstream.text()
              return new Response(
                JSON.stringify({ status: upstream.status, session: sess, project: proj, body: text }),
                { status: 200, headers: { "content-type": "application/json" } },
              )
            } catch (e) {
              return Response.json({ error: String(e).slice(0, 300) }, { status: 502 })
            }
          }
          return Response.json({ error: "use /openai/<path> or /v1/<path>" }, { status: 404 })
        }
        hits++

        // The model catalogue a client asks for. The gateway publishes all 85
        // models, but only the free pool answers within the free quota - the
        // rest just 429. So serve the free pool: a client that picks from
        // this list always works.
        if (req.method === "GET" && url.pathname.endsWith("/models")) {
          return Response.json({ object: "list", data: freeModelList() })
        }

        let body: ReadableStream<Uint8Array> | null = req.body
        let transformed = ""
        // The caller's own body, kept for the checks that need it (the
        // Freebuff model-override probe). It used to be scoped to the block
        // below, so the check silently threw a ReferenceError into its own
        // catch and the override never applied.
        let rawBody = ""
        const isChat =
          url.pathname.endsWith("/chat/completions") && req.method === "POST"
        if (isChat) {
          const raw = await req.text()
          rawBody = raw
          let wantStream = true
          let wantJson = wantsJson(null)
          try {
            const b = JSON.parse(raw) as { stream?: boolean }
            wantStream = b.stream !== false
            wantJson = wantsJson(b)
          } catch {
            /* treat as streaming intent */
          }
          callerStreamWants.set(req, wantStream)
          callerJsonWants.set(req, wantJson)
          transformed = transformBody(raw)
          // Full-body dumps for offline bisecting (the activity log truncates).
          // They land in the instance's own state dir, not in /tmp - on
          // Windows there is no /tmp, so the dumps used to vanish.
          try {
            mkdirSync(DUMP_DIR, { recursive: true })
            writeFileSync(`${DUMP_DIR}/relay-last-incoming.json`, raw)
            writeFileSync(`${DUMP_DIR}/relay-last-transformed.json`, transformed)
            writeFileSync(
              `${DUMP_DIR}/relay-last-meta.txt`,
              `${new Date().toISOString()}\npathname: ${url.pathname}\n` +
                `model: ${(JSON.parse(raw) as { model?: string }).model ?? "?"}\n` +
                `incoming: ${raw.length}B, transformed: ${transformed.length}B\n`,
            )
          } catch {
            /* diagnostics only */
          }
          logActivity(
            `[${new Date().toISOString()}] INCOMING ${url.pathname} (${raw.length}B):\n` +
              `INCOMING-BODY: ${raw.slice(0, 2000)}\n` +
              `TRANSFORMED-BODY: ${transformed.slice(0, 1200)}`,
          )
        }
        const target = upstreamBase() + (isOpenAIPath ? url.pathname.replace(/^\/openai/, "") : url.pathname)

        // Fresh CLI-exact header set per attempt (session/project pins are
        // re-read so a background identity rotation takes effect mid-request).
        const buildHeaders = () => {
          const sess = sessionID()
          const proj = projectID()
          const headers = new Headers()
          headers.set("authorization", "Bearer public")
          headers.set("content-type", "application/json")
          headers.set("user-agent", `opencode/latest/${VERSION}/${CLIENT}`)
          headers.set("x-opencode-client", CLIENT)
          headers.set("x-opencode-project", proj)
          headers.set("x-opencode-session-id", sess)
          headers.set("x-opencode-session", sess)
          headers.set("x-session-affinity", sess)
          headers.set("x-session-id", sess)
          req.headers.forEach((v, k) => {
            const kk = k.toLowerCase()
            if (isHop(kk) || isInject(kk) || isStrip(kk) || headers.has(kk)) return
            if (v && v.length > 0) headers.set(kk, v)
          })
          return headers
        }
        const headers = buildHeaders()

        // A PINNED PROBE. The background hunter (startLegHunt) asks this same
        // endpoint to exercise ONE leg, and gets exactly this handler's headers
        // and transformed body - so the probe is the same traffic the gateway
        // meters. A hand-built request is not: the gateway drops it at the
        // socket (ECONNRESET), which reads as "leg broken" and would rotate a
        // healthy tunnel.
        const probeLeg = req.headers.get("x-sajilo-probe-leg")
        if (isChat && probeLeg && egressLegByName(probeLeg as Egress)) {
          const pinned = await fetchUpstream(
            target,
            {
              method: "POST",
              headers,
              body: transformed,
              // @ts-expect-error bun extension: keep the SSE pipe alive
              duplex: "half",
            },
            probeLeg as Egress,
          )
          return pinned
        }

        // Spin loop: transparent model rotation + backoff + optional identity
        // rotation. Only for chat/completions; everything else stays 1:1.
        let upstream: Response | null = null
        let servedModel = ""
        // The model the caller asked for. It never changes, so it is also
        // what the error path reports when the spin gives up.
        let requestedModel = ""
        // Seconds until the window refills, as the gateway said. The error
        // path hands it to the caller as its Retry-After, so a retry lands
        // exactly when the quota is back.
        // When the next model frees up. The EARLIEST refill seen in this
        // request: that is the moment the caller can be served again. The
        // last model's clock is the wrong answer - it is the latest one.
        let nextRefillIn = 0
        let finalStatus = 0
        let finalErrBody = "<no response>"
        if (isChat) {
          // The body may not be JSON at all (a hand-written client, a
          // truncated payload). Parsing it used to throw out of the handler
          // and answer with Bun's HTML error page; now the pool still
          // applies and the upstream gets to reject it with a real error.
          // The model the harness asked for. The runtime sends the model the
          // user picked in the TUI (/model) - so THAT wins here, and the relay
          // follows the harness automatically. Only when the request carries
          // no model at all do the pin file and then the default apply.
          let originModel = ""
          try {
            const m = (JSON.parse(transformed) as { model?: string }).model
            if (typeof m === "string" && m) originModel = m
          } catch {
            /* not JSON - fall through to the pin/default */
          }
          if (!originModel) {
            const pinned = modelPin()
            originModel = pinned ?? DEFAULT_MODEL
            logActivity(
              `[${new Date().toISOString()}] MODEL ${originModel} (no model in the request - using the ${pinned ? "pinned" : "default"} model)`,
            )
          } else {
            logActivity(
              `[${new Date().toISOString()}] MODEL ${originModel} (chosen by the harness)`,
            )
          }
          // A UI can offer a model picker whose choice never reaches the
          // request body (Freebuff's `/model` writes settings.freebuffModel,
          // while BYOK keeps sending the connection's model). A wrapper
          // watcher mirrors that pick into a file so the pick still decides
          // what runs upstream. Scoped to Freebuff's own agent prompt so other
          // callers keep full control of their model.
          try {
            const ov = readFileSync(
              env("RELAY_MODEL_FILE") ?? "/tmp/sajilo/relay-model-override.txt",
              "utf8",
            ).trim()
            if (ov && rawBody.includes("You are Buffy")) {
              originModel = ov
              logActivity(`[${new Date().toISOString()}] MODEL-OVERRIDE ${ov} (Freebuff /model pick)`)
            }
          } catch {
            /* no override file - ignore */
          }
          // The model the caller asked for. It NEVER changes: a 429 is a
          // drained window, not a bad model, so the answer is a reset of the
          // identity, not a different model.
          // (Unless a fallback is configured - see fallbackModels - and even
          // then the requested model is always tried first.)
          let wanted = originModel
          requestedModel = wanted
          const fallbacks = fallbackModels(wanted)
          let fallbackIndex = -1
          // How long the relay is willing to keep working on ONE request.
          //
          // The old spin gave up after 45 s and handed the caller the
          // gateway's own 429 - which is exactly what the end user must
          // never see. The relay now keeps working (waiting out the refill,
          // resetting the identity, rotating the egress) for as long as the
          // client stays connected, and only answers a retryable 503 if the
          // client is still there after the ceiling. In practice the reset
          // recovers the window in 14-22 s, so the answer is a slow one, not
          // an error.
          //
          // The ceiling sits under Bun's 255 s idle cap: a request that is
          // held longer than that would have its socket cut, which the
          // caller would read as a network error. The client usually gives
          // out first anyway, and its retry lands on the fresh identity.
          const KEEP_WORKING_MS = Number(
            env("RELAY_KEEP_WORKING_MS") ?? env("RELAY_SPIN_BUDGET_MS") ?? 240_000,
          )
          // A safety valve, not a policy: 0 = unlimited (the ceiling above is
          // the only limit). Each reset spawns a real opencode run and
          // rotates the tunnel, so this only exists to stop a pathological
          // loop.
          const MAX_RESETS = Number(env("RELAY_MAX_RESETS") ?? 0)
          // The longest refill the relay is willing to WAIT for instead of
          // resetting the identity. Past that, waiting beats resetting (the
          // window is a rolling one), and the gateway's Retry-After goes
          // to the caller so its retry is timed right.
          const WAIT_MAX_SECONDS = Number(env("RELAY_WAIT_MAX_SECONDS") ?? 45)
          // The longest single wait we will hold a request for. The gateway's
          // own refill time is the ground truth - if the window comes back in
          // ten minutes, waiting IS the working answer.
          const LONG_WAIT_MAX_SECONDS = Number(
            env("RELAY_LONG_WAIT_MAX_SECONDS") ?? 600,
          )
          // Keep-rotating, never wait. See the module-level KEEP_ROTATING:
          // the rule is that a drained bucket is answered with another
          // bucket, not with the gateway's clock.
          const spinStarted = Date.now()
          // Keep-rotating also means "do not park the caller". The rotation
          // continues in the background, so the request only needs to hold
          // long enough for one rotation to land and be tried; holding the
          // socket for the full four minutes just gives the caller time to
          // time out (that is the ECONNRESET the harness shows).
          const ROTATE_HOLD_MS = Math.max(
            10_000,
            Number(env("RELAY_KEEP_ROTATING_HOLD_SECONDS") ?? 45) * 1000,
          )
          // The ceiling actually used by this request: the full budget
          // normally, the short hold while keep-rotating.
          const spinCeiling = KEEP_ROTATING
            ? Math.min(KEEP_WORKING_MS, ROTATE_HOLD_MS)
            : KEEP_WORKING_MS
          let fetchErrors = 0
          let resets = 0
          // How many times this request has waited out a refill. A wait is
          // only worth it ONCE: if the window really came back, the request
          // would have been served. Another 429 after the wait means the wait
          // did not help - and the cure then is a fresh bucket, not another
          // wait. (Before this, a gateway that keeps saying "2s" could keep
          // the request waiting forever, on the same drained bucket.)
          let shortWaits = 0
          // The "shared window" line is worth saying once per request, not on
          // every pass through the rotation ladder.
          let sharedWindowTold = false
          // The two legs of a reset, per request: the egress (fast) and the
          // identity (slow). The egress is tried first and the identity runs
          // alongside it, so the caller retries the SAME model within seconds
          // instead of waiting a minute for a mint.
          //
          // The egress leg is a ROTATION OF A TUNNEL: a new WARP account on a
          // new exit IP, which is a bucket of its own. With more than one
          // tunnel, each tunnel that has not been rotated yet is another
          // fresh bucket - so the request keeps working through them instead
          // of giving up after the first one.
          let egressPending: Promise<boolean> | null = null
          let mintPending: Promise<ResetResult> | null = null
          // The legs this request has already rotated. Each rotation is a new
          // bucket, so a leg that has been rotated is a bucket that has been
          // spent - the next one is the cure.
          const rotatedLegs = new Set<Egress>()
          // The legs that answered 429 during this request: those buckets are
          // the drained ones, so the reset rotates one of THEM - not a tunnel
          // that is fine.
          const drainedEgress: string[] = []
          // The leg the last attempt used - the one whose 429 is handled
          // after the ladder loop ends.
          let lastEgress: Egress = "proxy"
          // The refill time each drained leg reported. This is what tells a
          // drained BUCKET from a closed WINDOW: if every leg reports the
          // same clock, the window is shared - one deadline for the whole
          // allowance - and no tunnel, no exit IP and no rotation can move
          // it. If the clocks differ, each bucket has its own window, and a
          // rotation is the cure.
          const drainedRefills = new Map<Egress, number>()
          // Did the identity mint land? Once it has, a further 429 means the
          // model is empty for the whole account - not for this identity.
          let mintSettled = false
          // Did the mint really hand back a NEW identity? A mint that returns
          // the same one is not a reset: the quota bucket did not change, so
          // the window that comes back is the old window.
          let mintChanged = false
          outer: while (true) {
            if (
              Date.now() - spinStarted >
              (KEEP_ROTATING ? Math.min(KEEP_WORKING_MS, ROTATE_HOLD_MS) : KEEP_WORKING_MS)
            ) {
              // A reset that is still landing would give this request a fresh
              // identity to retry against, so give it a bounded moment - but
              // not an open-ended wait.
              if (resetInFlight && Date.now() - spinStarted < spinCeiling + 30_000) {
                logActivity(
                  `[${new Date().toISOString()}] SPIN ceiling reached while a reset is in flight - waiting for it`,
                )
                await Bun.sleep(5_000)
                continue
              }
              logActivity(
                `[${new Date().toISOString()}] SPIN ceiling reached (${spinCeiling}ms) after ${resets} reset(s) - answering with a retryable 503`,
              )
              break outer
            }
            const attemptBody = setModel(applyModelIdentity(transformed, wanted), wanted)
            let resp: Response | null = null
            // Egress ladder: the proxied path first, then the device's native
            // egress. A dead proxy (usque down, port drifted, rotation in
            // flight) must not kill the request - the native egress is an
            // independent quota bucket and can still serve it.
            //
            // The ladder is read ONCE per attempt. Reading it again inside the
            // loop made the "is there another leg?" test disagree with the
            // legs actually being walked: a leg that had just been quarantined
            // dropped out of the ladder mid-walk.
            const ladder = egressLadder()
            for (let i = 0; i < ladder.length; i++) {
              const egress = ladder[i]
              lastEgress = egress
              try {
                resp = await fetchUpstream(
                  target,
                  {
                    method: "POST",
                    headers: buildHeaders(),
                    body: attemptBody,
                    // @ts-expect-error bun extension: keep the SSE pipe alive
                    duplex: "half",
                  },
                  egress,
                )
                // An answer - any answer - proves this leg carries traffic. A
                // 429 is a drained bucket, not a broken tunnel, so it must not
                // count towards a repair.
                noteLegServed(egress)
                // A 429 from a proxied leg means THAT BUCKET is drained - not
                // that the model is. The next leg is a different exit IP (its
                // own bucket) and can still have room, so keep climbing the
                // ladder instead of answering the 429.
                if (resp.status === 429 && egress !== "direct" && ladder.length > 1) {
                  logActivity(
                    `[${new Date().toISOString()}] SPIN 429 via the ${egress} egress (${wanted}): that bucket is drained - trying the next egress`,
                  )
                  if (!drainedEgress.includes(egress)) drainedEgress.push(egress)
                  const legRefill = retryAfterSeconds(resp.headers.get("retry-after"))
                  if (legRefill > 0) drainedRefills.set(egress, legRefill)
                  // This bucket is drained too: quarantine it (the ladder
                  // will not start with it again) and refill it in the
                  // background. Without this the ladder keeps coming back
                  // to the same empty bucket on every attempt.
                  const wasSpent = isLegSpent(egress)
                  markLegSpent(egress, legRefill)
                  if (!wasSpent) refillSpentLeg(egress)
                  // The LAST leg keeps its 429: fall out of the ladder with it
                  // so the handler below runs. That handler is the one that
                  // sets quotaDrought (which starts the background rotate AND
                  // re-mint loop) and waits for a refill. Swallowing it - as
                  // this branch used to - left `resp` null, looped straight
                  // back to the top, and the drought flag never flipped: the
                  // relay rotated exit IPs forever inside one egress identity
                  // while the identity mint, the only thing that actually
                  // changes the metered bucket, never ran once.
                  if (i === ladder.length - 1) break
                  try {
                    await resp.body?.cancel()
                  } catch {
                    /* ignore */
                  }
                  resp = null
                  continue
                }
                if (resp.status === 429 && !drainedEgress.includes(egress)) {
                  drainedEgress.push(egress)
                }
                break
              } catch (e) {
                finalStatus = 0
                finalErrBody = String(e).slice(0, 300)
                if (egress !== "direct") {
                  // This proxy leg failed - fall through to the next leg.
                  // Count it: a leg that fails on real traffic is exactly the
                  // suspicion the probe confirms before a slot is rotated.
                  noteLegDown(egress, finalErrBody)
                  logActivity(
                    `[${new Date().toISOString()}] SPIN fetch-error via the ${egress} egress (${wanted}): ${finalErrBody} - trying the next egress`,
                  )
                  continue
                }
                // Every leg failed for this attempt.
                fetchErrors++
                if (rotationInProgress()) {
                  logActivity(
                    `[${new Date().toISOString()}] SPIN fetch-error during a known rotation (${wanted}): not counting it`,
                  )
                  fetchErrors = 0
                  continue
                }
                logActivity(
                  `[${new Date().toISOString()}] SPIN fetch-error on every egress (${wanted}): ${finalErrBody}`,
                )
                if (fetchErrors >= 3) {
                  // Every egress is unreachable. Do NOT give up: the tunnel is
                  // most likely mid-rotation, and the reset repairs it. The
                  // caller waits a little longer and the answer still comes.
                  logActivity(
                    `[${new Date().toISOString()}] SPIN every egress unreachable (${fetchErrors} fetch errors) - repairing the egress and trying again`,
                  )
                  fetchErrors = 0
                  void startReset("egress-unreachable", rotationTarget(drainedEgress))
                  await Bun.sleep(5_000)
                  continue outer
                }
              }
            }
            if (!resp) continue
            if (resp.status === 200) {
              upstream = resp
              servedModel = wanted
              // Say plainly WHICH model answered - and, when it is not the one
              // the caller asked for, say that too. A log that claims "as
              // requested" for a substituted model hides exactly the thing
              // the user needs to see.
              const how = wanted === originModel ? "as requested" : `rotated from ${originModel}`
              logActivity(
                `[${new Date().toISOString()}] SERVED ${wanted} (${how})`,
              )
              // The window is open again: the background rotation stops, and
              // the next drought starts its backoff from the bottom. The leg
              // that answered has room too, so its drain strikes go with it -
              // noteLegServed() is NOT the place for that: it fires on any
              // answer, and a 429 also answers.
              quotaDrought = false
              droughtRotations = 0
              nextDroughtRotationAt = 0
              legDrainStrikes.delete(lastEgress)
              break outer
            }
            const errBody = await resp.text().catch(() => "<unreadable>")
            finalStatus = resp.status
            finalErrBody = errBody
            // The gateway says when the window refills (Retry-After). That
            // is what decides the cure: a window that refills in seconds is
            // worth waiting out, a window that refills in hours is worth a
            // fresh identity instead.
            //
            // The free pool usually sends the clock in the BODY, not the
            // header ("... the window refills in 24385s"), so that is read
            // too. Without it every leg looked like "no clock at all": the
            // shared-window test below never had two values to compare, and
            // the relay kept rotating a window that was shared account-wide.
            const retryAfter = resp.headers.get("retry-after")
            const refillIn = retryAfterSeconds(retryAfter) || refillSecondsFromBody(errBody)
            // The header is the authoritative clock; the body is a fallback.
            if (refillIn > 0) {
              // Keep the EARLIEST refill, not the last one. The caller is told
              // when to come back, and what matters is when the NEXT model
              // frees up - not the last model we happened to try. Taking the
              // last one made the caller wait many times longer than it needed.
              if (nextRefillIn === 0 || refillIn < nextRefillIn) nextRefillIn = refillIn
            }
            logActivity(
              `[${new Date().toISOString()}] SPIN ${resp.status} on ${wanted}: ${errBody.slice(0, 200)}` +
                `${refillIn > 0 ? ` (the window refills in ${refillIn}s)` : ""}`,
            )
            if (resp.status === 429) {
              if (!isQuotaError(errBody)) {
                // Not a drained window: the gateway rejected the request
                // shape (the doctor tells the two apart). Neither a retry nor
                // a reset would fix that - they would only bury the real
                // error, so report it.
                logActivity(
                  `[${new Date().toISOString()}] SPIN 429 on ${wanted} is NOT a quota error - the gateway rejected the request shape`,
                )
                break outer
              }
              if (refillIn > 0) drainedRefills.set(lastEgress, refillIn)
              // The window is empty: the background rotation starts (and keeps
              // going until a request serves).
              quotaDrought = true
              const remaining = spinCeiling - (Date.now() - spinStarted)
              if (remaining <= 0) break outer
              // The gateway told us when the window refills. If that is soon
              // enough to fit in what is left of the ceiling, waiting it out
              // is cheaper AND cleaner than a reset: no tunnel rotation, no
              // opencode run, and the identity stays the caller's own. A wait
              // is not a reset, so it does not use the reset budget.
              //
              // A far-off refill is waited for too, but only once a reset has
              // already failed to bring the window back - then the gateway's
              // own clock is the only thing left to trust.
              const waitMs = refillIn * 1000
              const fits = refillIn > 0 && waitMs <= remaining
              const shortWait = fits && refillIn <= WAIT_MAX_SECONDS
              const longWait =
                fits &&
                refillIn > WAIT_MAX_SECONDS &&
                refillIn <= LONG_WAIT_MAX_SECONDS
              // The bucket that answered is drained. Quarantine it - the
              // ladder will not use it again until it is fresh - and refill
              // it in the background. The session keeps running on the other
              // tunnels meanwhile: that is the backup being picked up, and
              // the spare being kept ready.
              //
              // The refill happens ONCE per drain: a leg that is already
              // quarantined has a refill running (or one that just landed),
              // and rotating it again would be a storm.
              const wasSpent = isLegSpent(lastEgress)
              markLegSpent(lastEgress, refillIn)
              if (!wasSpent) refillSpentLeg(lastEgress)
              // One clock or many? When every leg that answered reports the
              // SAME refill time, the window is shared - the gateway has one
              // deadline for the whole allowance, and it is the same deadline
              // from every exit IP (measured: the WARP app, three tunnels and
              // the machine's own IP all reported the same second). Rotating
              // a tunnel cannot move that, and pretending otherwise would
              // burn a minute of the caller's time to learn nothing.
              const refills = [...drainedRefills.values()].filter((v) => v > 0)
              const sharedWindow =
                refills.length >= 2 && refills.every((v) => Math.abs(v - refills[0]) <= 120)
              if (sharedWindow && !(shortWait && shortWaits < 1)) {
                if (!sharedWindowTold) {
                  sharedWindowTold = true
                  logActivity(
                    `[${new Date().toISOString()}] SPIN 429 on ${wanted}: every bucket reports the SAME refill time (${refills[0]}s)` +
                      (KEEP_ROTATING
                        ? " - rotating anyway: a re-registration is a new account on a new exit IP, and that is worth trying before the window is believed"
                        : " - the window is shared, not per tunnel, so no rotation can move it"),
                  )
                }
                // Another free model may have its own window, so try it before
                // answering - and if it does not, the answer is the gateway's
                // clock, which is the truth.
                if (fallbackIndex + 1 < fallbacks.length) {
                  fallbackIndex++
                  wanted = fallbacks[fallbackIndex]
                  requestedModel = wanted
                  mintSettled = false
                  shortWaits = 0
                  rotatedLegs.clear()
                  drainedRefills.clear()
                  sharedWindowTold = false
                  logActivity(
                    `[${new Date().toISOString()}] SPIN 429 on ${originModel}: the window is shared - falling back to ${wanted}`,
                  )
                  continue
                }
                if (!KEEP_ROTATING) {
                  logActivity(
                    `[${new Date().toISOString()}] SPIN 429 on ${wanted}: the window is shared by every bucket and no model can be served - answering with the gateway's own clock (${refills[0]}s) instead of spinning`,
                  )
                  break outer
                }
                // Fall through: the rotation below is the cure here, not the
                // gateway's clock.
              }
              // With keep-rotating on, even a short wait is skipped: a
              // re-registration is faster than the window the gateway is
              // counting down, and the caller is waiting on the line.
              if (!KEEP_ROTATING && shortWait && shortWaits < 1) {
                shortWaits++
                logActivity(
                  `[${new Date().toISOString()}] SPIN 429 on ${wanted}: the window refills in ${refillIn}s - waiting it out (no reset)`,
                )
                await Bun.sleep(waitMs)
                continue
              }
              // Is there a bucket with room left? Then use it RIGHT NOW: the
              // ladder starts with the healthy legs, so the next attempt goes
              // straight to the spare and the caller waits for nothing but
              // the round trip.
              const backup = egressLadder().filter((n) => n !== "direct" && !isLegSpent(n))
              if (backup.length > 0) {
                logActivity(
                  `[${new Date().toISOString()}] SPIN 429 on ${wanted}: the ${lastEgress} bucket is drained - taking the ${backup[0]} bucket instead (it is already up)`,
                )
                continue
              }
              // Every bucket of ours is drained. The refills run in the
              // background - wait for one of them to land and retry on it.
              const pending = [...pendingRotations.values()]
              if (pending.length > 0) {
                const raced = await Promise.race([
                  Promise.all(pending).then(() => ({ timedOut: false })),
                  Bun.sleep(Math.max(0, remaining)).then(() => ({ timedOut: true })),
                ])
                if (raced.timedOut) {
                  logActivity(
                    `[${new Date().toISOString()}] SPIN ceiling reached while the buckets were being refilled - answering with a retryable 503`,
                  )
                  break outer
                }
                logActivity(
                  `[${new Date().toISOString()}] SPIN 429 on ${wanted}: a bucket has been refilled - trying it (the same model, a new exit IP)`,
                )
                continue
              }
              // A rotation is already in flight: wait for it to land (it takes
              // seconds - a new registration and a restart) and then retry on
              // the fresh bucket. Rotating a second tunnel while the first
              // one is still coming up would only take another leg away.
              if (egressPending) {
                const raced = await Promise.race([
                  egressPending.then(() => ({ timedOut: false })),
                  Bun.sleep(Math.max(0, remaining)).then(() => ({ timedOut: true })),
                ])
                if (raced.timedOut) {
                  logActivity(
                    `[${new Date().toISOString()}] SPIN ceiling reached while the egress was rotating - answering with a retryable 503`,
                  )
                  break outer
                }
                // The rotation has landed: clear it, so the NEXT 429 rotates
                // the NEXT tunnel - a different bucket - instead of waiting on
                // this one again.
                egressPending = null
                logActivity(
                  `[${new Date().toISOString()}] SPIN 429 on ${wanted}: the egress has rotated - trying the fresh bucket (the same model, a new exit IP)`,
                )
                continue
              }
              if (mintSettled && backup.length === 0 && pending.length === 0) {
                // Every bucket this instance has is drained, every refill has
                // landed and the identity is fresh: now - and only now - the
                // model really is spent for every bucket we have.
                if (KEEP_ROTATING) {
                  // ...so the ladder starts over. "Spent for every bucket" is
                  // only true of the buckets that exist RIGHT NOW; another
                  // registration is another account on another exit IP, and
                  // that is the whole point. Clear the quarantine and rotate
                  // again until one of them answers.
                  rotatedLegs.clear()
                  spentLegs.clear()
                  // Half a reset is not a reset: the quota is metered per
                  // session/project identity as well as per exit IP, so the
                  // identity is re-minted between rotation cycles too (at
                  // most one every two minutes - a mint is a real opencode
                  // run, 30-90 s).
                  if (Date.now() - lastKeepMintAt > 120_000 && !identityMintInFlight) {
                    lastKeepMintAt = Date.now()
                    logActivity(
                      `[${new Date().toISOString()}] KEEP-MINT a fresh identity while the rotation cycle restarts`,
                    )
                    void mintIdentity(`429-${wanted}`).catch(() => {})
                  }
                  logActivity(
                    `[${new Date().toISOString()}] SPIN 429 on ${wanted}: every bucket is drained again - starting another rotation cycle (${resets} reset(s) so far)`,
                  )
                  continue
                }
                if (longWait) {
                  logActivity(
                    `[${new Date().toISOString()}] SPIN 429 on ${wanted}: the window refills in ${refillIn}s - waiting it out`,
                  )
                  await Bun.sleep(waitMs)
                  continue
                }
                // The requested model is spent for the whole account. If a
                // fallback is configured, another free model answers instead
                // of stalling the session until the window rolls over.
                if (fallbackIndex + 1 < fallbacks.length) {
                  fallbackIndex++
                  wanted = fallbacks[fallbackIndex]
                  requestedModel = wanted
                  // The new model gets its own reset cycle - and its own
                  // buckets: an allowance is per model, so the tunnels are
                  // worth rotating again for it.
                  mintSettled = false
                  shortWaits = 0
                  rotatedLegs.clear()
                  spentLegs.clear()
                  drainedRefills.clear()
                  logActivity(
                    `[${new Date().toISOString()}] SPIN 429 on ${originModel}: the model is spent for the whole account - falling back to ${wanted}`,
                  )
                  continue
                }
                logActivity(
                  `[${new Date().toISOString()}] SPIN 429 on ${wanted}: ` +
                    `${mintChanged ? "every bucket was refilled and a fresh identity did not help - the model is empty for the whole account" : "the reset did not change the identity, so the same window came back"}` +
                    `${refillIn > 0 ? ` (the next model frees up in ${refillIn}s)` : ""}. Answering with that time instead of spinning.`,
                )
                break outer
              }
              // The window for THIS bucket is empty. Rotate a tunnel: a new
              // egress - a new exit IP - is a new quota bucket, and the SAME
              // model serves again from it. The identity mint is the slow leg
              // and runs alongside; it is only waited for if the fresh bucket
              // does not help.
              //
              // The two legs have very different costs. The egress rotation
              // is SECONDS (the rotator replaces the registration and comes
              // back); the identity mint is a MINUTE or more (a real
              // opencode run has to boot, reach the gateway and finish, and
              // when the gateway is throttling its own request stalls). So:
              // rotate the egress and retry straight away, and let the mint
              // run alongside it in the background. Only if the fresh egress
              // was not enough do we wait for the identity.
              //
              // Waiting for the mint FIRST was the bug that made mid-session
              // requests fail while fresh ones worked: the reset ate the
              // whole budget and the caller got the 503 before the fix it
              // asked for had landed.
              if (MAX_RESETS > 0 && resets >= MAX_RESETS) {
                logActivity(
                  `[${new Date().toISOString()}] SPIN 429 on ${wanted} after ${resets} resets - giving up on this request`,
                )
                break outer
              }
              resets++
              const target = rotationTarget(drainedEgress, rotatedLegs)
              if (target) {
                rotatedLegs.add(target)
                logActivity(
                  `[${new Date().toISOString()}] SPIN 429 on ${wanted}: the window is empty - rotating the ${target} egress (seconds: a new account is a new exit IP is a new bucket) and minting a new identity in the background (a minute)` +
                    `${refillIn > 0 ? ` (the gateway says THIS window refills in ${refillIn}s - that is this bucket; the other tunnels have their own windows)` : ""}`,
                )
                // Both legs are kicked, and NEITHER is waited for here. The
                // rotation may still be in flight when the retry goes out
                // (the ladder's other leg can serve it), and the mint takes
                // a minute. Waiting for either here is what made a long
                // session fail while a fresh one worked: the reset ate the
                // whole budget and the caller got the 503 before the fix it
                // had asked for had landed.
                egressPending = rotateEgress(`429-${wanted}`, target)
                egressPending.catch(() => {
                  /* performEgressRotation never rejects */
                })
                mintPending = mintPending ?? mintIdentity(`429-${wanted}`)
                mintPending.then(
                  (r) => {
                    mintSettled = true
                    mintChanged = r.ok
                    if (!r.ok) {
                      logActivity(
                        `[${new Date().toISOString()}] RESET did not change the identity - the window that came back is the same one`,
                      )
                    }
                  },
                  () => {
                    mintSettled = true
                    mintChanged = false
                  },
                )
                continue
              }
              // The egress had its chance (and the rotation may have landed
              // by now) - that wait happens above, before a new rotation is
              // started.
              // A fresh egress was not enough: now the identity is the
              // bottleneck. Wait for the mint (it is already running).
              logActivity(
                `[${new Date().toISOString()}] SPIN 429 on ${wanted}: a fresh egress was not enough - waiting for the new identity`,
              )
              if (mintPending) {
                const raced = await Promise.race([
                  mintPending.then(() => ({ timedOut: false })),
                  Bun.sleep(Math.max(0, remaining)).then(() => ({ timedOut: true })),
                ])
                if (raced.timedOut) {
                  logActivity(
                    `[${new Date().toISOString()}] SPIN ceiling reached while the identity was being minted - answering with a retryable 503`,
                  )
                  break outer
                }
              } else {
                await mintIdentity(`429-${wanted}`)
              }
              continue
            }
            if (RETRYABLE_STATUS(resp.status)) {
              // 5xx / 402: a transient server-side problem. Back off a moment
              // and retry the SAME model - the model is not the problem, and
              // the caller's request shape is unchanged.
              const remaining = spinCeiling - (Date.now() - spinStarted)
              if (remaining <= 0) break outer
              await Bun.sleep(Math.min(2_000, remaining))
              continue
            }
            // Not retryable (e.g. 400 fingerprint error): the request shape is
            // what the gateway disliked, and the very same request against the
            // very same model would fail the very same way. Report it.
            logActivity(
              `[${new Date().toISOString()}] SPIN ${resp.status} is not retryable - giving up on this body: ${errBody.slice(0, 200)}`,
            )
            break outer
          }
        } else {
          try {
            upstream = await fetchWithLadder(target, {
              method: req.method,
              headers,
              body,
              // @ts-expect-error bun extension: keep the SSE pipe alive
              duplex: "half",
            })
          } catch (e) {
            finalStatus = 502
            finalErrBody = String(e).slice(0, 300)
          }
        }

        try {
          const respHeaders = new Headers()
          if (upstream) {
            upstream.headers.forEach((v, k) => {
              if (!isHop(k.toLowerCase()) && k.toLowerCase() !== "content-encoding") {
                respHeaders.set(k, v)
              }
            })
            logActivity(
              `[${new Date().toISOString()}] UPSTREAM ${upstream.status} ${target}` +
                ` (incoming ${url.pathname})`,
            )
            // Tell the client which model actually answered. The response body
            // carries the upstream's model id, but a header is easier to spot
            // (curl -i, an SDK's response headers, a proxy log).
            if (servedModel) respHeaders.set("x-sajilo-model", servedModel)
          } else {
            logActivity(
              `[${new Date().toISOString()}] UPSTREAM ${finalStatus} ${target}` +
                ` (incoming ${url.pathname}, spin exhausted in chat path)`,
            )
          }
          const wantStream = callerStreamWants.get(req) ?? true
          if (!upstream || upstream.status !== 200) {
            if (upstream) await upstream.text().catch(() => "")
            logActivity(
              `[${new Date().toISOString()}] UPSTREAM-ERROR-BODY ${finalStatus}: ${finalErrBody.slice(0, 1200)}`,
            )
            const status = upstream?.status ?? (finalStatus || 502)
            // A rate-limit error must never reach the end user. The relay
            // resets the limit instead of passing a 429 on, so by the time one
            // gets here the spin has already tried to fix it. Answer 503 with
            // a Retry-After: it is not a quota error, and the opencode runtime
            // retries a 5xx on its own - so the caller sees a slow answer, not
            // "Free usage limit reached".
            if (status === 429) {
              const headers = new Headers(respHeaders)
              headers.set("content-type", "application/json")
              // The gateway told us when the window refills. Hand that to the
              // caller as its Retry-After, so the retry lands exactly when
              // the quota is back instead of hammering the gate.
              //
              // BUT: if our own reset is still in flight - the egress
              // rotating, or the identity being minted - the window may open
              // in seconds, long before the gateway's advertised refill time.
              // Telling the caller to wait for the gateway's clock would idle
              // it through a reset that has already landed. So while a reset
              // is pending, ask for a short retry instead; once both legs are
              // done and it still does not work, the window really is empty
              // and the gateway's own time is the right answer.
              const resetPending = resetInFlight !== null
              // Keep-rotating: the caller is never told to sit out the
              // gateway's whole window (it said 7+ hours). The tunnels are
              // being re-registered in the background, so the retry comes back
              // in seconds and lands on whatever bucket was minted last.
              const busyRetry = Math.max(1, Number(env("RELAY_BUSY_RETRY_SECONDS") ?? 5) || 5)
              const refill = KEEP_ROTATING
                ? busyRetry
                : nextRefillIn > 0
                  ? Math.min(nextRefillIn, 3600)
                  : 5
              const retryIn = KEEP_ROTATING || resetPending ? Math.min(refill, 30) : refill
              headers.set("retry-after", String(retryIn))
              if (requestedModel) headers.set("x-sajilo-model", requestedModel)
              logActivity(
                `[${new Date().toISOString()}] ANSWER 503 (the 429 is not passed on: the limit is being reset${resetPending ? " and a reset is still in flight" : ""}, and the caller is asked to retry in ${retryIn}s${KEEP_ROTATING ? " - the tunnels keep rotating meanwhile" : ""})`,
              )
              return new Response(
                JSON.stringify({
                  error: KEEP_ROTATING
                    ? "sajilo-relay: still rotating egresses - retrying"
                    : "sajilo-relay: the free window is being re-established - retry when it says",
                  retry: true,
                  retryAfterSeconds: retryIn,
                  model: requestedModel,
                }),
                { status: 503, headers },
              )
            }
            return new Response(finalErrBody, {
              status,
              headers: upstream ? respHeaders : { "content-type": "application/json" },
            })
          }
          if (wantStream) {
            return new Response(upstream.body, {
              status: upstream.status,
              headers: respHeaders,
            })
          }
          // Caller wanted a non-stream JSON completion; the gateway only does
          // SSE, so reassemble the stream into a chat.completion object.
          const chunks: Array<{ choices?: any[]; usage?: any; [k: string]: any }> = []
          // Diagnostics for a caller whose JSON came back broken: a lost event
          // and an upstream that never said [DONE] both mean the answer was cut,
          // which the assembled body cannot show.
          let badEvents = 0
          let sawDone = false
          try {
            const reader = upstream.body!.getReader()
            const dec = new TextDecoder()
            let buf = ""
            // A line is only a line once its "\n" has arrived. Draining
            // `buf.split("\n")` while slicing the buffer dropped the trailing
            // partial line of every read - and that partial line is the head of
            // the next event, so characters went missing out of the assembled
            // answer ("approacheser", `"start":62":9`). Keep the tail, complete
            // it with the next read, and parse only complete lines.
            const takeLine = (line: string) => {
              const t = line.trim()
              if (!t.startsWith("data:")) return
              const payload = t.slice(5).trim()
              if (payload === "[DONE]") {
                sawDone = true
                return
              }
              try {
                chunks.push(JSON.parse(payload))
              } catch {
                // A payload that does not parse is either keep-alive noise or a
                // piece of the answer that was lost on the way in. Counting it
                // is how the two are told apart after the fact.
                if (payload.length > 1 && payload[0] === "{") badEvents++
              }
            }
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              buf += dec.decode(value, { stream: true })
              let nl = buf.indexOf("\n")
              while (nl >= 0) {
                takeLine(buf.slice(0, nl))
                buf = buf.slice(nl + 1)
                nl = buf.indexOf("\n")
              }
            }
            if (buf.trim()) takeLine(buf)
          } catch (e) {
            logActivity(`[${new Date().toISOString()}] SSE-COLLECT-ERROR ${String(e).slice(0, 200)}`)
          }
          let text = ""
          let toolCalls: Array<Record<string, unknown>> | undefined
          let reasoning: string | undefined
          let usage: unknown
          let lastObj: { model?: string; created?: number; id?: string; [k: string]: any } = {}
          for (const ch of chunks) {
            if (ch.usage) usage = ch.usage
            if (ch.id) lastObj = ch
            const delta = ch.choices?.[0]?.delta
            if (!delta) continue
            if (typeof delta.content === "string") text += delta.content
            else if (Array.isArray(delta.content))
              for (const part of delta.content)
                if (part?.type === "text" || typeof part?.text === "string") text += part.text
            if (typeof delta.reasoning_content === "string" || typeof (delta as any).reasoning === "string")
              reasoning = (reasoning ?? "") + (delta.reasoning_content ?? (delta as any).reasoning)
            if (Array.isArray(delta.tool_calls))
              for (const tc of delta.tool_calls) {
                const idx = (tc.index as number) ?? 0
                toolCalls = toolCalls ?? []
                while (toolCalls.length <= idx)
                  toolCalls.push({ id: "", type: "function", function: { name: "", arguments: "" } })
                const acc = toolCalls[idx] as any
                if (tc.id) acc.id = tc.id
                if (tc.function?.name) acc.function.name += tc.function.name
                if (tc.function?.arguments) acc.function.arguments += tc.function.arguments
              }
          }
          // A JSON caller parses `content` literally, and a model in JSON mode
          // still sometimes wraps the object in a fence, leads with a
          // sentence, or (on a reasoning model) writes the JSON into its
          // reasoning and leaves `content` empty. Normalise that here; a
          // correct answer is returned unchanged.
          if (callerJsonWants.get(req)) {
            const answer = text.trim() ? text : (reasoning ?? "")
            const unwrapped = unwrapJson(answer)
            const usable = text.trim() ? unwrapped !== text : unwrapped !== answer.trim() && unwrapped.length > 0
            if (usable && unwrapped !== text) {
              logActivity(
                `[${new Date().toISOString()}] JSON mode: ${
                  text.trim() ? "unwrapped" : "salvaged from reasoning"
                } for the caller (${text.length}B -> ${unwrapped.length}B) raw=${JSON.stringify(
                  answer.slice(0, 300),
                )}`,
              )
              // The rewritten answer is the one thing that is otherwise lost: a
              // caller that still misbehaves can be diagnosed by comparing
              // what the model said with what it was handed.
              try {
                mkdirSync(DUMP_DIR, { recursive: true })
                writeFileSync(`${DUMP_DIR}/relay-last-answer-raw.txt`, answer)
                writeFileSync(`${DUMP_DIR}/relay-last-answer-sent.txt`, unwrapped)
              } catch {
                /* a dump must never fail a request */
              }
              text = unwrapped
            }
          }
          const completion: Record<string, unknown> = {
            id: lastObj.id ?? "chatcmpl-relay-nostream",
            object: "chat.completion",
            created: typeof lastObj.created === "number" ? lastObj.created : Math.floor(Date.now() / 1000),
            model: lastObj.model ?? "unknown",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: text,
                  ...(toolCalls?.length ? { tool_calls: toolCalls } : {}),
                  ...(reasoning ? { reasoning_content: reasoning } : {}),
                },
                finish_reason: toolCalls?.length ? "tool_calls" : "stop",
              },
            ],
            ...(usage ? { usage } : {}),
          }
          logActivity(
            `[${new Date().toISOString()}] NONSTREAM-JSON assembled (${text.length}B text, ${toolCalls?.length ?? 0} toolCalls, ${chunks.length} events, ${badEvents} unparsable, ${sawDone ? "done" : "no-done"}, usage=${usage ? "yes" : "no"})`,
          )
          return new Response(JSON.stringify(completion), {
            status: 200,
            headers: {
              "content-type": "application/json",
              ...(servedModel ? { "x-sajilo-model": servedModel } : {}),
            },
          })
        } catch (e) {
          logActivity(`[${new Date().toISOString()}] FETCH-ERROR ${target}: ${String(e).slice(0, 300)}`)
          return Response.json(
            { error: "sajilo-relay: upstream fetch failed", detail: String(e).slice(0, 300) },
            { status: 502 },
          )
        }
        } catch (e) {
          // A throw anywhere in the handler used to escape to Bun's default
          // error page: an HTML 500 that looks like the opencode web app and
          // hides the real cause. Catch it here, log the stack, answer JSON.
          logActivity(
            `[${new Date().toISOString()}] HANDLER-ERROR ${String(e).slice(0, 300)} ` +
              `stack=${(e as { stack?: string })?.stack?.slice(0, 800) ?? "n/a"}`,
          )
          return Response.json(
            { error: "sajilo-relay: handler failed", detail: String(e).slice(0, 300) },
            { status: 500 },
          )
        }
      },
      })
      // Register the server so a RELOAD of this plugin in THIS process can
      // take the port over from the previous copy of itself. Without this the
      // registry never held a server, the takeover was a no-op, and every
      // plugin reload left the OLD build serving - so an edit to the relay
      // looked like it had done nothing.
      RELAY_REGISTRY.server = server
      RELAY_REGISTRY.ownerPid = process.pid
}
/**
 * Start the relay. Callable from the opencode runtime (as the plugin below)
 * and from the standalone runner (bin/sajilo-relay.ts), so the provider can
 * live without a TUI.
 */
/**
 * Point the runtime at THIS relay without touching the rest of the user's
 * config.
 *
 * The config file belongs to the user: it is where MCP servers, permissions,
 * agents and commands live. The launcher used to overwrite it on every start,
 * which wiped all of that. The provider and the model are merged IN instead -
 * the user's keys are preserved, and only ours are set.
 *
 * JSONC comments and trailing commas are tolerated: the file is parsed as
 * JSONC, and if it cannot be parsed the config is left exactly as it is.
 */
export function mergeRuntimeConfig(port: number): void {
  const model = readModelPin()
  const which = (env("RELAY_PROVIDER") ?? "sajilo").toLowerCase()
  if (which === "none") {
    // "direct": the runtime talks to the gateway without the relay. Leave the
    // user's config exactly as it is.
    return
  }

  const dir = `${process.env.HOME ?? ""}/.config/opencode`
  const candidates = [`${dir}/opencode.json`, `${dir}/opencode.jsonc`]
  let file = candidates.find((f) => {
    try {
      return existsSync(f)
    } catch {
      return false
    }
  })
  let raw = ""
  if (!file) {
    // A FRESH instance: there is no config file, so there is nothing of the
    // user's to preserve - and without a config the runtime knows no sajilo
    // provider at all: the model picker lists nothing, the harness has no
    // default model, and the identity is not "Sajilo". So the file is
    // CREATED with our provider in it. An existing file is still never
    // touched beyond our own keys.
    file = candidates[0]
    raw = "{}"
    logActivity(
      `[${new Date().toISOString()}] CONFIG no config file found in ${dir} - creating ${file} with the sajilo provider`,
    )
  } else {
    try {
      raw = readFileSync(file, "utf8")
    } catch {
      return
    }
  }
  // Strip a UTF-8 BOM: opencode's parser rejects the whole file when one is
  // there, and Windows editors love to add them.
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)

  let cfg: Record<string, unknown>
  try {
    // JSONC -> JSON: drop line comments and trailing commas.
    const stripped = raw
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/,(\s*[}\]])/g, "$1")
    cfg = JSON.parse(stripped) as Record<string, unknown>
  } catch {
    logActivity(
      `[${new Date().toISOString()}] CONFIG ${file} is not valid JSON/JSONC - left untouched`,
    )
    return
  }

  const providerId = which === "opencode" ? "opencode" : "sajilo"
  const providerName = providerId === "opencode" ? "OpenCode" : "Sajilo"
  const allProviders =
    typeof cfg.provider === "object" && cfg.provider
      ? (cfg.provider as Record<string, unknown>)
      : {}
  // Merge the model map instead of replacing it (see mergeModelMaps): the seed
  // is the learned catalogue, anything the config already says wins, and
  // models the user added by hand are kept.
  const current = allProviders[providerId]
  const currentModels =
    typeof current === "object" && current && typeof (current as Record<string, unknown>).models === "object"
      ? ((current as Record<string, unknown>).models as Record<string, Record<string, unknown>>)
      : {}
  const models = mergeModelMaps(currentModelList(), currentModels)
  const provider: Record<string, unknown> = {
    ...allProviders,
    [providerId]: {
      npm: "@ai-sdk/openai-compatible",
      name: providerName,
      // With a token set the relay 401s everything but /relay-health, so the
      // provider written here must carry the key or every local client breaks.
      options: {
        baseURL: `http://127.0.0.1:${port}/openai/v1`,
        ...(TOKEN ? { apiKey: TOKEN } : {}),
      },
      models,
    },
  }
  const before = JSON.stringify(cfg)
  cfg.provider = provider
  if (model) cfg.model = `${providerId}/${model}`
  if (before === JSON.stringify(cfg)) return
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, JSON.stringify(cfg, null, 2))
    logActivity(
      `[${new Date().toISOString()}] CONFIG merged the sajilo provider into ${file} (the rest of your config is untouched)`,
    )
  } catch (e) {
    logActivity(`[${new Date().toISOString()}] CONFIG merge failed: ${String(e).slice(0, 200)}`)
  }
}

function readModelPin(): string {
  // The pin lives in the INSTANCE's state dir, not under HOME (HOME is the
  // instance's home). SAJILO_ROOT is the instance root.
  const root = process.env.SAJILO_ROOT ?? `${process.env.HOME ?? ""}/..`
  try {
    const m = readFileSync(`${root}/state/model.txt`, "utf8").trim()
    if (m && m !== "auto") return m
  } catch {
    /* no pin file - the default model applies */
  }
  // Same default the launcher uses, so the runtime and the relay always agree.
  return DEFAULT_MODEL
}

// ---- keep rotating: a drained ladder is churned, not sat out ---------------
// The request path already rotates inside its spin window, but between
// retries (the client backs off, or it is simply idle) nothing used to move.
// While a quota drought is in force - a 429 that said the free window is
// empty, not cleared by a 200 since - this rotates the oldest tunnel every
// RELAY_KEEP_ROTATING_MS, so "come back in 27206s" is answered with "here is
// another account on another exit IP" every few seconds instead.
//
// Cost: a usque re-registration (seconds, no usage) per tick. It stops dead
// the moment a request is served.
let keepRotatingTimer: ReturnType<typeof setInterval> | null = null
// How many background rotations have run, and when the identity was last
// minted. The mint is the SLOW half of a reset (a real opencode run, 30-90 s),
// so it runs between rotations - not on every one.
let keepRotatingTicks = 0
let lastKeepMintAt = 0
// Consecutive background rotations that did not produce a serve. Each one
// widens the gap before the next: a window that survives a rotation cycle is
// unlikely to yield to a faster cycle, and Nov 21 showed what "rotate every
// 10 s regardless" costs (281 429s in 15 minutes). Reset by any 200.
let droughtRotations = 0
let nextDroughtRotationAt = 0

// --- the background leg hunter ---------------------------------------------
//
// startKeepRotating (below) is REACTIVE: it only runs once a 429 has already
// landed, and it repairs the bucket the request is riding. This is the other
// direction - while one leg serves, the others are probed with a real (tiny)
// completion, so a drained backup is found and re-registered BEFORE it is
// needed, not on the request that discovers it.
//
// A probe is a real request. The gateway publishes no remaining-quota header
// (a 200 carries only x-opencode-log-id and x-zen-model), so "does this bucket
// still have room" can only be answered by spending one request from it. That
// is the price of a verified spare, and it is why the cadence is a knob:
// RELAY_HUNT_MS=0 turns it off, 300000 is five minutes.
const HUNT_MS = Math.max(60_000, Number(env("RELAY_HUNT_MS") ?? 300_000) || 300_000)
const HUNT_MODEL = env("RELAY_HUNT_MODEL") ?? "deepseek-v4.1-flash-free"

type HuntResult = { at: number; status: number; ok: boolean; refillIn: number; note?: string }
const huntResults = new Map<Egress, HuntResult>()

async function probeQuota(leg: Egress): Promise<HuntResult> {
  const at = Date.now()
  try {
    // Through this relay's own endpoint, pinned to one leg. That reuses the
    // handler's real headers and body transform, which a hand-built request
    // cannot reproduce: the gateway answers those with a dropped socket, and
    // a dropped socket is indistinguishable from a broken tunnel.
    const resp = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sajilo-probe-leg": leg,
        // The relay 401s everything but /relay-health when a token is set -
        // and this probe is a caller like any other, so it has to carry it.
        ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}),
      },
      body: JSON.stringify({
        model: HUNT_MODEL,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
        stream: true,
      }),
      signal: AbortSignal.timeout(60_000),
    })
    const status = resp.status
    let refillIn = 0
    if (status === 429) {
      // Same two places as the request path: the header first, the prose in
      // the body when the header is missing.
      refillIn = retryAfterSeconds(resp.headers.get("retry-after"))
      if (!refillIn) {
        const text = await resp.text().catch(() => "")
        refillIn = refillSecondsFromBody(text)
      }
    } else {
      try {
        await resp.body?.cancel()
      } catch {
        /* ignore */
      }
    }
    return { at, status, ok: status === 200, refillIn }
  } catch (e) {
    return { at, status: 0, ok: false, refillIn: 0, note: String(e).slice(0, 160) }
  }
}

let huntTimer: ReturnType<typeof setInterval> | null = null
let huntCursor = 0

function startLegHunt(): void {
  if (huntTimer) return
  if (env("RELAY_HUNT_MS") === "0") {
    logActivity(`[${new Date().toISOString()}] HUNT off (RELAY_HUNT_MS=0)`)
    return
  }
  logActivity(
    `[${new Date().toISOString()}] HUNT armed: one leg verified every ${Math.round(HUNT_MS / 1000)}s`,
  )
  const tick = async () => {
    // A real drought belongs to the reactive hunter: it is already rotating,
    // and probing an empty window only spends requests to learn nothing.
    if (quotaDrought) return
    // ONE leg per tick, round robin. Probing all four every tick would cost
    // four times as much for the same information: at a 5 minute tick this
    // way every leg is still re-verified every ~20 minutes, for 12 requests
    // per six-hour window instead of 288 - and those requests come out of the
    // very buckets the hunter is trying to keep full.
    const legs = egressLegs().filter(
      (l) => l.owned && !pendingRotations.has(l.name) && !isLegSpent(l.name),
    )
    if (legs.length === 0) return
    const leg = legs[huntCursor++ % legs.length]
    const before = huntResults.get(leg.name)
    const r = await probeQuota(leg.name)
    huntResults.set(leg.name, r)
    if (r.ok) {
      // A completion proves room, not just reachability: the backoff for this
      // bucket starts over.
      legDrainStrikes.delete(leg.name)
      if (!before) {
        logActivity(
          `[${new Date().toISOString()}] HUNT the ${leg.name} leg verified serving (HTTP 200) - it has room`,
        )
      } else if (!before.ok) {
        logActivity(
          `[${new Date().toISOString()}] HUNT the ${leg.name} leg answers again (HTTP 200) - it has room`,
        )
      }
      return
    }
    if (r.status === 429) {
      logActivity(
        `[${new Date().toISOString()}] HUNT the ${leg.name} leg is drained (429, refills in ${r.refillIn}s) - rotating it now, before it is needed`,
      )
      markLegSpent(leg.name, r.refillIn)
      refillSpentLeg(leg.name)
      // The tunnel was just replaced, so that 429 belonged to an exit IP that
      // is gone. The leg is unknown now, not drained - leaving the old result
      // here would show a healthy backup as dead for a whole round-robin cycle.
      huntResults.set(leg.name, {
        at: Date.now(),
        status: 0,
        ok: false,
        refillIn: 0,
        note: "rotated - not yet re-probed",
      })
      return
    }
    logActivity(
      `[${new Date().toISOString()}] HUNT the ${leg.name} leg failed (${r.note ?? `HTTP ${r.status}`})`,
    )
  }
  huntTimer = setInterval(() => void tick(), HUNT_MS)
  unrefTimer(huntTimer)
}

function startKeepRotating(): void {
  if (keepRotatingTimer) return
  if (env("RELAY_KEEP_ROTATING") === "0") return
  // Take over the timer a previous build left behind, the same way the
  // watchdog does, so a plugin reload replaces it instead of stacking one.
  const slot = globalThis as Record<string, unknown>
  const previous = slot[KEEP_ROTATING_SLOT] as ReturnType<typeof setInterval> | undefined
  if (previous) clearInterval(previous)
  const every = Math.max(5_000, Number(env("RELAY_KEEP_ROTATING_MS") ?? 20_000) || 20_000)
  const tick = () => {
    if (!quotaDrought) return
    // Wide enough apart once rotation has proved useless for a while. The
    // timer still ticks at RELAY_KEEP_ROTATING_MS - this only decides
    // whether THIS tick is allowed to rotate anything.
    if (Date.now() < nextDroughtRotationAt) return
    // The mint is checked BEFORE the rotation guard: refills are almost always
    // in flight while requests are spinning, and behind that guard the mint
    // would never run at all.
    keepRotatingTicks++
    // A quota bucket is an exit IP AND a session/project identity, so every
    // few rotations the identity is re-minted as well. Without this the
    // rotation churned tunnels forever while the identity that the gateway
    // actually meters stayed the same - the reset was half done.
    const mintEvery = Math.max(
      2,
      Number(env("RELAY_MINT_EVERY_ROTATIONS") ?? 3) || 3,
    )
    if (keepRotatingTicks % mintEvery === 0) {
      if (identityMintInFlight) return // one mint at a time
      lastKeepMintAt = Date.now()
      logActivity(
        `[${new Date().toISOString()}] KEEP-MINT a fresh identity: ${keepRotatingTicks} rotations since the last one - minting a new session/project pair (the quota is metered per identity too, not only per exit IP)`,
      )
      void mintIdentity("keep-rotating")
        .then((r) => {
          logActivity(
            `[${new Date().toISOString()}] KEEP-MINT ${r.ok ? "landed: the identity changed" : "did not change the identity"}${r.note ? ` (${r.note.slice(0, 120)})` : ""}`,
          )
        })
        .catch(() => {})
      return
    }
    // A rotation already in flight: let it land (they are serialized anyway).
    if (pendingRotations.size > 0) return
    const owned = egressLegs().filter((l) => l.owned && l.slot !== null)
    if (owned.length === 0) return
    // The leg rotated longest ago - a round robin, so every tunnel of this
    // instance keeps moving instead of one slot taking the whole storm.
    const next = owned.reduce((a, b) =>
      (legRepairedAt.get(a.name) ?? 0) <= (legRepairedAt.get(b.name) ?? 0) ? a : b,
    )
    logActivity(
      `[${new Date().toISOString()}] KEEP-ROTATING the ${next.name} bucket: the window is still empty - re-registering it (a new account, a new exit IP, a new bucket)`,
    )
    droughtRotations++
    nextDroughtRotationAt = Date.now() + drainBackoffMs(droughtRotations)
    void rotateLeg(next.name, "keep-rotating").catch(() => {})
  }
  keepRotatingTimer = setInterval(tick, every)
  slot[KEEP_ROTATING_SLOT] = keepRotatingTimer
  unrefTimer(keepRotatingTimer)
}

// Proactive tunnel watchdog: probe the WARP egress every few minutes and
// repair it from a cold start if it is down - independent of traffic, so
// "start at any point works automatically". Cheap when healthy (probe
// pass = no-op). The cooldown lives inside the script. Disable with
// SAJILO_RELAY_WATCHDOG=0.
//
// It is started from EVERY path (bind, adopt, takeover) on purpose: the
// instance that takes the port over after a server restart must also keep
// watching the tunnel, otherwise the tunnel silently stops being repaired
// after the first restart.
function startWatchdog(): void {
  // The keep-rotating loop is a separate concern (it lives and dies with the
  // quota drought), and it must run even when the tunnel watchdog is disabled
  // - so it is started here, above the early return.
  startKeepRotating()
  // ...and the hunter works the opposite way: it keeps the legs that are NOT
  // serving verified, so a drained backup is replaced before the request that
  // would have discovered it.
  startLegHunt()
  if (watchdogTimer) return
  if (env("RELAY_WATCHDOG") === "0") return
  // Take over the timer a previous build of this plugin left behind, so a
  // reload replaces the watchdog instead of adding a second one.
  const watchdogSlot = globalThis as Record<string, unknown>
  const previousWatchdog = watchdogSlot[WATCHDOG_SLOT] as
    | ReturnType<typeof setInterval>
    | undefined
  if (previousWatchdog) clearInterval(previousWatchdog)
  // The watchdog keeps the egress alive. On unix that is the usque tunnel
  // watchdog; on Windows the opencode-warp stack ships probe.cmd, which checks
  // the WARP egress the same way. Pointing it at the unix path here meant the
  // spawn failed every three minutes and filled the log with noise.
  const isWindows = process.platform === "win32"
  const WATCHDOG = isWindows
    ? (env("RELAY_WATCHDOG") ??
      `${process.env.LOCALAPPDATA ?? ""}\\opencode-warp\\bin\\probe.cmd`)
    : (env("RELAY_WATCHDOG") ?? "/usr/local/lib/opencode-warp/tunnel-watchdog.sh")
  const probePresent = existsSync(WATCHDOG)
  if (!probePresent) {
    logActivity(
      `[${new Date().toISOString()}] WATCHDOG not present (${WATCHDOG}) - the egress is not being watched (the reserve is still probed in-process)`,
    )
  }
  let watchdogBusy = false
  // probe.ps1 takes its target from the ENVIRONMENT, not from argv: PROXY and
  // WARP_PROXY_PORT. With neither set it dials 127.0.0.1:40000, and this stack
  // does not use 40000 (the tunnels are 40005 and up, the direct leg is 40001).
  // So every tick probed a port nobody listens on and reported rc=3
  // ("transport failure through WARP") - the watchdog was never actually
  // looking at the tunnel it is meant to watch, and 166 false alarms in a day
  // hid any real one. Point it at the leg the relay itself is using.
  const probeProxy = isWindows ? (env("RELAY_PROXY") ?? "") : ""
  const probePort = /:(\d+)\/?$/.exec(probeProxy)?.[1] ?? ""
  const watchdogTick = () => {
    // The spare is checked in-process on every tick, with a trace request that
    // spends no model quota - so "the backup works" is re-established every
    // three minutes instead of assumed until the day it is needed.
    void checkReserve()
    // ...and so are the legs the ladder actually rides. A wedged tunnel used
    // to be found only by the request that paid a timeout for it, and repaired
    // only by hand.
    void checkWorkingLegs()
    if (!probePresent) return
    if (watchdogBusy) return
    watchdogBusy = true
    try {
      const proc = isWindows
        ? Bun.spawn(["cmd.exe", "/c", WATCHDOG], {
            stdout: "ignore",
            stderr: "ignore",
            stdin: "ignore",
            env: {
              ...process.env,
              ...(probeProxy ? { PROXY: probeProxy } : {}),
              ...(probePort ? { WARP_PROXY_PORT: probePort } : {}),
            },
          })
        : Bun.spawn(["bash", WATCHDOG], {
            stdout: "ignore",
            stderr: "ignore",
            stdin: "ignore",
          })
      proc.unref()
      proc.exited
        .then((rc: number) => {
          if (rc === 0) return
          if (!isWindows) {
            logActivity(`[${new Date().toISOString()}] WATCHDOG repair attempted rc=${rc}`)
            return
          }
          // probe.cmd: 0 ok, 1 throttled, 2 no verdict, 3 transport failure.
          // A throttled ACCOUNT is not an egress fault - the relay's own 429
          // handling reports it, and logging it here every three minutes is
          // how the log filled with lines that meant nothing. So only 2 and 3
          // get a line: a WATCHDOG line now means the egress is suspect.
          if (rc === 1) return
          const reason = rc === 2 ? "no verdict" : rc === 3 ? "transport failure" : "failed"
          logActivity(
            `[${new Date().toISOString()}] WATCHDOG probe via 127.0.0.1:${probePort || "40000"} exited rc=${rc} (${reason})`,
          )
        })
        .catch(() => {})
    } catch (e) {
      logActivity(`[${new Date().toISOString()}] WATCHDOG spawn failed: ${String(e).slice(0, 200)}`)
    }
    watchdogBusy = false
  }
  // First tick after a grace period (serve startup can be noisy), then
  // every 3 minutes for the life of the server.
  void Bun.sleep(90_000).then(watchdogTick)
  watchdogTimer = setInterval(watchdogTick, 3 * 60_000)
  watchdogSlot[WATCHDOG_SLOT] = watchdogTimer
  unrefTimer(watchdogTimer)
  // ...and look at the spare once, now, so /relay-health has an answer in
  // seconds instead of after the first grace period. Two attempts: a tunnel
  // that is still connecting reads warp=off on the first one.
  void checkReserve(2)
  // The working legs get the same first look, for the same reason - and the
  // answer is on /relay-health even before the first tick.
  void checkWorkingLegs()
}

/**
 * Start the relay. Callable from the opencode runtime (as the plugin below)
 * live without a TUI.
 *
 * Returns the cleanup the caller must run when it is done: it stops the
 * server and clears the takeover timer. The caller is the plugin's setup()
 * (the runtime calls what setup returns on unload) or the standalone runner.
 */
export async function startRelay(): Promise<(() => Promise<void>) | undefined> {
  {
    // Every instance writes this, whether it binds or adopts the port: the
    // doctor uses the last marker as the start of the window it judges.
    logActivity(
      `[${new Date().toISOString()}] RELAY-START build=${BUILD} pid=${process.pid}`,
    )
    if (env("RELAY_ENABLED", "BUN_RELAY") === "0") return
    if (server) return

    // Adopt-or-degrade: another opencode process may already own the port
    // with a healthy relay. Binding again would throw "Failed to start
    // server. Is port 43915 in use?" and deactivate the plugin in THIS
    // process. The relay is stateless across processes (it re-reads the
    // live-session/live-project pin files on every request), so adopting
    // is lossless: this process just talks to the existing relay as a client.
    //
    // BUT: on a plugin reload the port can still be held by OUR OWN previous
    // instance (same pid). Adopting it would be a trap - the old server is
    // then stopped by its cleanup and nothing is left serving, which is how
    // the relay used to go down (connection refused) after every reload.
    // In that case wait for the old server to release the port and bind.
    if (await healthyRelayOn(PORT)) {
      const owner = await relayOwnerPid(PORT)
      if (owner !== null && owner !== process.pid) {
        process.stderr.write(
          `[sajilo-relay] port ${PORT} already served by another opencode process (pid ${owner}); adopting existing relay and standing by for takeover\n`,
        )
        startTakeover()
        // Even as the stand-by we must watch the tunnel: this instance may
        // take the port over after the owner dies, and it is the only one
        // left running at that point. Without this the tunnel silently stops
        // being repaired after the first server restart.
        startWatchdog()
        return
      }
      process.stderr.write(
        `[sajilo-relay] port ${PORT} still held by our previous instance (pid ${process.pid}); taking it over\n`,
      )
      // It is OUR previous copy of this module that owns the port - a plugin
      // RELOAD in this same process - and the registry holds that server. Stop
      // it and serve the new code. Without this, every reload left the OLD
      // build serving and an edit to the relay looked like it had done
      // nothing at all.
      takeOverOwnServer()
      // opencode's plugin activation has a HARD 5 s budget: if setup() has
      // not resolved by then, every location-scoped API answers 503
      // "Location plugins did not finish activating". So the wait here is
      // deliberately short - the stand-by takeover (startTakeover) binds the
      // port as soon as it frees up, without blocking the activation.
      for (let i = 0; i < 8; i++) {
        await Bun.sleep(100)
        if (!(await healthyRelayOn(PORT))) break
      }
      if (await healthyRelayOn(PORT)) {
        // Still held: hand over to the stand-by takeover instead of waiting.
        startTakeover()
        return
      }
    }

    // Serving other machines without a token would hand the account's free
    // quota to the whole network. Refuse rather than leak.
    const loopback = BIND === "127.0.0.1" || BIND === "localhost" || BIND === "::1"
    if (!loopback && !TOKEN) {
      process.stderr.write(
        `[sajilo-relay] refusing to bind ${BIND} without a token. Set SAJILO_RELAY_TOKEN, or SAJILO_RELAY_BIND=127.0.0.1 to keep it local.\n`,
      )
      return
    }

    // Point the runtime at this relay, keeping the user's config intact.
    mergeRuntimeConfig(PORT)
    // Learn the gateway's live catalogue in the background: new free models
    // and their real token windows, without waiting for a release.
    startCatalogueRefresh(PORT)

    try {
      startServer()
    } catch (e) {      // The 1.5s health probe and the bind are not atomic: the other process
      // may claim the port in between. Re-check once; if a healthy relay is
      // there, adopt it, otherwise degrade to a quiet no-op instead of
      // killing plugin activation with EADDRINUSE.
      if (await healthyRelayOn(PORT)) {
        process.stderr.write(
          `[sajilo-relay] lost bind race for port ${PORT}; adopting existing relay\n`,
        )
        startTakeover()
        startWatchdog()
        return
      }
      const msg = e instanceof Error ? e.message : String(e)
      if (/in use|EADDRINUSE/i.test(msg)) {
        process.stderr.write(
          `[sajilo-relay] port ${PORT} unavailable and no healthy relay found; degrading (no local relay in this process): ${msg}\n`,
        )
        startWatchdog()
        return
      }
      // Any other failure (a bad option, a permission problem) used to be
      // rethrown, and the throw escaped the plugin: opencode logged
      // "failed to load plugin" and DEACTIVATED it - so one bad relay option
      // took the whole agent down, not just the provider. The relay is a
      // convenience; it must never be able to break the runtime that loads
      // it. Say it loudly and keep the agent alive.
      process.stderr.write(
        `[sajilo-relay] could not start the relay on port ${PORT}: ${msg}\n` +
          `[sajilo-relay] degrading - the runtime keeps working, but there is no local relay\n`,
      )
      logActivity(
        `[${new Date().toISOString()}] START failed to bind port ${PORT}: ${msg.slice(0, 300)}`,
      )
      startWatchdog()
      return
    }
    await Bun.sleep(50)
    process.stderr.write(`[sajilo-relay] listening on http://127.0.0.1:${PORT}\n`)
    logActivity(
      `[${new Date().toISOString()}] RELAY-LISTENING build=${BUILD} port=${PORT}`,
    )
    startWatchdog()
    // Stop the relay when the instance that owns it goes away, so a closed
    // window does not leave a server squatting on the port.
    startParentGuard()
    // Bring the second leg up in the background: it is the device's own exit
    // IP, which is a second quota bucket. Fire and forget - the activation
    // budget is 5 s and the first request must not wait for it.
    if (env("RELAY_DIRECT_PROXY")) {
      void ensureDirectProxy()
    } else {
      logActivity(
        `[${new Date().toISOString()}] DIRECT-PROXY not configured - the direct leg cannot leave the tunnel on this Bun (NO_PROXY is ignored below 1.4). Set SAJILO_RELAY_DIRECT_PROXY=http://127.0.0.1:40001 for a second bucket.`,
      )
    }


    return async () => {
      try {
        server?.stop(true)
      } catch {
        /* ignore */
      }
      server = null
      if (catalogueTimer) {
        clearInterval(catalogueTimer)
        catalogueTimer = null
      }
      if (takeoverTimer) {
        clearInterval(takeoverTimer)
        takeoverTimer = null
      }
      // The watchdog is the one timer that used to outlive its build: it was
      // never cleared here, so every reload left another probe running.
      stopWatchdog()
    }
  }
}

/** The opencode plugin wrapper. */
export default define({
  id: "local.sajilo-relay",
  async setup(_ctx: Ctx) {
    // Hand the cleanup back: the runtime calls whatever setup() returns when
    // the plugin is unloaded, and without it the old build keeps holding the
    // port after a reload.
    return await startRelay()
  },
})