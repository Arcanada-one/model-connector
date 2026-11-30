"use strict";

// Loaded only for the credential-bearing SDK publish. pnpm and npm can
// preserve Authorization on some redirects, so guard each HTTP request.
const http = require("node:http");
const https = require("node:https");

const registryHost = "registry.npmjs.org";

function requireRegistry(request, protocol) {
  return function (target, options) {
    const url = typeof target === "string" || target instanceof URL
      ? new URL(target)
      : null;
    const settings = (url ? options : target) ?? {};
    const scheme = settings.protocol ?? url?.protocol ?? protocol;
    const hostname = settings.hostname ?? settings.host ?? url?.hostname;
    const port = settings.port || url?.port || "443";
    const path = settings.path ?? url?.pathname ?? "/";

    if (
      scheme !== "https:" || hostname !== registryHost || String(port) !== "443" ||
      settings.socketPath || !path.startsWith("/") || path.startsWith("//")
    ) {
      throw new Error("SDK publishing is restricted to the canonical npm registry origin.");
    }
    return request.apply(this, arguments);
  };
}

for (const [module, protocol] of [[http, "http:"], [https, "https:"]]) {
  module.request = requireRegistry(module.request, protocol);
  module.get = requireRegistry(module.get, protocol);
}
