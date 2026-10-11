/**
 * Pure preset-library rules for the Prompt Injector host half.
 *
 * Everything here is a plain function over plain JSON so the rules can be
 * unit-tested without booting a Harness composition. The module owns:
 *   - the preset record shape and its normalization,
 *   - the picker token vocabulary (encode/decode/strip),
 *   - composition of the final injected text.
 */

/** @typedef {'prefix' | 'suffix'} InjectPosition */

/** @typedef {object} Preset
 * @property {string} id
 * @property {string} name
 * @property {string} text
 * @property {string[]} tags
 * @property {boolean} enabled
 */

/** Longest preset id the token vocabulary accepts. */
export const MAX_PRESET_ID_LENGTH = 64

/** Longest preset name the library accepts. */
export const MAX_PRESET_NAME_LENGTH = 80

/** Longest preset body the library accepts, in UTF-16 code units. */
export const MAX_PRESET_TEXT_LENGTH = 20000

/**
 * Pick the shortest token head that cannot occur in ordinary prose: two
 * private-use characters. The client half hard-codes the same constant.
 */
export const TOKEN_HEAD = '\uE000\uE001'

/** Token tail closing the id. */
export const TOKEN_TAIL = '\uE002'

/**
 * How long a picker selection lasts.
 *
 *   - `once`   — the next human message only; the host consumes the selection
 *                as soon as it has injected, so sending again is clean.
 *   - `sticky` — every message in the session until the user cancels.
 *
 * `once` is the default everywhere: injecting on every send is a decision the
 * user has to make, never a surprise.
 * @typedef {'once' | 'sticky'} InjectionMode
 */
export const DEFAULT_INJECTION_MODE = 'once'

/**
 * Coerce any input into a known injection mode, falling back to `once`.
 * @param {unknown} value
 * @returns {InjectionMode}
 */
export function normalizeMode(value) {
  return value === 'sticky' ? 'sticky' : DEFAULT_INJECTION_MODE
}

/**
 * Coerce anything into a display string: strings pass through, other JSON
 * values render as compact JSON, `null`/`undefined` become empty.
 * @param {unknown} value
 * @returns {string}
 */
export function toText(value) {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * Turn arbitrary input into a stable slug safe to embed in a picker token.
 * @param {unknown} input
 * @returns {string}
 */
export function slugify(input) {
  const base = toText(input)
    .trim()
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  const ascii = base.replace(/[^\x20-\x7E]/g, '').replace(/^-+|-+$/g, '')
  const chosen = ascii.length > 0 ? ascii : base
  const safe = chosen.length > 0 ? chosen : 'preset'
  return safe.slice(0, MAX_PRESET_ID_LENGTH)
}

/**
 * Normalize one raw library entry. Unknown fields are dropped so a config edit
 * can never smuggle state into the runtime record.
 * @param {unknown} raw
 * @param {number} index - position, used to synthesize a missing id
 * @returns {Preset}
 */
export function normalizePreset(raw, index = 0) {
  const record = raw !== null && typeof raw === 'object' ? /** @type {Record<string, unknown>} */ (raw) : {}
  const name = toText(record.name).trim().slice(0, MAX_PRESET_NAME_LENGTH)
  const text = toText(record.text).slice(0, MAX_PRESET_TEXT_LENGTH)
  const idSource = toText(record.id).trim().length > 0 ? record.id : name.length > 0 ? name : `preset-${index + 1}`
  const id = slugify(idSource)
  const rawTags = Array.isArray(record.tags) ? record.tags : []
  const tags = []
  for (const tag of rawTags) {
    const value = toText(tag).trim()
    if (value.length === 0 || tags.includes(value)) continue
    tags.push(value.slice(0, MAX_PRESET_NAME_LENGTH))
  }
  return {
    id,
    name: name.length > 0 ? name : id,
    text,
    tags,
    enabled: record.enabled === undefined ? true : record.enabled !== false,
  }
}

/**
 * Normalize a whole library, giving every entry a unique id.
 * @param {unknown} raw
 * @returns {Preset[]}
 */
export function normalizeLibrary(raw) {
  const list = Array.isArray(raw) ? raw : []
  /** @type {Preset[]} */
  const out = []
  /** @type {Set<string>} */
  const seen = new Set()
  list.forEach((entry, index) => {
    const preset = normalizePreset(entry, index)
    let id = preset.id
    let suffix = 2
    while (seen.has(id)) {
      id = `${preset.id}-${suffix}`.slice(0, MAX_PRESET_ID_LENGTH)
      suffix += 1
    }
    seen.add(id)
    out.push({ ...preset, id })
  })
  return out
}

/**
 * Find a preset by id.
 * @param {readonly Preset[]} library
 * @param {unknown} id
 * @returns {Preset | undefined}
 */
export function findPreset(library, id) {
  const wanted = toText(id)
  if (wanted.length === 0) return undefined
  return library.find((preset) => preset.id === wanted)
}

/**
 * Presets the picker may offer.
 * @param {readonly Preset[]} library
 * @returns {Preset[]}
 */
export function selectablePresets(library) {
  return library.filter((preset) => preset.enabled)
}

/**
 * Match presets against a free-text query over name, id and tags.
 * @param {readonly Preset[]} library
 * @param {string} query
 * @returns {Preset[]}
 */
export function searchPresets(library, query) {
  const needle = toText(query).trim().toLowerCase()
  if (needle.length === 0) return [...library]
  return library.filter((preset) => {
    const haystack = [preset.name, preset.id, ...preset.tags].join(' ').toLowerCase()
    return haystack.includes(needle)
  })
}

/**
 * Every tag in the library, sorted for a stable filter row.
 * @param {readonly Preset[]} library
 * @returns {string[]}
 */
export function collectTags(library) {
  /** @type {Set<string>} */
  const tags = new Set()
  for (const preset of library) for (const tag of preset.tags) tags.add(tag)
  return [...tags].sort((a, b) => a.localeCompare(b))
}

/**
 * Encode a preset id into the inline token a composition may carry.
 * The token uses private-use characters so it can never collide with prose.
 * @param {unknown} id
 * @returns {string}
 */
export function encodeToken(id) {
  const clean = slugify(id)
  return `${TOKEN_HEAD}${clean}${TOKEN_TAIL}`
}

/** Matches a hand-typed `{{preset-id}}` reference. */
const BRACES_RE = /\{\{\s*([A-Za-z0-9][A-Za-z0-9._-]{0,63})\s*\}\}/

/**
 * Decode the first inline preset reference in a text, if any.
 *
 * Two spellings are recognized:
 *   - the private-use token (what a composition writes, and what the picker
 *     used to), and
 *   - a literal `{{preset-id}}` a human can type, which is what the picker cards
 *     advertise. A typed reference only counts when it names a preset the
 *     library actually has; otherwise it is ordinary prose and is left alone.
 * @param {unknown} text
 * @param {{ allowBraces?: boolean }} [options]
 * @returns {{ id: string, start: number, end: number, raw: string, style: 'token' | 'braces' } | undefined}
 */
export function decodeToken(text, options) {
  const haystack = toText(text)
  const start = haystack.indexOf(TOKEN_HEAD)
  if (start >= 0) {
    const from = start + TOKEN_HEAD.length
    const tail = haystack.indexOf(TOKEN_TAIL, from)
    if (tail >= 0) {
      const id = slugify(haystack.slice(from, tail))
      return {
        id,
        start,
        end: tail + TOKEN_TAIL.length,
        raw: haystack.slice(start, tail + TOKEN_TAIL.length),
        style: 'token',
      }
    }
  }
  if (options?.allowBraces === false) return undefined
  const match = BRACES_RE.exec(haystack)
  if (match === null) return undefined
  return {
    id: slugify(match[1]),
    start: match.index,
    end: match.index + match[0].length,
    raw: match[0],
    style: 'braces',
  }
}

/**
 * Remove one decoded reference from a text.
 * @param {unknown} text
 * @param {{ start: number, end: number } | undefined} token
 * @returns {string}
 */
export function removeToken(text, token) {
  const haystack = toText(text)
  if (token === undefined) return haystack
  return haystack.slice(0, token.start) + haystack.slice(token.end)
}

/**
 * Remove every private-use token from a text.
 *
 * Only the unambiguous private-use spelling is stripped here: a `{{id}}` needs
 * the library to decide whether it is a reference or ordinary prose, and that
 * decision belongs to `resolveInjection` (see `lib/inject.js`).
 * @param {unknown} text
 * @returns {string}
 */
export function stripTokens(text) {
  let out = toText(text)
  for (;;) {
    const token = decodeToken(out, { allowBraces: false })
    if (token === undefined) break
    out = out.slice(0, token.start) + out.slice(token.end)
  }
  return out
}

/**
 * Render the preset wrapper.
 * @param {string} template
 * @param {Preset} preset
 * @returns {string}
 */
export function renderTemplate(template, preset) {
  return toText(template)
    .replaceAll('{{name}}', preset.name)
    .replaceAll('{{text}}', preset.text)
    .replaceAll('{{id}}', preset.id)
}

/**
 * Decide whether this turn should receive an injection.
 * @param {object} options
 * @param {boolean} options.enabled
 * @param {readonly string[]} options.agentPresets
 * @param {string | undefined} options.agentPreset
 * @returns {boolean}
 */
export function injectionAllowed({ enabled, agentPresets, agentPreset }) {
  if (!enabled) return false
  if (agentPresets.length === 0) return true
  return typeof agentPreset === 'string' && agentPresets.includes(agentPreset)
}

/**
 * Compose the final text handed to the model.
 * @param {object} options
 * @param {string} options.userText - what the user typed, tokens already removed
 * @param {string} options.presetText
 * @param {InjectPosition} options.position
 * @param {string} options.separator
 * @returns {string}
 */
export function compose({ userText, presetText, position, separator }) {
  const body = toText(userText)
  const injected = toText(presetText)
  if (injected.length === 0) return body
  if (body.length === 0) return injected
  return position === 'suffix' ? `${body}${separator}${injected}` : `${injected}${separator}${body}`
}

/**
 * Build the injected block for one preset, or '' when it renders empty.
 * @param {object} options
 * @param {Preset | undefined} options.preset
 * @param {string} options.template
 * @returns {string}
 */
export function injectedText({ preset, template }) {
  if (preset === undefined) return ''
  const rendered = renderTemplate(template, preset)
  return rendered.trim().length === 0 ? '' : rendered
}
