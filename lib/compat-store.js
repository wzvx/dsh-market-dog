/**
 * Bounded, on-demand lookup of plugin package manifests for the
 * compatibility badge.
 *
 * The public catalog is a list of names, links and download counts; it does
 * not carry package manifests. Fetching every manifest when a search opens
 * would turn one catalog request into dozens of registry round-trips, and the
 * search must not wait for them. So this index is deliberately small and
 * deliberately slow to fail:
 *
 * - one batch is capped at COMPAT_BATCH_LIMIT packages (the route rejects
 *   anything bigger, so a bug cannot turn into a registry denial-of-service);
 * - a process-wide semaphore caps concurrent fetches;
 * - only the manifest FACTS are cached on disk. A verdict depends on the DSH
 *   version of the process serving the page, so caching conclusions would
 *   hand the next host build someone else's answer;
 * - failures live in memory only, with a short per-key cooldown, and a
 *   mirror outage trips a global window instead of leaving a thousand
 *   individual bans behind. A day-long false "unknown" after a five-second
 *   network hiccup is worse than re-probing.
 *
 * @module
 */

import { dirname } from 'node:path'

/** Hard cap on one lookup batch; the route maps a breach to a 400. */
export const COMPAT_BATCH_LIMIT = 64

const CACHE_FORMAT = 1
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_CONCURRENCY = 8
const DEFAULT_TIMEOUT_MS = 8_000
const DEFAULT_MAX_ENTRIES = 20_000
const FAILURE_COOLDOWN_MS = 5 * 60 * 1000
const OUTAGE_COOLDOWN_MS = 30 * 1000
const WRITE_DEBOUNCE_MS = 1000

const FULL_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u

/** Cache key: registry, package and requested release identify one manifest. */
export function compatKey(registry, name, version) {
  return String(registry) + '\u0000' + String(name) + '\u0000' + String(version)
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function rangeUsable(value) {
  if (typeof value !== 'string') return false
  const text = value.trim()
  return text !== '' && text.length <= 256
}

function validFacts(value) {
  const facts = record(value)
  if (facts === null) return false
  if (facts.version !== null && typeof facts.version !== 'string') return false
  if (facts.enginesDsh !== null && typeof facts.enginesDsh !== 'string') return false
  const peers = record(facts.peerDependencies)
  const deps = record(facts.dependencies)
  if (peers === null || deps === null) return false
  const ok = (table) => Object.entries(table).every(([name, range]) => name.startsWith('@deepseek-ai/') && typeof range === 'string')
  return ok(peers) && ok(deps)
}

function decodeEntry(value) {
  const entry = record(value)
  if (entry === null || typeof entry.checkedAt !== 'number' || !Number.isFinite(entry.checkedAt)) return null
  if (!validFacts(entry.facts)) return null
  return { checkedAt: entry.checkedAt, facts: entry.facts }
}

export class ManifestIndex {
  #cacheFile;
  #fetcher;
  #readFile;
  #writeFile;
  #now;
  #ttlMs;
  #concurrency;
  #timeoutMs;
  #maxEntries;
  #timer;
  #entries = new Map();
  #failures = new Map();
  #inflight = new Map();
  #loaded = null;
  #dirty = false;
  #writeTimer = 0;
  #activeFetches = 0;
  #waiters = [];
  #consecutiveFailures = 0;
  #unavailableUntil = 0;
  #disposed = false;

  constructor(options = {}) {
    this.#cacheFile = typeof options.cacheFile === 'string' ? options.cacheFile : ''
    this.#fetcher = typeof options.fetcher === 'function' ? options.fetcher : globalThis.fetch
    this.#readFile = typeof options.readFile === 'function'
      ? options.readFile
      : async (path) => {
        try {
          const fs = await import('node:fs/promises')
          return await fs.readFile(path, 'utf8')
        } catch {
          return null
        }
      }
    this.#writeFile = typeof options.writeFile === 'function'
      ? options.writeFile
      : async (path, text) => {
        const fs = await import('node:fs/promises')
        const temp = path + '.tmp-' + String(process.pid)
        await fs.mkdir(dirname(path), { recursive: true })
        await fs.writeFile(temp, text, 'utf8')
        await fs.rename(temp, path)
      }
    this.#now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.#ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : DEFAULT_TTL_MS
    this.#concurrency = Math.max(1, Math.floor(Number.isFinite(options.concurrency) ? options.concurrency : DEFAULT_CONCURRENCY))
    this.#timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS
    this.#maxEntries = Math.max(1, Math.floor(Number.isFinite(options.maxEntries) ? options.maxEntries : DEFAULT_MAX_ENTRIES))
    this.#timer = typeof options.timer === 'function' ? options.timer : null
  }

  /** Read the disk cache once per process lifetime (failures are not fatal). */
  #load() {
    if (this.#loaded !== null) return this.#loaded
    this.#loaded = (async () => {
      if (this.#cacheFile === '') return
      let text = null
      try {
        text = await this.#readFile(this.#cacheFile)
      } catch {
        return
      }
      if (typeof text !== 'string' || text === '') return
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        return
      }
      if (record(parsed) === null || parsed.format !== CACHE_FORMAT || record(parsed.entries) === null) return
      for (const [key, raw] of Object.entries(parsed.entries)) {
        const entry = decodeEntry(raw)
        if (entry !== null) this.#entries.set(key, entry)
      }
    })()
    return this.#loaded
  }

  /** Serialize the current table, trimmed to the newest #maxEntries rows. */
  cachedText() {
    const kept = [...this.#entries.entries()].sort((a, b) => b[1].checkedAt - a[1].checkedAt).slice(0, this.#maxEntries)
    return JSON.stringify({ format: CACHE_FORMAT, entries: Object.fromEntries(kept) })
  }

  #trim() {
    if (this.#entries.size <= this.#maxEntries) return
    const oldest = [...this.#entries.entries()].sort((a, b) => a[1].checkedAt - b[1].checkedAt)
    while (this.#entries.size > this.#maxEntries && oldest.length > 0) {
      const [key] = oldest.shift()
      this.#entries.delete(key)
    }
  }

  #scheduleWrite() {
    this.#dirty = true
    if (this.#disposed) return
    if (this.#timer !== null) { this.#timer(() => { void this.flush() }); return }
    if (this.#writeTimer !== 0) return
    this.#writeTimer = setTimeout(() => {
      this.#writeTimer = 0
      void this.flush()
    }, WRITE_DEBOUNCE_MS)
    if (typeof this.#writeTimer === 'object' && this.#writeTimer !== null && typeof this.#writeTimer.unref === 'function') {
      this.#writeTimer.unref()
    }
  }

  /** Write pending cache rows now (also called by dispose). */
  async flush() {
    if (!this.#dirty || this.#cacheFile === '') return
    this.#dirty = false
    try {
      await this.#writeFile(this.#cacheFile, this.cachedText())
    } catch {
      /* a cache that cannot be written only costs a refetch later */
    }
  }

  /** How long this key must not be retried, in ms (0 = now). */
  retryAfterMs(registry, name, version) {
    const now = this.#now()
    const perKey = this.#failures.get(compatKey(registry, name, version)) ?? 0
    return Math.max(0, Math.max(perKey, this.#unavailableUntil) - now)
  }

  stats() {
    return {
      cached: this.#entries.size,
      inflight: this.#activeFetches,
      failed: this.#failures.size,
      trippedUntil: this.#unavailableUntil,
    }
  }

  async dispose() {
    if (this.#disposed) return
    this.#disposed = true
    if (this.#writeTimer !== 0 && typeof clearTimeout === 'function') clearTimeout(this.#writeTimer)
    this.#writeTimer = 0
    await this.flush()
  }

  /** One semaphore for the whole index, including overlapping batches. */
  async #permit(operation) {
    if (this.#activeFetches >= this.#concurrency) {
      await new Promise((resolve) => { this.#waiters.push(resolve) })
    }
    this.#activeFetches += 1
    try {
      return await operation()
    } finally {
      this.#activeFetches -= 1
      const next = this.#waiters.shift()
      if (next !== undefined) next()
    }
  }

  async #readManifest(registry, name, version) {
    const url = join0(registry, encodeURIComponent(name), encodeURIComponent(version))
    const response = await this.#fetcher(url, {
      headers: { accept: 'application/json', 'user-agent': 'dsh-market-dog' },
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(this.#timeoutMs)
        : undefined,
    })
    if (response === null || response.ok !== true) throw new Error('HTTP ' + String(response?.status))
    const manifest = await response.json()
    return manifestFactsOf(manifest)
  }

  /**
   * Look up a batch of catalog entries.
   *
   * @param {Array<{name: string, package: string, version?: string}>} items
   * @param {{registry: string, record?: boolean}} [options]
   * @returns {Promise<Map<string, {facts: object | null, retryAfterMs: number}>>}
   *   keyed by the CATALOG name (what the panel rows already have)
   */
  async lookup(items, options = {}) {
    const list = Array.isArray(items) ? items : []
    if (list.length > COMPAT_BATCH_LIMIT) {
      throw new Error('compat lookup accepts at most ' + String(COMPAT_BATCH_LIMIT) + ' packages')
    }
    const registry = typeof options.registry === 'string' ? options.registry.replace(/\/+$/u, '') : ''
    const shouldRecord = options.record !== false
    await this.#load()
    const result = new Map()
    const now = this.#now()
    const queue = []
    for (const raw of list) {
      const entry = record(raw)
      const name = typeof entry?.name === 'string' ? entry.name : ''
      if (name === '') continue
      const pkg = typeof entry.package === 'string' && entry.package !== '' ? entry.package : name
      const declared = typeof entry.version === 'string' ? entry.version.trim() : ''
      const exact = FULL_VERSION_RE.test(declared)
      const requested = exact ? declared : 'latest'
      const key = compatKey(registry, pkg, requested)
      const cached = this.#entries.get(key)
      if (cached !== undefined && now - cached.checkedAt < this.#ttlMs) {
        result.set(name, { facts: cached.facts, retryAfterMs: 0 })
        continue
      }
      const blocked = Math.max(this.#failures.get(key) ?? 0, shouldRecord ? this.#unavailableUntil : 0)
      if (shouldRecord && blocked > now) {
        result.set(name, { facts: null, retryAfterMs: blocked - now })
        continue
      }
      if (!shouldRecord && this.#unavailableUntil > now) {
        result.set(name, { facts: null, retryAfterMs: 0 })
        continue
      }
      queue.push({ name, pkg, requested, key })
    }
    let index = 0
    const worker = async () => {
      while (index < queue.length) {
        const job = queue[index++]
        const pending = this.#inflight.get(job.key)
        let facts = null
        let failed = false
        if (pending !== undefined) {
          const shared = await pending
          facts = shared.facts
          failed = shared.failed
        } else {
          const request = (async () => {
            try {
              const value = await this.#permit(() => this.#readManifest(registry, job.pkg, job.requested))
              if (shouldRecord) {
                this.#entries.set(job.key, { checkedAt: this.#now(), facts: value })
                this.#trim()
                this.#failures.delete(job.key)
                this.#consecutiveFailures = 0
                this.#scheduleWrite()
              }
              return { facts: value, failed: false }
            } catch {
              if (shouldRecord) {
                const at = this.#now()
                this.#failures.set(job.key, at + FAILURE_COOLDOWN_MS)
                this.#consecutiveFailures += 1
                if (this.#consecutiveFailures >= this.#concurrency) {
                  // A whole window of failures is an outage, not a thousand
                  // individual bans: trip one short window and forget the keys.
                  this.#unavailableUntil = at + OUTAGE_COOLDOWN_MS
                  this.#failures.clear()
                  this.#consecutiveFailures = 0
                }
              }
              return { facts: null, failed: true }
            } finally {
              this.#inflight.delete(job.key)
            }
          })()
          this.#inflight.set(job.key, request)
          const shared = await request
          facts = shared.facts
          failed = shared.failed
        }
        const blocked = Math.max(this.#failures.get(job.key) ?? 0, this.#unavailableUntil)
        result.set(job.name, { facts, retryAfterMs: failed && shouldRecord ? Math.max(0, blocked - this.#now()) : 0 })
      }
    }
    await Promise.all(Array.from({ length: Math.min(this.#concurrency, queue.length) }, worker))
    return result
  }
}

function join0(registry, name, version) {
  return registry + '/' + name + '/' + version
}

/** Same projection lib/compat.js expects, without importing it (no cycle). */
function manifestFactsOf(manifest) {
  const source = record(manifest) ?? {}
  const engines = record(source.engines) ?? {}
  const nested = record(record(source.dsh)?.engines) ?? {}
  const keep = (table) => {
    const out = {}
    for (const [name, raw] of Object.entries(record(table) ?? {})) {
      if (typeof raw !== 'string' || !name.startsWith('@deepseek-ai/')) continue
      const text = raw.trim()
      if (text === '' || text.length > 256) continue
      out[name] = text
    }
    return out
  }
  const version = typeof source.version === 'string' && source.version.trim() !== '' ? source.version.trim() : null
  const enginesDsh = [engines.dsh, nested.dsh]
    .map((value) => (typeof value === 'string' && value.trim() !== '' && value.trim().length <= 256 ? value.trim() : null))
    .find((value) => value !== null) ?? null
  return { version, enginesDsh, peerDependencies: keep(source.peerDependencies), dependencies: keep(source.dependencies) }
}
