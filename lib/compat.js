/**
 * Is this plugin usable on the DSH that is running right now?
 *
 * The public catalog carries no package manifests, so the only honest signal
 * is what a plugin itself declares in its published package.json. The rules
 * below mirror the host's own gate (dsh-app-boot/src/plugin-compatibility.ts)
 * on purpose: an explicit top-level engines.dsh decides alone, otherwise
 * every @deepseek-ai/dsh* peer on the lockstep release line must be satisfied.
 * @deepseek-ai/cordis (4.x) and @deepseek-ai/schemastery (3.x) are
 * deliberately ignored — they are not on the DSH release line, so a range on
 * them says nothing about the host version, and judging one would read
 * "incompatible with every DSH" for a plugin that installs fine.
 *
 * Host packages declared as ordinary dependencies ARE judged: pnpm resolves
 * the declared range and hoists that copy over the host's, which is a real
 * shadowing failure the peer-only check cannot see.
 *
 * Parity with the gate matters more than leniency. A caret range like ^0.1.0
 * against a 0.2 host is sloppy, but the host refuses it at install time, so
 * calling it "compatible" here would produce two contradicting verdicts from
 * one click. Sloppiness is therefore shown, not forgiven: the verdict carries
 * the exact declarations so the UI can say why.
 *
 * Everything here is pure, and unknown is a first-class answer: it is what
 * missing, malformed or unreadable data produces, and the filter never hides
 * on it.
 */

/** Full semver, prerelease and build metadata allowed. */
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u
/** A version token inside a range: segments may be partial or wildcards. */
const TOKEN_RE = /^(\d+|x|X|\*)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u
const OPERATORS = ['>=', '<=', '>', '<', '=', '^', '~']
/** A range longer than this is not a declaration, it is an attack or a bug. */
export const MAX_RANGE_LENGTH = 256

/**
 * Host packages on DSH's lockstep release line. A curated seed a caller may
 * extend with its own inventory, so isHostPackage stays honest when a new
 * @deepseek-ai/dsh-* package ships.
 */
export const HOST_PACKAGE_SEED = [
  '@deepseek-ai/dsh',
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-headless',
  '@deepseek-ai/dsh-app-boot',
  '@deepseek-ai/dsh-home-paths',
  '@deepseek-ai/dsh-launch-environment',
  '@deepseek-ai/dsh-cmdline',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-attachment',
  '@deepseek-ai/dsh-agent',
  '@deepseek-ai/dsh-agent-loop',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-subagent',
  '@deepseek-ai/dsh-settings',
  '@deepseek-ai/dsh-credentials',
  '@deepseek-ai/dsh-client-locale',
  '@deepseek-ai/dsh-client-ui-primitives',
]

/** @deepseek-ai/dsh and @deepseek-ai/dsh-* only. */
export function isLockstep(name) {
  return typeof name === 'string' && /^@deepseek-ai\/dsh(?:-|$)/u.test(name)
}

/** Lockstep line, or a name the caller's inventory says the host provides. */
export function isHostPackage(name, hostPackages) {
  if (isLockstep(name)) return true
  return hostPackages instanceof Set
    ? hostPackages.has(name)
    : (Array.isArray(hostPackages) ? hostPackages : []).includes(name)
}

function normalize(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function rangeUsable(value) {
  const text = normalize(value)
  return text === '' || text.length > MAX_RANGE_LENGTH ? null : text
}

function pick(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function full(major, minor, patch, pre) {
  const base = major + '.' + minor + '.' + patch
  return pre === undefined || pre === null || pre === '' ? base : base + '-' + pre
}

/**
 * Keep only the public facts the verdict needs from a package manifest.
 *
 * The ecosystem declares the host requirement in BOTH shapes — top-level
 * engines.dsh and dsh.engines.dsh under the manifest's own dsh field — and
 * neither position is authoritative, so both are read; when a manifest carries
 * both, the top-level declaration wins, because that is what the host reads.
 *
 * @param {unknown} manifest - parsed package.json
 * @returns {{version: string|null, enginesDsh: string|null, peerDependencies: Record<string,string>, dependencies: Record<string,string>}}
 */
export function manifestFacts(manifest) {
  const source = pick(manifest)
  const engines = pick(source.engines)
  const nested = pick(pick(source.dsh).engines)
  const peers = pick(source.peerDependencies)
  const deps = pick(source.dependencies)
  const peerDependencies = {}
  for (const [name, raw] of Object.entries(peers)) {
    if (typeof raw !== 'string' || !name.startsWith('@deepseek-ai/')) continue
    const declared = rangeUsable(raw)
    if (declared !== null) peerDependencies[name] = declared
  }
  const dependencies = {}
  for (const [name, raw] of Object.entries(deps)) {
    if (typeof raw !== 'string' || !name.startsWith('@deepseek-ai/')) continue
    const declared = rangeUsable(raw)
    if (declared !== null) dependencies[name] = declared
  }
  return {
    version: rangeUsable(source.version),
    enginesDsh: rangeUsable(engines.dsh) ?? rangeUsable(nested.dsh),
    peerDependencies,
    dependencies,
  }
}

function parseVersion(text) {
  const match = SEMVER_RE.exec(normalize(text))
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] === undefined ? null : String(match[4]).split('.'),
  }
}

function comparePre(left, right) {
  if (left === null && right === null) return 0
  if (left === null) return 1
  if (right === null) return -1
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    const numericA = /^\d+$/u.test(a)
    const numericB = /^\d+$/u.test(b)
    if (numericA && numericB) {
      const delta = Number(a) - Number(b)
      if (delta !== 0) return delta > 0 ? 1 : -1
      continue
    }
    if (numericA) return -1
    if (numericB) return 1
    if (a !== b) return a > b ? 1 : -1
  }
  return 0
}

/** -1 / 0 / 1, or null when either side is not a full semver. */
export function compareSemver(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === null || b === null) return null
  for (const field of ['major', 'minor', 'patch']) {
    if (a[field] !== b[field]) return a[field] > b[field] ? 1 : -1
  }
  return comparePre(a.pre, b.pre)
}

function tokenParts(token) {
  const match = TOKEN_RE.exec(token)
  if (match === null) return null
  const wildcard = (value) => value === undefined || value === 'x' || value === 'X' || value === '*'
  return {
    major: match[1],
    minor: match[2],
    patch: match[3],
    pre: match[4],
    anyMajor: wildcard(match[1]),
    anyMinor: wildcard(match[2]),
    anyPatch: wildcard(match[3]),
  }
}

/**
 * One comparator as { lower, upper } bounds, or null when it cannot be read.
 * A bare partial version (1.2) is intentionally unparseable: it is not a
 * statement about the host, and guessing its meaning is how a market starts
 * hiding plugins that install fine.
 */
function comparator(part) {
  const text = normalize(part)
  if (text === '') return null
  let operator = ''
  let target = text
  for (const candidate of OPERATORS) {
    if (text.startsWith(candidate)) { operator = candidate; target = text.slice(candidate.length).trim(); break }
  }
  const token = tokenParts(target)
  if (token === null) return null
  if (token.anyMajor) {
    // * / x: no information. Accepts anything, promises nothing.
    return operator === '' || operator === '=' ? { any: true } : null
  }
  const major = Number(token.major)
  const minor = token.anyMinor ? 0 : Number(token.minor)
  const patch = token.anyPatch ? 0 : Number(token.patch)
  const partial = token.anyMinor || token.anyPatch
  if (operator === '^') {
    let upper
    if (major > 0) upper = full(major + 1, 0, 0, '0')
    else if (minor > 0) upper = full(0, minor + 1, 0, '0')
    else if (token.anyPatch) upper = full(0, minor + 1, 0, '0')
    else upper = full(0, 0, patch + 1, '0')
    return { lower: '>=' + full(major, minor, patch, token.pre), upper: '<' + upper }
  }
  if (operator === '~') {
    const upper = token.anyMinor ? full(major + 1, 0, 0, '0') : full(major, minor + 1, 0, '0')
    return { lower: '>=' + full(major, minor, patch, token.pre), upper: '<' + upper }
  }
  if (operator === '>=') return { lower: '>=' + full(major, minor, patch, token.pre) }
  if (operator === '>') return { lower: '>' + full(major, minor, patch, token.pre) }
  if (operator === '<') return { upper: '<' + full(major, minor, patch, token.pre) }
  if (operator === '<=') {
    if (!partial) return { upper: '<=' + full(major, minor, patch, token.pre) }
    const upper = token.anyMinor ? full(major + 1, 0, 0, '0') : full(major, minor + 1, 0, '0')
    return { upper: '<' + upper }
  }
  // '=' or bare: exact for a full version; a partial pin means its line.
  if (operator === '' && partial) return null
  if (!partial) return { lower: '=' + full(major, minor, patch, token.pre) }
  const upper = token.anyMinor ? full(major + 1, 0, 0, '0') : full(major, minor + 1, 0, '0')
  return { lower: '>=' + full(major, minor, patch, undefined), upper: '<' + upper }
}

function splitAlternative(text) {
  const parts = []
  const tokens = text.split(/\s+/u).filter((token) => token !== '')
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (['>=', '<=', '>', '<', '=', '^', '~'].includes(token) && index + 1 < tokens.length) {
      index += 1
      parts.push(token + tokens[index])
      continue
    }
    parts.push(token)
  }
  return parts
}

function testBound(version, bound) {
  if (bound === undefined) return true
  for (const candidate of OPERATORS) {
    if (!bound.startsWith(candidate)) continue
    const delta = compareSemver(version, bound.slice(candidate.length))
    if (delta === null) return null
    if (candidate === '>=') return delta >= 0
    if (candidate === '>') return delta > 0
    if (candidate === '<=') return delta <= 0
    if (candidate === '<') return delta < 0
    return delta === 0
  }
  return null
}

/**
 * Does version satisfy range?
 *
 * @param {string} version - a full semver; prereleases participate, exactly
 *   like the host gate's includePrerelease: true
 * @param {string} range - a written semver range
 * @returns {boolean | null} null when the range or the version is unreadable,
 *   or when the range promises nothing (a bare *)
 */
export function satisfiesRange(version, range) {
  const text = rangeUsable(range)
  if (text === null) return null
  if (parseVersion(version) === null) return null
  let informative = false
  for (const raw of text.split('||')) {
    const parts = splitAlternative(raw)
    if (parts.length === 0) return null
    let usable = true
    let matches = true
    let anyOnly = true
    for (const part of parts) {
      const item = comparator(part)
      if (item === null) { usable = false; break }
      if (item.any === true) continue
      anyOnly = false
      if (testBound(version, item.lower) !== true || testBound(version, item.upper) !== true) { matches = false; break }
    }
    if (!usable) return null
    if (anyOnly) continue
    informative = true
    if (matches) return true
  }
  return informative ? false : null
}

/** workspace:^ / workspace:~ / workspace:* mean "the runtime we sit on". */
function isWorkspaceRange(range) {
  return ['workspace:^', 'workspace:~', 'workspace:*'].includes(normalize(range))
}

function evaluateDeclaration(declaration, hostVersion) {
  if (declaration.kind !== 'engine' && isWorkspaceRange(declaration.range)) return true
  return satisfiesRange(hostVersion, declaration.range)
}

function displayRequirement(declarations) {
  const unique = [...new Set(declarations.map((item) => item.range))]
  return unique.length === 0 ? null : unique.join(' ∩ ')
}

/**
 * Turn manifest facts into a verdict for one host version.
 *
 * @param {object | null} facts - manifestFacts() output, or null when the
 *   manifest could not be read (absence of a claim is not a verdict)
 * @param {string | null} hostVersion - the running DSH version
 * @param {Set<string> | string[]} [hostPackages] - host package inventory
 * @returns {{status: string, basis: string, requirement: string|null, declarations: Array<object>}}
 */
export function deriveHostCompatibility(facts, hostVersion, hostPackages = HOST_PACKAGE_SEED) {
  if (facts === null || typeof facts !== 'object') {
    return { status: 'unknown', basis: 'unavailable', requirement: null, declarations: [] }
  }
  const declarations = []
  const engines = rangeUsable(facts.enginesDsh)
  if (engines !== null) {
    declarations.push({ kind: 'engine', range: engines })
  } else {
    for (const [name, raw] of Object.entries(pick(facts.peerDependencies))) {
      if (!isHostPackage(name, hostPackages)) continue
      const declared = rangeUsable(raw)
      if (declared === null) continue
      declarations.push({ kind: 'peer', package: name, range: declared })
    }
  }
  for (const [name, raw] of Object.entries(pick(facts.dependencies))) {
    // Only the lockstep line: a plain dependency on cordis ^4 is not a claim
    // about the DSH version, and judging it would flag every plugin.
    if (!isLockstep(name)) continue
    const declared = rangeUsable(raw)
    if (declared === null) continue
    declarations.push({ kind: 'dependency', package: name, range: declared })
  }
  const requirement = displayRequirement(declarations)
  if (declarations.length === 0) {
    return { status: 'unknown', basis: 'undeclared', requirement: null, declarations: [] }
  }
  const host = normalize(hostVersion)
  if (host === '' || parseVersion(host) === null) {
    return { status: 'unknown', basis: 'host-unknown', requirement, declarations }
  }
  const outcomes = declarations.map((item) => evaluateDeclaration(item, host))
  const status = outcomes.some((item) => item === false)
    ? 'incompatible'
    : (outcomes.every((item) => item === true) ? 'compatible' : 'unknown')
  return { status, basis: 'manifest', requirement, declarations }
}

/**
 * Apply the panel's compatibility filter to one result page.
 *
 * Client-side on purpose: the search route answers before any manifest has
 * been read, so verdicts arrive per row afterwards. pending tells the UI the
 * list is still settling — while it is, nothing is hidden, because a row
 * vanishing under the cursor is worse than a row that should have been.
 *
 * @param {Array<object>} entries - projected search entries (keyed by name)
 * @param {Record<string, {status: string}> | null} verdicts
 * @param {string} mode - 'all' | 'hide' | 'only'
 * @returns {{visible: Array<object>, hidden: number, pending: boolean}}
 */
export function filterByCompat(entries, verdicts, mode) {
  const list = Array.isArray(entries) ? entries : []
  const table = verdicts !== null && typeof verdicts === 'object' ? verdicts : {}
  if (mode !== 'hide' && mode !== 'only') {
    return { visible: list, hidden: 0, pending: false }
  }
  const visible = []
  let pending = false
  for (const item of list) {
    const name = item !== null && typeof item === 'object' && typeof item.name === 'string' ? item.name : ''
    const verdict = name === '' ? undefined : table[name]
    if (verdict === undefined || verdict === null) { pending = true }
    const status = verdict !== null && typeof verdict === 'object' ? verdict.status : undefined
    if (mode === 'hide' && status === 'incompatible') continue
    if (mode === 'only' && status !== 'compatible') continue
    visible.push(item)
  }
  return { visible, hidden: list.length - visible.length, pending }
}
