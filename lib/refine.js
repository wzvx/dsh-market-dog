/**
 * Optional AI refine layer for Market Dog.
 *
 * The local dictionary search stays the recall engine. This module only ever
 * looks at the already-ranked hit list and asks the DSH default model to
 * highlight up to REFINE_MAX_PICKS candidates with one short reason each.
 * Everything here is pure except the streamed model call, and every failure
 * mode throws an Error carrying a `code` the route maps to a status:
 * ai-unavailable (nothing configured to call) or ai-failed (the reply was
 * unusable). The caller degrades to the untouched local order — the search
 * must never break because a model hiccuped.
 */

import { randomUUID } from 'node:crypto'

/** How many local hits the model is allowed to look at. */
export const REFINE_CANDIDATES = 20
/** Hard cap on the number of highlighted picks. */
export const REFINE_MAX_PICKS = 5
/** The reply is a tiny JSON object; keep the token budget small on purpose. */
export const REFINE_MAX_TOKENS = 4096

/** Server-side refine cache: TTL and capacity for memoizeRefine. */
export const REFINE_CACHE_TTL_MS = 600000
export const REFINE_CACHE_MAX = 50

const DESC_LIMIT = 140
const WHY_LIMIT = 200
const INTRO_LIMIT = 200
const JSON_SHAPE = '{"intro": string, "picks": [{"id": "pN", "why": string}]}'
const NO_MODEL_CODES = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL'])

function refineError(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * Render the local hit list into the compact candidate sheet the model reads.
 * Candidates are numbered p1..pN: the model answers with ids only, never with
 * plugin names, so a hallucinated or renamed entry cannot inject itself.
 */
export function formatCandidates(entries) {
  return entries.map((entry, index) => {
    const bits = [`p${index + 1} | ${entry.name}`]
    if (entry.owner) bits.push(`owner=${entry.owner}`)
    if (entry.npm) bits.push(`npm=${entry.npm}`)
    if (Array.isArray(entry.categories) && entry.categories.length > 0) bits.push(`cats=${entry.categories.join(',')}`)
    bits.push(`downloads=${entry.downloads ?? 'n/a'} stars=${entry.stars ?? 'n/a'}`)
    if (entry.deprecated === true) bits.push('DEPRECATED')
    const labels = (Array.isArray(entry.matched) ? entry.matched : [])
      .map((hit) => hit?.label).filter(Boolean)
    if (labels.length > 0) bits.push(`matched=${labels.join(',')}`)
    const desc = ((entry.description?.zh || entry.description?.en || '')).replace(/\s+/gu, ' ').slice(0, DESC_LIMIT)
    return `${bits.join(' | ')}\n  desc: ${desc}`
  }).join('\n')
}

/**
 * Build the (system, user) pair. The JSON contract lives in BOTH messages:
 * some models treat the system prompt as flavor and only obey the last user
 * turn, so repeating the shape there is what actually stops prose replies.
 */
export function buildRefinePrompt({ query, lang, entries }) {
  const json = [
    `Reply with ONLY one JSON object, no prose, no markdown fences. Shape: ${JSON_SHAPE}.`,
    `"picks" holds at most ${REFINE_MAX_PICKS} candidate ids, best fit first.`,
    'Only ids that appear in the candidate list; when nothing fits, return fewer picks, never pad.',
    `Each "why" is one short sentence (max ${WHY_LIMIT} chars) saying why that plugin fits the request.`,
  ]
  if (lang === 'zh') {
    const system = [
      '你是 DSH 插件市场里的复核助手。用户给出一句需求和一份本地检索已排好序的候选插件清单；你的任务是复核并高亮最合适的几个，而不是重新发明结果。',
      ...json,
      'intro 用一句话说明这组推荐的共同点；intro、picks 的 why 都用中文。',
    ].join('\n')
    const userText = `需求：${query}\n\n候选插件：\n${formatCandidates(entries)}\n\n记住：只回复一个 JSON 对象 ${JSON_SHAPE}，不要其他文字。`
    return { system, userText }
  }
  const system = [
    'You are the review assistant of the DSH plugin market. The user gives one requirement and a candidate list that local search already ranked; review it and highlight the best fits — do not reinvent the result set.',
    ...json,
    'Write intro and every why in English.',
  ].join('\n')
  const userText = `Requirement: ${query}\n\nCandidate plugins:\n${formatCandidates(entries)}\n\nRemember: reply with ONLY the JSON object ${JSON_SHAPE}, nothing else.`
  return { system, userText }
}

function cleanIds(raw, candidateCount, maxPicks) {
  const picks = []
  for (const pick of Array.isArray(raw) ? raw : []) {
    const id = typeof pick?.id === 'string' ? pick.id.trim().toLowerCase() : ''
    const match = /^p(\d+)$/u.exec(id)
    if (match === null) continue
    const index = Number(match[1])
    if (!Number.isInteger(index) || index < 1 || index > candidateCount) continue
    if (picks.some((done) => done.index === index)) continue
    const why = typeof pick.why === 'string' ? pick.why.trim().slice(0, WHY_LIMIT) : ''
    picks.push({ index, why })
    if (picks.length >= maxPicks) break
  }
  return picks
}

/**
 * Parse the model reply with a forgiving chain: strip code fences, parse the
 * outermost JSON object, and when that fails (truncated streams do) rescue the
 * id/why pairs with a regex scan. Returns { intro, picks } or null — null is
 * what triggers the single retry, never a crash.
 */
export function parseRefineReply(text, candidateCount, maxPicks = REFINE_MAX_PICKS) {
  if (typeof text !== 'string' || text.trim() === '') return null
  const stripped = text.replace(/```(?:json)?/giu, '').trim()
  let intro = ''
  let picks = []
  const brace = /\{[\s\S]*\}/u.exec(stripped)
  if (brace !== null) {
    try {
      const parsed = JSON.parse(brace[0])
      if (typeof parsed?.intro === 'string') intro = parsed.intro.trim().slice(0, INTRO_LIMIT)
      picks = cleanIds(parsed?.picks, candidateCount, maxPicks)
    } catch {
      picks = []
    }
  }
  if (picks.length === 0) {
    const pattern = /"id"\s*:\s*"(p\d+)"(?:\s*,\s*"why"\s*:\s*"([^"]*)")?/giu
    for (const match of stripped.matchAll(pattern)) {
      const index = Number(/^p(\d+)$/u.exec(match[1].toLowerCase())?.[1] ?? 0)
      if (!Number.isInteger(index) || index < 1 || index > candidateCount) continue
      if (picks.some((done) => done.index === index)) continue
      picks.push({ index, why: (match[2] ?? '').trim().slice(0, WHY_LIMIT) })
      if (picks.length >= maxPicks) break
    }
  }
  if (picks.length === 0) return null
  return { intro, picks }
}

/** Stream one refine call from the host LLM service (find-plugin shaped). */
async function collectStream(llm, selection, system, userText, signal) {
  const messages = [{
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: userText }],
    source: { kind: 'plugin:dsh-market-dog' },
  }]
  const params = {
    provider: selection.provider,
    model: selection.model,
    system,
    messages,
    maxTokens: REFINE_MAX_TOKENS,
  }
  if (signal !== undefined) params.signal = signal
  let text = ''
  let reasoning = ''
  for await (const chunk of llm.stream(params)) {
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') reasoning += chunk.text
    else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
      const failure = chunk.failure ?? {}
      throw refineError(String(failure.message ?? 'model stream failed'), String(failure.code ?? 'ai-failed'))
    } else if (chunk.type === 'error') {
      throw refineError(String(chunk.message ?? 'model stream failed'), String(chunk.code ?? 'ai-failed'))
    }
  }
  return { text, reasoning }
}

/**
 * Ask the model to highlight candidates. `entries` is the local hit list
 * (projected search entries; popularFallback rows are filtered out upstream).
 * Throws ai-unavailable / ai-failed; on success returns
 * { intro, picks: [{ name, why }], model }.
 */
export async function refineSearch({ llm, selection, query, lang, entries, signal }) {
  if (llm === undefined || selection === null || selection === undefined
    || !selection.provider || !selection.model || typeof llm.stream !== 'function') {
    throw refineError('no default model configured', 'ai-unavailable')
  }
  const { system, userText } = buildRefinePrompt({ query, lang, entries })
  let first
  try {
    first = await collectStream(llm, selection, system, userText, signal)
  } catch (err) {
    if (NO_MODEL_CODES.has(err?.code)) throw refineError(String(err.message), 'ai-unavailable')
    // Everything else is a transient model hiccup: one honest ai-failed code,
    // localized by the route, the client keeps the local order silently.
    throw refineError(String(err?.message ?? 'model call failed'), 'ai-failed')
  }
  // Reasoning-only replies happen with thinking models that never emit a final
  // text chunk; the reasoning block usually still holds the JSON.
  let parsed = parseRefineReply(first.text !== '' ? first.text : first.reasoning, entries.length)
  if (parsed === null) {
    // One retry, louder about the contract, before giving up on the model.
    const reminder = `${userText}\n\nReply again with ONLY this JSON object: ${JSON_SHAPE}. No prose, no fences.`
    try {
      const second = await collectStream(llm, selection, system, reminder, signal)
      parsed = parseRefineReply(second.text !== '' ? second.text : second.reasoning, entries.length)
    } catch (err) {
      if (NO_MODEL_CODES.has(err?.code)) throw refineError(String(err.message), 'ai-unavailable')
    }
  }
  if (parsed === null) throw refineError('model reply was not usable JSON', 'ai-failed')
  const picks = []
  for (const pick of parsed.picks) {
    const entry = entries[pick.index - 1]
    if (entry === undefined || entry.name === '') continue
    picks.push({ name: entry.name, why: pick.why })
  }
  if (picks.length === 0) throw refineError('model picked no valid candidate', 'ai-failed')
  return { intro: parsed.intro, picks, model: selection.model }
}

function raceWithAbort(promise, signal) {
  if (signal === undefined || signal === null) return promise
  let onAbort = null
  const abortPromise = new Promise((resolve, reject) => {
    if (signal.aborted === true) {
      reject(signal.reason ?? new Error('The operation was aborted'))
      return
    }
    onAbort = () => reject(signal.reason ?? new Error('The operation was aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  return Promise.race([promise, abortPromise]).finally(() => {
    if (onAbort !== null) signal.removeEventListener('abort', onAbort)
  })
}

function isAbortFailure(err, signal) {
  return signal?.aborted === true || err?.name === 'AbortError'
    || err?.code === 'ABORTED' || err?.code === 'CANCELED' || err?.code === 'CANCELLED'
}

/**
 * Wrap a refineSearch-shaped call ({ query, lang, entries, selection, ... })
 * with a small TTL cache plus single-flight: identical concurrent requests
 * share one model call instead of billing twice. A settled failure is cached
 * too (same TTL) so a broken model is not retried on every sort toggle; an
 * aborted attempt is never cached. filtersKey (optional string) widens the
 * key so a filter change re-runs the model.
 */
export function memoizeRefine(inner, opts) {
  const ttlMs = opts?.ttlMs ?? REFINE_CACHE_TTL_MS
  const max = opts?.max ?? REFINE_CACHE_MAX
  if (typeof inner !== 'function') throw new TypeError('memoizeRefine expects a function')
  const cache = new Map()
  const cachedRefine = async function cachedRefine(call) {
    const args = call ?? {}
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    if (query === '') return inner(args)
    const key = [
      typeof args.filtersKey === 'string' ? args.filtersKey : '',
      args.lang ?? '',
      query,
      args.selection?.provider ?? '',
      args.selection?.model ?? '',
    ].join('\u0000')
    const signal = args.signal
    if (signal?.aborted === true) throw signal.reason ?? new Error('This operation was aborted')
    const hit = cache.get(key)
    if (hit !== undefined && hit.kind === 'settled' && hit.expires > Date.now()) {
      return hit.ok ? hit.value : Promise.reject(hit.value)
    }
    if (hit !== undefined && hit.kind === 'pending') {
      return raceWithAbort(hit.promise, signal)
    }
    if (cache.size >= max) {
      for (const oldKey of cache.keys()) {
        const old = cache.get(oldKey)
        if (old?.kind === 'pending') continue
        cache.delete(oldKey)
        if (cache.size < max) break
      }
    }
    const promise = (async () => {
      try {
        const value = await inner(args)
        cache.set(key, { kind: 'settled', ok: true, value, expires: Date.now() + ttlMs })
        return value
      } catch (err) {
        if (cache.get(key)?.kind === 'pending') cache.delete(key)
        if (!isAbortFailure(err, signal)) {
          cache.set(key, { kind: 'settled', ok: false, value: err, expires: Date.now() + ttlMs })
        }
        throw err
      }
    })()
    cache.set(key, { kind: 'pending', promise })
    return raceWithAbort(promise, signal)
  }
  // Exposed for tests / observability; entries are { kind, promise } or { kind, ok, value, expires }.
  cachedRefine.cache = cache
  return cachedRefine
}
