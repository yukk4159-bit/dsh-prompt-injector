/**
 * The send-time injection itself.
 *
 * Registered on the `agent/pre-step` waterfall, which is the last point before
 * the loop appends the entering messages to the durable session log. That is
 * exactly the seam the feature needs: the preset text lands at the FRONT of the
 * message the model receives, and the composer never has to contain it.
 */

import { compose, decodeToken, findPreset, injectedText, removeToken } from './core.js'

/**
 * @typedef {import('./core.js').Preset} Preset
 * @typedef {import('./core.js').InjectPosition} InjectPosition
 * @typedef {'token' | 'session' | 'default' | 'none'} InjectSource
 */

/** @typedef {object} InjectConfig
 * @property {boolean} enabled
 * @property {InjectPosition} position
 * @property {string} template
 * @property {string} separator
 * @property {string} defaultPresetId
 * @property {string} [sessionPresetId]
 * @property {import('./core.js').InjectionMode} [sessionMode]
 * @property {readonly Preset[]} presets
 */

/**
 * Text blocks are the only carrier the injector touches; images, files and
 * tool blocks pass through untouched.
 * @param {unknown} content
 * @returns {Array<Record<string, unknown>>}
 */
function asContent(content) {
  return Array.isArray(content) ? /** @type {Array<Record<string, unknown>>} */ (content) : []
}

/**
 * Pick the preset body for one user message.
 *
 * Precedence, highest first:
 *   1. an inline preset reference in the message text,
 *   2. the session's own selection, if any,
 *   3. the configured `defaultPresetId`.
 *
 * A private-use token naming an unknown or disabled preset deliberately
 * suppresses the fallbacks: the user asked for that one, so silently injecting
 * something else would be wrong. A hand-typed `{{id}}` that matches nothing is
 * just prose, so it neither injects nor blocks the selection rules.
 * @param {object} options
 * @param {string} options.text
 * @param {readonly Preset[]} options.presets
 * @param {string} options.defaultPresetId
 * @param {string} [options.sessionPresetId]
 * @param {string} options.template
 * @returns {{ preset: Preset | undefined; injected: string; tokenFound: boolean; source: 'token' | 'session' | 'default' | 'none'; reference: { id: string, start: number, end: number, style: 'token' | 'braces' } | undefined }}
 */
export function resolveInjection({ text, presets, defaultPresetId, sessionPresetId = '', template }) {
  const token = decodeToken(text)
  const named = token === undefined ? undefined : findPreset(presets, token.id)
  const tokenClaims = token !== undefined && (token.style === 'token' || named !== undefined)
  const fromToken = tokenClaims ? named : undefined
  const fromSession = tokenClaims ? undefined : findPreset(presets, sessionPresetId)
  const fromDefault = tokenClaims || fromSession !== undefined ? undefined : findPreset(presets, defaultPresetId)

  const chosen = fromToken ?? fromSession ?? fromDefault
  const preset = chosen !== undefined && chosen.enabled !== false ? chosen : undefined
  const source = preset === undefined ? 'none' : preset === fromToken ? 'token' : preset === fromSession ? 'session' : 'default'
  // What to take back out of the message: the reference that actually produced
  // the injection, plus any private-use token (it must never reach the model,
  // even when it named a preset the library does not have).
  const reference =
    token === undefined
      ? undefined
      : (preset !== undefined && preset === fromToken) || token.style === 'token'
        ? token
        : undefined
  return {
    preset,
    injected: injectedText({ preset, template }),
    tokenFound: reference !== undefined,
    source,
    reference,
  }
}

/**
 * Rewrite one user message in place (functionally), prepending the preset block
 * to its first text block and removing any inline token.
 * @param {object} options
 * @param {Record<string, unknown>} options.message
 * @param {InjectConfig} options.config
 * @returns {{ message: Record<string, unknown>; changed: boolean; preset: Preset | undefined; tokenFound?: boolean; source?: InjectSource }}
 */
export function rewriteMessage({ message, config }) {
  const content = asContent(message.content)
  const textIndex = content.findIndex((block) => block?.type === 'text' && typeof block.text === 'string')
  if (textIndex < 0) return { message, changed: false, preset: undefined }

  const original = /** @type {string} */ (content[textIndex].text)
  const { preset, injected, tokenFound, source, reference } = resolveInjection({
    text: original,
    presets: config.presets,
    defaultPresetId: config.defaultPresetId,
    sessionPresetId: config.sessionPresetId ?? '',
    template: config.template,
  })

  const userText = removeToken(original, reference)
  const trimmed = tokenFound ? userText.trim() : userText
  const finalText = compose({ userText: trimmed, presetText: injected, position: config.position, separator: config.separator })
  if (finalText === original) return { message, changed: false, preset, source }

  const nextContent = content.map((block, index) =>
    index === textIndex ? { ...block, text: finalText } : block,
  )
  return { message: { ...message, content: nextContent }, changed: true, preset, tokenFound, source }
}

/**
 * Pick the messages this turn should rewrite.
 *
 * Only human-authored user messages are candidates: `source.kind === 'user'`
 * excludes the runtime-context snapshot, injected skill reminders and tool
 * additions the loop attaches to the same step, so the preset can never end up
 * in front of a system reminder.
 * @param {readonly Record<string, unknown>[]} messages
 * @returns {number[]}
 */
export function candidateIndexes(messages) {
  const indexes = []
  messages.forEach((message, index) => {
    if (message?.role !== 'user') return
    const source = /** @type {Record<string, unknown> | undefined} */ (message.source)
    if (source?.kind !== 'user') return
    if (!Array.isArray(message.content)) return
    if (!message.content.some((block) => block?.type === 'text')) return
    indexes.push(index)
  })
  return indexes
}

/**
 * Apply the injector to a whole pre-step payload.
 *
 * At most one human message per step is rewritten: a turn usually carries one,
 * and rewriting several would multiply the same preset.
 * @param {object} options
 * @param {readonly Record<string, unknown>[]} options.messages
 * @param {InjectConfig} options.config
 * @returns {{ messages: Record<string, unknown>[]; changed: boolean; preset: Preset | undefined; source: InjectSource; candidates: number }}
 */
export function applyInjection({ messages, config }) {
  const list = Array.isArray(messages) ? [...messages] : []
  const idle = { source: /** @type {InjectSource} */ ('none'), preset: undefined }
  if (!config.enabled) return { messages: list, changed: false, ...idle, candidates: 0 }

  const candidates = candidateIndexes(list)
  if (candidates.length === 0) return { messages: list, changed: false, ...idle, candidates: 0 }

  const target = candidates[candidates.length - 1]
  const result = rewriteMessage({ message: list[target], config })
  const source = result.source ?? 'none'
  if (!result.changed) {
    return { messages: list, changed: false, preset: result.preset, source, candidates: candidates.length }
  }
  list[target] = result.message
  return { messages: list, changed: true, preset: result.preset, source, candidates: candidates.length }
}
