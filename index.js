/**
 * scoped-rules: inject `.agents/rules/**\/*.md` into each agent's context.
 *
 * Rules without `paths:` enter before the agent's first request; rules with `paths:` enter
 * at the first step after the agent read, wrote or edited a matching file. The session log
 * is the only record of what is loaded: each injected message names its rules and their
 * digests in its source, so resume, fork and compaction need no plugin state.
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Config } from './config.js'
import { renderRules, selectRules } from './rules.js'

export { Config }
export const name = 'scoped-rules'
export const inject = ['workingDirectory']

const SOURCE_KIND = 'scoped-rules'
const FILE_TOUCH_TOOLS = new Set(['read', 'write', 'edit'])

function touchedPath(exec) {
  if (!FILE_TOUCH_TOOLS.has(exec.name)) return undefined
  const path = exec.arguments?.file_path
  return typeof path === 'string' && path.trim().length > 0 ? path.trim() : undefined
}

/** Rule file → digest for every scoped-rules message visible to the model, oldest first. */
function loadedRules(agent, claimed) {
  const loaded = new Map()
  const record = (message) => {
    if (message?.source?.kind !== SOURCE_KIND) return
    for (const rule of message.source.rules ?? []) loaded.set(rule.path, rule.digest)
  }
  for (const seq of agent.session.surface.nodes) {
    const event = agent.session.eventAt(seq)
    if (event?.type === 'user/message') record(event.data)
  }
  for (const message of claimed) record(message)
  return loaded
}

export function apply(ctx, config) {
  const options = Config(config)
  // Files touched since the agent's last proceeding step. Losing them on restart only delays
  // a scoped rule until the next touch; what is loaded is read back from the log.
  const pendingTouches = new WeakMap()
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

  const addTouches = (agent, paths) => {
    const touches = pendingTouches.get(agent) ?? new Set()
    for (const path of paths) touches.add(path)
    pendingTouches.set(agent, touches)
  }

  ctx.on('tools/result', (exec, result) => {
    if (result.isError || exec.agent === undefined || exec.signal?.aborted) return
    const path = touchedPath(exec)
    if (path !== undefined) addTouches(exec.agent, [path])
  })

  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
    const decision = await next()
    // An empty first entry owns a no-step turn: keep the touches for the step that runs.
    if (decision.kind === 'reject' || (step === 1 && decision.messages.length === 0)) return decision
    // Taken before any await: a file touched while the rules load belongs to the next step.
    const touches = [...(pendingTouches.get(agent) ?? [])]
    pendingTouches.delete(agent)
    try {
      const cwd = await ctx.workingDirectory.ensure(agent, signal)
      const rules = await selectRules({ cwd, touched: touches, config: options, cache, onError })
      const rendered = renderRules(rules, loadedRules(agent, decision.messages), options)
      if (rendered === undefined) return decision
      const message = createUserMessage({
        content: [{ type: 'text', text: rendered.text }],
        source: { kind: SOURCE_KIND, form: 'instructions', rules: rendered.included },
      })
      // Right after the claimed batch, so the user's prompt precedes the rules.
      const lastClaimed = decision.messages.findLastIndex((entry) => messages.includes(entry))
      return { ...decision, messages: decision.messages.toSpliced(lastClaimed + 1, 0, message) }
    } catch (error) {
      // The rules of these files are still owed: the next step retries them.
      addTouches(agent, touches)
      if (signal.aborted) throw error
      // A broken rules folder must never block the agent: the step runs without the rules.
      ctx.logger.warn('scoped-rules: rules not loaded for this step: %o', error)
      return decision
    }
  })
}
