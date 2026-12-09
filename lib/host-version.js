/**
 * Which DSH host is this plugin running inside of?
 *
 * The compatibility verdict for every catalog entry is a semver comparison
 * against the running host version, so getting that number is the whole
 * feature's地基 — and it is genuinely hard, because DSH ships in at least
 * four layouts: a global `npm i -g` (the entry is a symlink in a bin dir),
 * a Homebrew link, a packaged Desktop app whose host lives inside
 * `resources/app.asar/dsh/node_modules` (readable only through Electron's
 * patched fs), and an embedded host that publishes an install anchor.
 *
 * There is no host service that exposes the version: the app-boot provides
 * list (`dshHomePath`, `profileContext`, `connection`, …) has no version
 * entry, and the host gate reads it from its own package.json. So we resolve
 * it the same way the gate effectively does — layered lookups, first hit
 * wins — and when every layer misses we report `null`. Reporting nothing is
 * the safe answer: `null` turns every verdict `unknown`, and unknown entries
 * are never hidden by the compatibility filter. Guessing a version would
 * silently hide plugins that install fine.
 *
 * Every dependency is injected so the whole thing is testable offline.
 */

import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** A usable host version is a full semver, prerelease included. */
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u

const HOST_PACKAGE = '@deepseek-ai/dsh'
const HOST_MANIFEST = join('node_modules', '@deepseek-ai', 'dsh', 'package.json')

/**
 * Pull the version out of a package manifest.
 *
 * The `};` guard exists because asar entries can carry a couple of pickle
 * residue bytes ahead of the JSON when read through a raw byte window; the
 * first `{` is where a manifest actually starts.
 *
 * @param {unknown} text - raw package.json content
 * @returns {string | null} a full semver, or null when unusable
 */
export function parseHostVersion(text) {
  if (typeof text !== 'string' || text === '') return null
  const start = text.indexOf('{')
  if (start === -1) return null
  let manifest
  try {
    manifest = JSON.parse(text.slice(start))
  } catch {
    return null
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) return null
  const version = manifest.version
  return typeof version === 'string' && SEMVER.test(version) ? version : null
}

/** Same as parseHostVersion, but the manifest must be the host package itself. */
function hostVersionFromManifest(text) {
  if (typeof text !== 'string' || text === '') return null
  const start = text.indexOf('{')
  if (start === -1) return null
  let manifest
  try {
    manifest = JSON.parse(text.slice(start))
  } catch {
    return null
  }
  if (manifest === null || typeof manifest !== 'object') return null
  if (manifest.name !== HOST_PACKAGE) return null
  return typeof manifest.version === 'string' && SEMVER.test(manifest.version) ? manifest.version : null
}

function defaultReadFile(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function defaultRealpath(path) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** Ancestors of a file, deepest first, including the file's own directory. */
function ancestorsOf(path) {
  const out = []
  let current = path
  for (let guard = 0; guard < 40; guard += 1) {
    const parent = dirname(current)
    if (parent === current) break
    current = parent
    out.push(current)
  }
  return out
}

/**
 * Resolve the running DSH version.
 *
 * Layer order is deliberate: the host's own package service first (it is the
 * one that mounted us), then Node resolution from this package, then the
 * process entry's ancestors, then the Desktop app layout, then an explicit
 * environment override. A layer that hits a manifest whose version is not a
 * full semver counts as a miss and the search continues — a partial `0.2`
 * would make every range comparison wrong in both directions.
 *
 * @param {object} [deps] - injected dependencies, all optional
 * @param {string} [deps.configVersion] - plugin config override
 * @param {object} [deps.ctx] - cordis context (reads `pluginPackages` defensively)
 * @param {string} [deps.pluginUrl] - this plugin's module URL
 * @param {string} [deps.argv1] - process entry
 * @param {string} [deps.execPath] - the executable
 * @param {string} [deps.resourcesPath] - Electron's resources directory
 * @param {(path: string) => string | null} [deps.readFile]
 * @param {(specifier: string, from: string) => string | null} [deps.resolvePackage]
 * @param {(path: string) => string} [deps.realpath]
 * @param {Record<string, string | undefined>} [deps.env]
 * @returns {{ version: string | null, source: 'config' | 'pluginPackages' | 'require' | 'argv' | 'desktop' | 'env' | 'none' }}
 */
export function resolveHostVersion(deps = {}) {
  const readFile = typeof deps.readFile === 'function' ? deps.readFile : defaultReadFile
  const realpath = typeof deps.realpath === 'function' ? deps.realpath : defaultRealpath
  const env = deps.env !== null && typeof deps.env === 'object' ? deps.env : process.env
  const pluginUrl = typeof deps.pluginUrl === 'string' ? deps.pluginUrl : import.meta.url
  const argv1 = deps.argv1 !== undefined ? deps.argv1 : process.argv[1]
  const execPath = deps.execPath !== undefined ? deps.execPath : process.execPath

  if (typeof deps.configVersion === 'string' && SEMVER.test(deps.configVersion.trim())) {
    return { version: deps.configVersion.trim(), source: 'config' }
  }

  // 1. The host's package service: the same lookup the loader's compatibility
  //    preflight uses, so we judge against what the host itself resolves.
  try {
    const packages = typeof deps.ctx?.get === 'function' ? deps.ctx.get('pluginPackages') : undefined
    const found = packages?.packageOf?.(HOST_PACKAGE, pluginUrl)
    const manifestPath = typeof found === 'string' ? found : found?.manifestPath
    if (typeof manifestPath === 'string' && manifestPath !== '') {
      const version = hostVersionFromManifest(readFile(manifestPath))
      if (version !== null) return { version, source: 'pluginPackages' }
    }
  } catch {
    /* half-mounted ctx or a hostile service: keep walking the layers */
  }

  // 2. Node resolution from this package. On a CLI install the host is a real
  //    dependency of the tree we live in; on Desktop it is not, and this misses.
  {
    const resolvePackage = typeof deps.resolvePackage === 'function'
      ? deps.resolvePackage
      : (specifier, from) => {
        try {
          const base = from.startsWith('file:') ? from : new URL('file://' + from.replace(/^([A-Za-z]:)/u, '/$1')).href
          return createRequire(base).resolve(specifier)
        } catch {
          return null
        }
      }
    let from = pluginUrl
    try {
      if (!from.startsWith('file:')) from = fileURLToPath(new URL('file://' + from))
    } catch {
      /* keep the raw path */
    }
    let resolved = null
    try {
      resolved = resolvePackage(join(HOST_PACKAGE, 'package.json'), from)
    } catch {
      resolved = null
    }
    if (typeof resolved === 'string' && resolved !== '') {
      const version = hostVersionFromManifest(readFile(resolved))
      if (version !== null) return { version, source: 'require' }
    }
  }

  // 3. Walk up from the process entry. A globally installed `dsh` is a symlink
  //    in a bin dir, so resolve it first or the walk reaches / and misses.
  if (typeof argv1 === 'string' && argv1 !== '') {
    const plain = argv1.startsWith('file:') ? (() => { try { return fileURLToPath(argv1) } catch { return argv1 } })() : argv1
    for (const directory of ancestorsOf(realpath(plain))) {
      const candidates = [join(directory, HOST_MANIFEST), join(directory, 'package.json')]
      for (const candidate of candidates) {
        const version = hostVersionFromManifest(readFile(candidate))
        if (version !== null) return { version, source: 'argv' }
      }
    }
  }

  // 4. The packaged Desktop app: host packages live under the executable's
  //    resources dir, inside the asar or in its unpacked sibling.
  if (typeof execPath === 'string' && execPath !== '') {
    const root = dirname(execPath)
    const tails = [
      join('resources', 'app.asar', 'dsh', HOST_MANIFEST),
      join('resources', 'app.asar.unpacked', 'dsh', HOST_MANIFEST),
      join('resources', 'app.asar', HOST_MANIFEST),
      join('resources', 'app.asar.unpacked', HOST_MANIFEST),
      HOST_MANIFEST,
    ]
    for (const tail of tails) {
      const version = hostVersionFromManifest(readFile(join(root, tail)))
      if (version !== null) return { version, source: 'desktop' }
    }
  }

  // 4b. Electron's authoritative resources directory. A Desktop shell keeps the
  //     host there even when the executable sits elsewhere, and a launcher that
  //     re-enters node with ELECTRON_RUN_AS_NODE still reports it. Mirrors the
  //     search dshmarket proved against real Desktop installs: each application
  //     root, then that root's own dsh bundle layer.
  const resources = typeof deps.resourcesPath === 'string'
    ? deps.resourcesPath
    : (typeof process.resourcesPath === 'string' ? process.resourcesPath : '')
  if (resources !== '') {
    for (const root of ['app.asar', 'app.asar.unpacked', 'app']) {
      const base = join(resources, root)
      for (const tail of [join('dsh', HOST_MANIFEST), HOST_MANIFEST]) {
        const version = hostVersionFromManifest(readFile(join(base, tail)))
        if (version !== null) return { version, source: 'desktop' }
      }
    }
  }

  // 5. An explicit override for embedders that know their version and publish it.
  const fromEnv = typeof env.DSH_VERSION === 'string' ? env.DSH_VERSION.trim() : ''
  if (fromEnv !== '' && SEMVER.test(fromEnv)) return { version: fromEnv, source: 'env' }

  return { version: null, source: 'none' }
}

/**
 * Resolve once per process and remember it. The host version cannot change
 * while we are running inside it, and the registry fan-out downstream keys
 * its cache on this value.
 *
 * @param {object} [deps] - same shape as resolveHostVersion
 * @returns {{ version: string | null, source: string }}
 */
let memo = null
export function hostVersionOnce(deps = {}) {
  if (memo === null) memo = resolveHostVersion(deps)
  return memo
}

/** Test seam: forget the memoized answer. */
export function resetHostVersionCache() {
  memo = null
}
