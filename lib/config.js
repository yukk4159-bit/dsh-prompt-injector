/**
 * Config schema for dsh-prompt-injector.
 *
 * `@deepseek-ai/schemastery` is a peer of the Harness Host composition, not a
 * dependency of this package, so the entry point resolves this module only when
 * the peer is actually available. Keeping the schema (and therefore the import)
 * in its own module is what lets a plain Node process — this project's test
 * run, or a hand-rolled composition — load the plugin without the peer.
 */

import z from '@deepseek-ai/schemastery'

/**
 * Build the Config schema. Every field carries its default here, so a profile
 * that declares no `config` block at all still gets the documented behaviour.
 * @returns {any}
 */
export function createConfigSchema() {
  return z.object({
    enabled: z.boolean().default(true).description('Inject the selected preset into outbound messages.'),
    position: z
      .union([z.const('prefix'), z.const('suffix')])
      .default('prefix')
      .description('Whether the preset lands before or after what you typed.'),
    template: z
      .string()
      .default('[{{name}}]\n{{text}}\n[/{{name}}]')
      .description('Wrapper around the preset body. {{name}} and {{text}} are substituted.'),
    separator: z.string().default('\n\n').description('Glue between the preset block and your own text.'),
    defaultPresetId: z
      .string()
      .default('')
      .description('Preset injected when a message carries no picker token. Empty disables the fallback.'),
    agentPresets: z
      .array(z.string())
      .default([])
      .description('Agent preset ids to inject for. Empty means every agent preset.'),
    libraryPath: z
      .string()
      .default('')
      .description('Optional JSON path used as a portable copy of the library.'),
    presets: z.array(z.any()).default([]).description('Preset library: id, name, text, tags, enabled.'),
  })
}
