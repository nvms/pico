// What a model alias names right now. Claude Code settles its aliases (`opus`)
// as a process starts and keeps the answer for the life of that process, so
// one started before a release, or before it had the current model list, stays
// on the older model. A process says what it settled on when it starts, with
// no message sent and no model called, so a new one says what is current.

import { spawnClaude } from './cli.js'

const ANSWER_MS = 5000

// the id alone: a long context window is marked on it, as in `claude-opus-5-6[1m]`
export const bareModel = (id) => (id ? String(id).replace(/\[[^\]]*\]$/, '') : null)

// what a process says of `model` in its initialize answer (cli.js), if anything
async function answerFor(initialized, model) {
  let timer
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ANSWER_MS) })
  const answer = await Promise.race([initialized, late])
  clearTimeout(timer)
  return answer?.models?.find((m) => m.value === model) ?? null
}

// what a process settled `model` on; null when it does not say, as for a full model id it does not list
export const settledModel = async (initialized, model) => bareModel((await answerFor(initialized, model))?.resolvedModel)

// asks a process started now, which is then done with
async function askFresh({ command, cwd, env, model }, question) {
  const proc = spawnClaude({ command, cwd, env, model, asking: true, onMessage: () => {} })
  try { return await question(proc.initialized) } finally { proc.close() }
}

// what a process started now would settle `model` on, or null when that cannot be learned
export const currentModel = (options) => askFresh(options, (initialized) => settledModel(initialized, options.model))

// what each of `aliases` names now and the effort levels it takes, as `{ alias: { model, efforts } }`,
// each null when it does not say
export const currentModels = (aliases, options) => askFresh(options, async (initialized) =>
  Object.fromEntries(await Promise.all(aliases.map(async (alias) => {
    const entry = await answerFor(initialized, alias)
    return [alias, { model: bareModel(entry?.resolvedModel), efforts: entry ? entry.supportedEffortLevels ?? [] : null }]
  }))))
