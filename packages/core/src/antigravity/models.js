// The Antigravity models pico offers, and whether this machine can run
// them. They are reached through Google's own `agy` command and the
// Google sign-in it keeps, never through an API key.

import { execFile } from 'node:child_process'
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { LADDER } from '../acp/translate.js'
import { picoHome } from '../paths.js'
import { agyEnv } from './process.js'

const exec = promisify(execFile)

export const ANTIGRAVITY_PROVIDER = 'antigravity'

// Gemini's context window; agy does not report one
const CONTEXT = 1000000

// the `agy` executable. A host started from a desktop launcher does not
// have the user's shell PATH, so the installer's own location is looked in too
export function agyCommand(env = process.env) {
  const candidates = [
    ...String(env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, 'agy')),
    join(homedir(), '.local', 'bin', 'agy'),
  ]
  for (const path of candidates) {
    try { accessSync(path, constants.X_OK); return path } catch {}
  }
  return null
}

// the models agy last said this sign-in may use, kept between runs so a
// host can list them before any session starts
const catalogFile = () => join(picoHome(), 'antigravity-models.json')

export function readCatalog() {
  try { return JSON.parse(readFileSync(catalogFile(), 'utf8')) } catch { return [] }
}

export function writeCatalog(models) {
  if (JSON.stringify(models) === JSON.stringify(readCatalog())) return
  mkdirSync(dirname(catalogFile()), { recursive: true })
  writeFileSync(`${catalogFile()}.new`, JSON.stringify(models))
  renameSync(`${catalogFile()}.new`, catalogFile())
}

// agy also takes a model's id with a thinking level on its end, `gemini-4-carbon-low`
export function splitLevel(id) {
  const level = LADDER.find((l) => String(id).endsWith(`-${l}`)) ?? null
  return { id: level ? id.slice(0, -level.length - 1) : id, level }
}

// the models `agy models` lists: one per line, its id first
export function parseModelList(stdout) {
  const models = []
  for (const line of String(stdout).split('\n')) {
    const match = line.trim().replace(/^[-*•]\s*/, '').match(/^([a-z][a-z0-9]*(?:[-._][a-z0-9]+)+)\b\s*[-:]?\s*(.*)$/i)
    if (match) models.push({ id: match[1], label: match[2].trim().replace(/^\((.*)\)$/, '$1') || match[1] })
  }
  return models
}

// `agy models` lists a model once for each thinking level it has, the level on the id and in
// brackets on the label. Each model once, with its levels from least to most
export function byModel(listed) {
  const models = new Map()
  for (const { id, label } of listed) {
    const split = splitLevel(id)
    const named = split.level && new RegExp(`\\s*\\(${split.level}\\)$`, 'i').exec(label)
    const key = named ? split.id : id
    if (!models.has(key)) models.set(key, { id: key, label: named ? label.slice(0, named.index) : label, efforts: [] })
    if (named) models.get(key).efforts.push(split.level)
  }
  return [...models.values()].map((m) => ({ ...m, efforts: LADDER.filter((l) => m.efforts.includes(l)) }))
}

export function antigravityModels(catalog = readCatalog(), { available = true } = {}) {
  return catalog.map(({ id, label, efforts = null }) => ({
    name: `${ANTIGRAVITY_PROVIDER}/${id}`,
    label: `${label} (Antigravity)`,
    provider: ANTIGRAVITY_PROVIDER,
    context: CONTEXT,
    effort: efforts ? efforts.length > 0 : true,
    efforts,
    vision: true,
    speed: false,
    available,
    keyHint: 'Sign in to Antigravity',
  }))
}

// the id agy takes for a pico model name
export function agyModel(name) {
  return String(name).startsWith(`${ANTIGRAVITY_PROVIDER}/`) ? name.slice(ANTIGRAVITY_PROVIDER.length + 1) : name
}

// The account agy signed in as, which no command of its prints but its log tells
export function accountIn(log) {
  return /\bauthenticated successfully as (\S+@\S+)/.exec(log)?.[1] ?? /\bapplyAuthResult: email=([^\s,]+@[^\s,]+)/.exec(log)?.[1] ?? null
}

// whether `agy` is installed and signed in to a Google account, and which. It reads
// only what `agy models` prints and logs: agy's login stays agy's
export async function antigravityStatus({ command = agyCommand() } = {}) {
  if (!command) return { installed: false, connected: false, models: [] }
  const dir = mkdtempSync(join(tmpdir(), 'pico-agy-status-'))
  const log = join(dir, 'agy.log')
  try {
    const { stdout } = await exec(command, ['--log-file', log, 'models'], { env: agyEnv(), timeout: 30000, cwd: homedir() })
    const listed = byModel(parseModelList(stdout))
    const known = readCatalog()
    // the session's own list names models best; the command's adds their levels, and any it lacks
    const models = [...known.map((k) => ({ ...k, efforts: listed.find((m) => m.id === k.id)?.efforts ?? null })), ...listed.filter((m) => !known.some((k) => k.id === m.id))]
    let identity = null
    try { identity = accountIn(readFileSync(log, 'utf8')) } catch {}
    return { installed: true, connected: true, identity, models }
  } catch (error) {
    return { installed: error.code !== 'ENOENT', connected: false, models: [], ...(/sign in/i.test(`${error.stdout}${error.stderr}`) ? {} : { error: String(error.stderr || error.message).trim().split('\n').at(-1) }) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
