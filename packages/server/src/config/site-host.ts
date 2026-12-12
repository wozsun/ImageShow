import type { RuntimeConfig } from "@imageshow/shared/browser";
import { configuredSiteDomains, hasExplicitSiteDomain, matchesSiteHost } from "../core/url-validation.ts";
import { getRuntimeConfig } from "./runtime-config-store.ts";

export function isAllowedSiteHost(hostHeader: string) {
  const site = getRuntimeConfig().site;
  if (!hasExplicitSiteDomain(site.domain)) return matchesSiteHost(hostHeader, "");
  return configuredSiteDomains(site).some((domain) => matchesSiteHost(hostHeader, domain));
}

export function staticResourceBaseUrl(config: RuntimeConfig) {
  return config.site.assets_base_url || "/assets";
}
