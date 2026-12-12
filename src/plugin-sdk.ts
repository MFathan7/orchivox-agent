import type { PluginDefinition } from "./plugins/types";

export * from "./plugins/types";

/** Helper with full type inference for defining an Orchivox plugin. */
export function definePlugin(definition: PluginDefinition): PluginDefinition {
  return definition;
}
