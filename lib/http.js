/**
 * The plugin's HTTP surface.
 *
 * The browser half uses it to read the preset library and to save edits. The
 * route is mounted on the composed Host Web server, so it inherits that
 * server's browser-trust fence and authentication — nothing here is reachable
 * without the token the GUI itself needs.
 */

import { MAX_PRESET_TEXT_LENGTH, collectTags, normalizePreset } from './core.js'

/** Largest request body the save endpoint accepts. */
export const MAX_BODY_BYTES = 1024 * 1024

/**
 * @typedef {import('./core.js').Preset} Preset
 */

/**
 * One route path per plugin instance, so two instances never collide.
 * @param {string} id - plugin entry id
 * @returns {{ library: string; preset: string; selection: string }}
 */
export function routesFor(id) {
  const slug = String(id).replace(/[^a-zA-Z0-9._-]+/g, '-') || 'default'
  return {
    library: `/prompt-injector/${slug}/library`,
    preset: `/prompt-injector/${slug}/preset`,
    selection: `/prompt-injector/${slug}/selection`,
  }
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

/**
 * Read a bounded JSON body.
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<unknown>}
 */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`)
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim().length === 0) return undefined
  return JSON.parse(text)
}

/**
 * Register the plugin's routes.
 * @param {object} options
 * @param {import('@deepseek-ai/cordis').Context} options.ctx
 * @param {import('./store.js').PresetStore} options.store
 * @param {string} options.id
 * @param {(event: string, detail?: unknown) => void} [options.log]
 * @returns {() => void} disposer
 */
export function registerRoutes({ ctx, store, id, log }) {
  const webServer = ctx.get('webServer')
  if (webServer === undefined) {
    log?.('no web server is mounted; the composer picker will not be reachable')
    return () => {}
  }
  const routes = routesFor(id)

  const libraryView = () => ({
    id,
    revision: String(store.presets.length) + ':' + store.presets.map((preset) => preset.id).join(','),
    presets: store.presets,
    tags: collectTags(store.presets),
    selections: store.activeSelections(),
  })

  const libraryDisposer = webServer.register({
    kind: 'exact',
    path: routes.library,
    handler: async (req, res) => {
      try {
        if (req.method === 'GET' || req.method === 'HEAD') {
          sendJson(res, 200, libraryView())
          return
        }
        if (req.method !== 'PUT' && req.method !== 'POST') {
          sendJson(res, 405, { error: 'method-not-allowed' })
          return
        }
        const body = await readJsonBody(req)
        const raw = body !== null && typeof body === 'object' && Array.isArray(body.presets) ? body.presets : body
        if (!Array.isArray(raw)) {
          sendJson(res, 400, { error: 'expected a preset array or {"presets": [...]}' })
          return
        }
        if (raw.length > 500) {
          sendJson(res, 400, { error: 'a library may hold at most 500 presets' })
          return
        }
        await store.replace(raw)
        sendJson(res, 200, libraryView())
      } catch (error) {
        log?.(`library route failed: ${String(error)}`)
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
      }
    },
  })

  const presetDisposer = webServer.register({
    kind: 'exact',
    path: routes.preset,
    handler: async (req, res) => {
      try {
        if (req.method === 'DELETE') {
          const url = new URL(req.url ?? '/', 'http://localhost')
          const target = url.searchParams.get('id') ?? ''
          const removed = await store.remove(target)
          sendJson(res, removed ? 200 : 404, { removed, ...libraryView() })
          return
        }
        if (req.method !== 'PUT' && req.method !== 'POST') {
          sendJson(res, 405, { error: 'method-not-allowed' })
          return
        }
        const body = await readJsonBody(req)
        if (body === null || typeof body !== 'object') {
          sendJson(res, 400, { error: 'expected a preset object' })
          return
        }
        const candidate = normalizePreset(body, store.presets.length)
        if (candidate.text.length > MAX_PRESET_TEXT_LENGTH) {
          sendJson(res, 400, { error: 'preset text is too long' })
          return
        }
        const saved = await store.upsert(body)
        sendJson(res, 200, { saved, ...libraryView() })
      } catch (error) {
        log?.(`preset route failed: ${String(error)}`)
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
      }
    },
  })

  const selectionDisposer = webServer.register({
    kind: 'exact',
    path: routes.selection,
    handler: async (req, res) => {
      try {
        if (req.method === 'GET' || req.method === 'HEAD') {
          sendJson(res, 200, { selections: store.activeSelections() })
          return
        }
        if (req.method !== 'PUT' && req.method !== 'POST') {
          sendJson(res, 405, { error: 'method-not-allowed' })
          return
        }
        const body = await readJsonBody(req)
        if (body === null || typeof body !== 'object') {
          sendJson(res, 400, { error: 'expected {"sessionId": string, "presetId": string, "mode"?: "once" | "sticky"}' })
          return
        }
        const applied = store.setActive(body.sessionId, body.presetId ?? '', body.mode)
        log?.(
          applied.presetId.length > 0
            ? `session ${applied.sessionId} picked preset "${applied.presetId}" (${
                applied.mode === 'sticky' ? 'every turn' : 'next message only'
              })`
            : `session ${applied.sessionId} cleared its preset`,
        )
        sendJson(res, 200, { applied, selections: store.activeSelections() })
      } catch (error) {
        log?.(`selection route failed: ${String(error)}`)
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
      }
    },
  })

  return () => {
    selectionDisposer()
    presetDisposer()
    libraryDisposer()
  }
}
