/**
 * scoped-rules: inject `.agents/rules/**\/*.md` into each agent's context.
 *
 * Rules without `paths:` enter before the agent's first request; rules with `paths:` enter
 * at the first step after the agent read, wrote or edited a matching file. The session log
 * is the only record of what is loaded: each injected message names its rules and their
 * digests in its source, so resume, fork and compaction need no plugin state.
 */
import { homedir } from 'node:os'
import { resolve, sep } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Config } from './config.js'
import { renderRules, selectRules, withdrawnRules } from './rules.js'

export { Config }
export const name = 'scoped-rules'
export const inject = ['workingDirectory']

const SOURCE_KIND = 'scoped-rules'
const FILE_TOUCH_TOOLS = new Set(['read', 'write', 'edit'])

function touchedPath(exec) {
  if (!FILE_TOUCH_TOOLS.has(exec.name)) return undefined
  const path = exec.arguments?.file_path
  return typeof path === 'string' && path.trim().length > 0 ? path : undefined
}

/** `~` and `~/x` name the home directory, as DSH's file tools read them. */
function expandHome(path) {
  if (path === '~' || path.startsWith('~/') || (sep === '\\' && path.startsWith('~\\'))) return homedir() + path.slice(1)
  return path
}

/**
 * Rule file → `{path, digest, owner?}` for every rule the model sees: the scoped-rules messages
 * of the session surface, then those of the step's batch. A `null` digest withdraws a rule.
 * The log is not trusted: an entry of another shape is ignored.
 */
function loadedRules(agent, batch) {
  const loaded = new Map()
  const record = (message) => {
    if (message?.source?.kind !== SOURCE_KIND || !Array.isArray(message.source.rules)) return
    for (const rule of message.source.rules) {
      if (typeof rule?.path !== 'string') continue
      if (rule.digest === null) loaded.delete(rule.path)
      else if (typeof rule.digest === 'string') loaded.set(rule.path, rule)
    }
  }
  for (const seq of agent.session.surface.nodes) {
    const event = agent.session.eventAt(seq)
    if (event?.type === 'user/message') record(event.data)
  }
  for (const message of batch) record(message)
  return loaded
}

/** Whether every rule of `rules` (a message's `source.rules`) shows in `loaded`. */
function delivered(rules, loaded) {
  return rules.every((rule) => (rule.digest === null ? !loaded.has(rule.path) : loaded.get(rule.path)?.digest === rule.digest))
}

export function apply(ctx, config) {
  const options = Config(config)
  // Per agent: files touched since its last step (`pending`), and the files whose rules were
  // added to a step that may not have run (`owed`). A step can still be cancelled or rejected
  // after this plugin added its rules, so those files are taken again until the rules show in
  // the session log. Losing this state on restart only delays a scoped rule until the next touch.
  const touches = new WeakMap()
  const touchesOf = (agent) => {
    let state = touches.get(agent)
    if (state === undefined) touches.set(agent, state = { pending: new Set(), owed: undefined })
    return state
  }
  // Parsed rule files, checked against their size and times, shared by every agent.
  const cache = new Map()
  // A broken rule file or folder is reported once, not at every step of every agent.
  const reported = new Set()
  const onError = (path, error) => {
    const key = `${path}\0${error.code ?? error.message}`
    if (reported.has(key)) return
    reported.add(key)
    ctx.logger.warn('scoped-rules: skipped %s: %s', path, error.message)
  }

  ctx.on('tools/result', (exec, result) => {
    if (result.isError || exec.agent === undefined || exec.signal?.aborted) return
    const path = touchedPath(exec)
    if (path === undefined) return
    try {
      // Resolved now: the working directory may change before the next step.
      const cwd = ctx.workingDirectory.get(exec.agent.session)
      touchesOf(exec.agent).pending.add(resolve(cwd, expandHome(path)))
    } catch (error) {
      ctx.logger.warn('scoped-rules: touch of %s not recorded: %o', path, error)
    }
  })

  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    // An empty first step makes no request, and an emptied continuation ends the turn: adding
    // a message would make a request the loop meant to skip. The touches wait for a real step.
    if (decision.messages.length === 0 && (step === 1 || messages.length > 0)) return decision
    // Taken before the rules load: a file touched meanwhile belongs to the next step.
    const state = touchesOf(agent)
    const { owed, pending } = state
    state.owed = undefined
    state.pending = new Set()
    let taken = [...new Set([...(owed?.files ?? []), ...pending])]
    try {
      const loaded = loadedRules(agent, decision.messages)
      if (owed !== undefined && delivered(owed.rules, loaded)) taken = [...pending]
      const cwd = await ctx.workingDirectory.ensure(agent, signal)
      const rules = await selectRules({ cwd, touched: taken, config: options, cache, signal, onError })
      const withdrawn = await withdrawnRules(loaded.values(), rules, { cwd, outsideWorkspace: options.outsideWorkspace })
      signal.throwIfAborted()
      const digests = new Map([...loaded].map(([path, rule]) => [path, rule.digest]))
      const rendered = renderRules(rules, digests, { ...options, withdrawn })
      if (rendered === undefined) return decision
      state.owed = { files: taken, rules: rendered.included }
      const message = createUserMessage({
        content: [{ type: 'text', text: rendered.text }],
        source: { kind: SOURCE_KIND, form: 'instructions', rules: rendered.included },
      })
      // Right after the claimed messages, so the user's prompt precedes the rules.
      const lastClaimed = decision.messages.findLastIndex((entry) => messages.includes(entry))
      return { ...decision, messages: decision.messages.toSpliced(lastClaimed + 1, 0, message) }
    } catch (error) {
      // The rules of these files are still owed: the next step retries them.
      for (const path of taken) state.pending.add(path)
      if (signal.aborted) throw error
      // A broken rules folder or log must never block the agent: the step runs without the rules.
      ctx.logger.warn('scoped-rules: rules not loaded for this step: %o', error)
      return decision
    }
  })
}
