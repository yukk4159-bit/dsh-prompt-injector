/**
 * @deepseek-ai/dsh-prompt-injector — host half.
 *
 * The plugin owns a preset library and injects the selected preset into the
 * FRONT of the message the model receives, at send time, from `agent/pre-step`.
 * The composer never has to contain the preset text: the browser half only
 * inserts a compact picker token, and this half replaces it.
 *
 * Responsibilities:
 *   - Config schema for the library and the injection rules,
 *   - the `agent/pre-step` waterfall that performs the injection,
 *   - the HTTP surface the browser half reads and writes the library through,
 *   - settings-namespace persistence when a settings provider is mounted.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

import { TOKEN_HEAD, TOKEN_TAIL, normalizeLibrary } from './core.js'
import { applyInjection } from './inject.js'
import { registerRoutes } from './http.js'
import { PresetStore, defaultLibraryPath } from './store.js'

/**
 * Resolve the harness home the same way the rest of DSH does: an explicit
 * `$DSH_HOME` wins, a blank value is ignored, and the default is `~/.dsh`.
 * The Desktop host does not always export DSH_HOME to the plugin process, so
 * relying on the variable alone would silently disable the JSON mirror there.
 * @returns {string}
 */
export function resolveHarnessHome() {
  const configured = (process.env.DSH_HOME ?? '').trim()
  return configured.length > 0 ? configured : join(homedir(), '.dsh')
}
/**
 * The Config schema lives in `./config.js` because it imports
 * `@deepseek-ai/schemastery`, a peer of the Host composition rather than a
 * dependency of this package. Loading that module only when the peer actually
 * resolves keeps the plugin usable by a plain Node process — this project's
 * test run, or a hand-rolled composition — while a real Harness profile still
 * gets the full settings form.
 *
 * The import is dynamic on purpose: a static one would make a missing peer a
 * load-time failure no matter what the caller decides.
 *
 * @returns {Promise<any>} the schema module, or `undefined` when unavailable
 */
async function loadConfigModule() {
  try {
    return await import('./config.js')
  } catch {
    return undefined
  }
}

/**
 * Stand-in used when schemastery is unavailable. Cordis validates through the
 * Standard Schema interface, so a pass-through keeps the plugin loadable
 * without a settings form.
 * @type {any}
 */
const passThroughConfig = {
  '~standard': {
    version: 1,
    vendor: 'dsh-prompt-injector',
    validate(value) {
      return { value }
    },
  },
}

const configModule = await loadConfigModule()

export const name = 'prompt-injector'

/** Route and storage identity; also the settings namespace key. */
export const INJECTOR_ID = 'prompt-injector'

/**
 * Config schema projected into the Harness Settings form. Every field carries
 * its default here, so a profile that declares no `config` block at all still
 * gets the documented behaviour.
 */
export const Config = (() => {
  try {
    if (configModule === undefined) return passThroughConfig
    return configModule.createConfigSchema()
  } catch {
    return passThroughConfig
  }
})()

/**
 * Mount the host half.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ enabled?: boolean, position?: string, template?: string, separator?: string,
 *   defaultPresetId?: string, agentPresets?: string[], libraryPath?: string, presets?: unknown[],
 *   onStore?: (store: PresetStore) => void }} config
 */
export function apply(ctx, config) {
  const tracing = () => process.env.DSH_PROMPT_INJECTOR_TRACE === '1'
  const trace = (phase) => {
    if (tracing()) process.stderr.write(`[prompt-injector:trace] ${phase}\n`)
  }

  const resolved = {
    enabled: config?.enabled !== false,
    position: config?.position === 'suffix' ? 'suffix' : 'prefix',
    template: typeof config?.template === 'string' ? config.template : '[{{name}}]\n{{text}}\n[/{{name}}]',
    separator: typeof config?.separator === 'string' ? config.separator : '\n\n',
    defaultPresetId: typeof config?.defaultPresetId === 'string' ? config.defaultPresetId : '',
    agentPresets: Array.isArray(config?.agentPresets) ? config.agentPresets.map(String) : [],
    presets: normalizeLibrary(config?.presets),
  }
  trace(`apply entered; presets=${resolved.presets.length}`)

  const log = (message, error) => {
    const line = `[prompt-injector] ${message}`
    if (error === undefined) ctx.logger?.info?.(line)
    else ctx.logger?.warn?.(`${line}: ${String(error)}`)
    // A composition without a logger still needs the failure to be visible.
    if (ctx.logger === undefined) {
      if (error === undefined) process.stderr.write(`${line}\n`)
      else process.stderr.write(`${line}: ${String(error)}\n`)
    }
  }

  const home = resolveHarnessHome()
  const configuredPath = typeof config?.libraryPath === 'string' ? config.libraryPath.trim() : ''
  const filePath = configuredPath.length > 0 ? configuredPath : defaultLibraryPath(home, INJECTOR_ID)

  /**
   * Persist the library into the profile patch document, so an edit from the
   * composer survives a restart and shows up in the profile's own configuration.
   *
   * Harness 0.2.1+ exposes `configEditor`, which edits the active row directly
   * and needs no Config schema. The Settings service is the older route: it only
   * accepts fields a schema declares volatile, so it is tried second (it can
   * still work when `@deepseek-ai/schemastery` resolves and the row is forms-backed).
   * The store turns any failure here into the JSON-copy fallback.
   * @param {import('./core.js').Preset[]} presets
   */
  const persist = async (presets) => {
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber?.entry
    if (editor !== undefined && entry !== undefined) {
      await editor.edit(entry, (current) => ({ ...current, presets }))
      return
    }
    const settings = ctx.get('settings')
    if (settings === undefined) throw new Error('no configuration editor or settings provider')
    const descriptor = settings.describe().find((row) => row.ns === INJECTOR_ID)
    await settings.update(INJECTOR_ID, { presets }, descriptor?.revision)
  }

  const store = new PresetStore({ initial: resolved.presets, persist, filePath, report: log })
  // Test seam: a composition may observe the instance it just created. Nothing
  // in production passes it, and nothing about the store's behaviour changes.
  if (typeof config?.onStore === 'function') {
    try {
      config.onStore(store)
    } catch (error) {
      log('onStore callback failed', error)
    }
  }
  trace(`store ready: ${store.presets.length} presets`)

  if (store.presets.length === 0) {
    ctx.effect(
      () => {
        let live = true
        store
          .loadFromFile()
          .then((presets) => {
            if (live && presets.length > 0) log(`loaded ${presets.length} presets from ${String(filePath)}`)
          })
          .catch((error) => log('library load failed', error))
        return () => {
          live = false
        }
      },
      'prompt-injector: library load',
    )
  }

  // The library may change under the runtime (Settings edit, profile patch
  // reload). `config` is the resolved object the settings service mutates, so
  // re-reading it on every step keeps the injection consistent with the UI.
  //
  // The store is the single writable copy: a Settings edit lands in `config`,
  // an edit from the composer lands in the store, and a settings write makes the
  // two agree. This function therefore reconciles in one direction only and
  // never clears a library the store already holds.
  const readConfig = (sessionId) => {
    const live = normalizeLibrary(config?.presets)
    if (store.presets.length === 0 && live.length > 0) store.presets = live
    const selection = store.getSelectionFor(sessionId)
    return {
      enabled: config?.enabled !== false,
      position: config?.position === 'suffix' ? 'suffix' : /** @type {'prefix'} */ ('prefix'),
      template: typeof config?.template === 'string' ? config.template : resolved.template,
      separator: typeof config?.separator === 'string' ? config.separator : resolved.separator,
      defaultPresetId: typeof config?.defaultPresetId === 'string' ? config.defaultPresetId : '',
      sessionPresetId: selection.presetId,
      sessionMode: selection.mode,
      sessionKey: selection.key,
      agentPresets: Array.isArray(config?.agentPresets) ? config.agentPresets.map(String) : resolved.agentPresets,
      presets: store.presets,
    }
  }

  /**
   * Register the HTTP surface once, whenever the browser carrier exists.
   *
   * `webServer` is optional — a headless composition has no browser half to
   * serve — so this is a service wait rather than a hard `inject`: the plugin
   * must still load and inject in a profile that never mounts a web server.
   * `ensureRoutes` is idempotent, so it is safe to call it eagerly and again
   * from the service wait.
   */
  let routesDisposed
  const ensureRoutes = () => {
    if (routesDisposed !== undefined) return
    const webServer = ctx.get('webServer')
    if (webServer === undefined) return
    routesDisposed = ctx.effect(
      () => registerRoutes({ ctx, store, id: INJECTOR_ID, log }),
      'prompt-injector: http routes',
    )
    trace('http routes registered')
  }
  ensureRoutes()
  try {
    // `ctx.inject` runs the callback when every named service is available and
    // stays pending otherwise — no polling, and no cross-plugin assumptions
    // about activation order.
    ctx.inject(['webServer'], () => ensureRoutes())
    if (routesDisposed === undefined) trace('waiting for webServer')
  } catch (error) {
    log('could not subscribe to webServer; the composer picker will be unavailable', error)
  }

  // Injection seam. `next()` runs the rest of the waterfall first, so this
  // listener composes with compaction and any other pre-step policy instead of
  // shadowing it.
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    trace(`pre-step reached; decision=${decision?.kind}`)
    if (decision?.kind !== 'enter') return decision
    try {
      const session = payload?.agent?.session
      const sessionId = session?.id
      const settings = readConfig(sessionId)
      // 0.2.2 keeps the composed preset id on the durable session header; older
      // releases exposed it directly on the Session object.
      const agentPreset = session?.header?.agentPreset ?? session?.agentPreset
      if (
        settings.agentPresets.length > 0 &&
        (typeof agentPreset !== 'string' || !settings.agentPresets.includes(agentPreset))
      ) {
        trace(`pre-step skipped by the agent-preset allow-list (${String(agentPreset)})`)
        return decision
      }
      const result = applyInjection({ messages: decision.messages, config: settings })
      trace(
        `pre-step result: changed=${result.changed} preset=${String(result.preset?.id)} source=${result.source} candidates=${result.candidates}`,
      )
      if (!result.changed) return decision

      // A one-shot selection is spent the moment it has been injected: the user
      // asked for the NEXT message only, so the following send must be clean.
      // A token that won over the selection leaves it pending on purpose.
      let consumed = ''
      if (result.source === 'session' && settings.sessionMode === 'once' && settings.sessionPresetId.length > 0) {
        consumed = settings.sessionPresetId
        store.clearActive(settings.sessionKey ?? sessionId)
      }
      log(
        `injected "${result.preset?.name ?? '?'}" into turn ${String(payload?.turn)} step ${String(payload?.step)}` +
          (consumed.length > 0 ? ` (${consumed}, one-shot: selection released)` : ''),
      )
      return { ...decision, messages: result.messages }
    } catch (error) {
      log('injection failed; the message is sent unchanged', error)
      return decision
    }
  })
  trace('agent/pre-step listener installed')
}

/**
 * Re-export the token vocabulary so the browser half and tests share one
 * definition.
 */
export { TOKEN_HEAD, TOKEN_TAIL }
