/**
 * scoped-rules: inject `.agents/rules/**\/*.md` into each agent's context.
 *
 * Scoped rules enter after the agent reads, writes or edits a matching file, or names it in a
 * `bash` command.
 * The session log is the only record of what is loaded: each injected message lists its rules
 * and their digests in its source, so resume, fork and compaction need no plugin state.
 */
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Config } from './config.js'
import { commandPaths, renderRules, selectRules, withdrawnRules } from './rules.js'

export { Config }
export const name = 'scoped-rules'
export const inject = ['workingDirectory']

const SOURCE_KIND = 'scoped-rules'
const FILE_TOUCH_TOOLS = new Set(['read', 'write', 'edit'])
const SHELL_TOOLS = new Set(['bash'])

/** Paths a tool call touched, relative to the session's working directory unless absolute. */
function touchedPaths(exec) {
  const args = exec.arguments ?? {}
  if (SHELL_TOOLS.has(exec.name)) {
    if (typeof args.command !== 'string') return []
    const workdir = typeof args.workdir === 'string' ? expandHome(args.workdir) : ''
    return commandPaths(args.command).map((path) => (isAbsolute(path) ? path : join(workdir, path)))
  }
  if (!FILE_TOUCH_TOOLS.has(exec.name)) return []
  return typeof args.file_path === 'string' && args.file_path.trim().length > 0 ? [expandHome(args.file_path)] : []
}

/** `~` and `~/x` name the home directory, as DSH's file tools read them. */
function expandHome(path) {
  if (path === '~' || path.startsWith('~/') || (sep === '\\' && path.startsWith('~\\'))) return homedir() + path.slice(1)
  return path
}

/**
 * Rule file → `{path, digest, owner?}` for every rule the model sees, from the session surface
 * then the step's batch. A `null` digest withdraws a rule; a malformed entry is ignored.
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

/** Whether every entry of a message's `source.rules` shows in `loaded`. */
function delivered(rules, loaded) {
  return rules.every((rule) => (rule.digest === null ? !loaded.has(rule.path) : loaded.get(rule.path)?.digest === rule.digest))
}

export function apply(ctx, config) {
  const options = Config(config)
  // `owed`: files whose rules went into a step that may still be cancelled or rejected. They are
  // taken again until those rules show in the log; a restart only delays them to the next touch.
  const touches = new WeakMap()
  const touchesOf = (agent) => {
    let state = touches.get(agent)
    if (state === undefined) touches.set(agent, state = { pending: new Set(), owed: undefined })
    return state
  }
  const cache = new Map()
  // Once per problem, not at every step of every agent.
  const reported = new Set()
  const onError = (path, error) => {
    const key = `${path}\0${error.code ?? error.message}`
    if (reported.has(key)) return
    reported.add(key)
    ctx.logger.warn('scoped-rules: skipped %s: %s', path, error.message)
  }

  ctx.on('tools/result', (exec, result) => {
    // A shell command that exits non-zero (a failing test, a grep without match) still touched its files.
    if ((result.isError && !SHELL_TOOLS.has(exec.name)) || exec.agent === undefined || exec.signal?.aborted) return
    const paths = touchedPaths(exec)
    if (paths.length === 0) return
    try {
      // Resolved now: the working directory may change before the next step.
      const cwd = ctx.workingDirectory.get(exec.agent.session)
      for (const path of paths) touchesOf(exec.agent).pending.add(resolve(cwd, path))
    } catch (error) {
      ctx.logger.warn('scoped-rules: touch of %s not recorded: %o', paths.join(', '), error)
    }
  })

  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    // An empty first step makes no request and an emptied continuation ends the turn: a message
    // here would add a request. The touches wait for a step that runs.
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
      // After the claimed messages, so the user's prompt comes before the rules.
      const lastClaimed = decision.messages.findLastIndex((entry) => messages.includes(entry))
      return { ...decision, messages: decision.messages.toSpliced(lastClaimed + 1, 0, message) }
    } catch (error) {
      for (const path of taken) state.pending.add(path)
      if (signal.aborted) throw error
      // A broken rules folder or log never blocks the agent: the step runs without new rules.
      ctx.logger.warn('scoped-rules: rules not loaded for this step: %o', error)
      return decision
    }
  })
}
