import type { RuntimeConfig } from "@imageshow/shared/browser";
import { trustedOriginSources } from "./trusted-origins.ts";

type EmbedAncestorConfig = Pick<RuntimeConfig, "site" | "embed">;

export function effectiveEmbedAncestorSources(config: EmbedAncestorConfig) {
  if (!config.embed.enabled) return [];
  return trustedOriginSources(config);
}
