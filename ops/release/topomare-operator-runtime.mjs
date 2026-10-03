#!/usr/bin/env node

import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync
} from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const MAXIMUM_FILE_BYTES = 64_000_000;
const SHA256 = /^[a-f0-9]{64}$/u;
const COMMIT = /^[a-f0-9]{40}$/u;
const RELEASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/u;
const SEMVER = /^[1-9][0-9]*\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/u;
const CANONICAL_ORIGIN = "https://wabp.topomare.de";
const CANONICAL_REDIRECT_URI = `${CANONICAL_ORIGIN}/api/v1/auth/callback`;
const SESSION_URL =
  "http://topomare-central-api:3200/v1/integrations/operator-console/session";
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
]);

function invariant(condition, message) {
  if (!condition) throw new Error(message);
}

function exactKeys(value, expected, label) {
  invariant(value !== null && typeof value === "object" && !Array.isArray(value),
    `${label} must be an object`);
  invariant(JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...expected].sort()),
    `${label} has unexpected or missing fields`);
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, sortValue(entry)]));
  }
  return value;
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(sortValue(value))).digest("hex");
}

function exactRawHeader(request, expectedName) {
  const values = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === expectedName) {
      values.push(request.rawHeaders[index + 1]);
    }
  }
  invariant(values.length === 1 && typeof values[0] === "string" && values[0].length > 0,
    `request must contain exactly one ${expectedName} header`);
  return values[0];
}

function stableRead(filename, expectedMode, label) {
  const descriptor = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(descriptor, { bigint: true });
    invariant(before.isFile() && before.nlink === 1n && before.uid === 0n &&
      before.gid === BigInt(process.getgid()) &&
      Number(before.mode & 0o777n) === expectedMode &&
      before.size > 0n && before.size <= BigInt(MAXIMUM_FILE_BYTES),
    `${label} metadata is invalid`);
    const bytes = readFileSync(descriptor);
    const after = fstatSync(descriptor, { bigint: true });
    invariant(before.dev === after.dev && before.ino === after.ino &&
      before.size === after.size && before.mtimeNs === after.mtimeNs &&
      before.ctimeNs === after.ctimeNs, `${label} changed while it was read`);
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

function json(bytes, label) {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

function exactStringList(value, expected, label) {
  invariant(Array.isArray(value) &&
    JSON.stringify(value) === JSON.stringify(expected), `${label} is invalid`);
}

export function validateOperatorRuntimeDocuments(configuration, authority, receipt) {
  const v2 = configuration?.schemaVersion === 2;
  exactKeys(configuration, v2 ? [
    "schemaVersion", "listenOrigin", "upstreamOrigin", "canonicalOrigin",
    "oidcRedirectUris", "webOrigins", "corsOrigins", "sessionOrigins",
    "readinessHost", "readinessPath"
  ] : [
    "schemaVersion", "listenOrigin", "upstreamOrigin", "canonicalOrigin",
    "privateOrigin", "readinessHost", "readinessPath"
  ], "operator configuration");
  invariant((configuration.schemaVersion === 1 || v2) &&
    configuration.listenOrigin === "http://127.0.0.1:3214" &&
    configuration.upstreamOrigin === "http://127.0.0.1:3100" &&
    configuration.canonicalOrigin === CANONICAL_ORIGIN &&
    configuration.readinessHost === "operator-runtime.loopback.topomare.de" &&
    configuration.readinessPath === "/.well-known/topomare-runtime-readiness",
  "operator configuration contract is invalid");
  if (v2) {
    exactStringList(configuration.oidcRedirectUris, [CANONICAL_REDIRECT_URI],
      "operator OIDC redirect URI set");
    for (const key of ["webOrigins", "corsOrigins", "sessionOrigins"]) {
      exactStringList(configuration[key], [CANONICAL_ORIGIN], `operator ${key}`);
    }
  } else {
    invariant(/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net$/u
      .test(configuration.privateOrigin), "operator private origin is invalid");
  }

  exactKeys(authority, v2 ? [
    "schemaVersion", "kind", "ownerUserId", "canonicalOrigin", "sessionUrl"
  ] : [
    "schemaVersion", "kind", "ownerUserId", "canonicalOrigin", "privateOrigin",
    "sessionUrl"
  ], "operator authority");
  invariant(authority.schemaVersion === configuration.schemaVersion &&
    authority.kind === "topomare-operator-authority" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
      .test(authority.ownerUserId) &&
    authority.canonicalOrigin === configuration.canonicalOrigin &&
    authority.sessionUrl === SESSION_URL &&
    (v2 || authority.privateOrigin === configuration.privateOrigin),
  "operator authority contract is invalid");

  exactKeys(receipt, [
    "schemaVersion", "kind", "component", "releaseId", "sourceCommit", "version",
    "loopbackOrigin", "readinessHost", "readinessPath", "artifactSha256",
    "configurationSha256", "componentEvidence", "generatedAt", "receiptSha256"
  ], "operator receipt");
  exactKeys(receipt.componentEvidence, v2 ? [
    "canonicalOrigin", "oidcRedirectUris", "webOrigins", "corsOrigins",
    "sessionOrigins", "authorityManifestSha256"
  ] : [
    "canonicalOrigin", "privateOrigin", "authorityManifestSha256"
  ], "operator receipt evidence");
  const { receiptSha256, ...receiptBody } = receipt;
  invariant(receipt.schemaVersion === configuration.schemaVersion &&
    receipt.kind === "topomare-external-runtime-release" &&
    receipt.component === "operator-console" &&
    RELEASE_ID.test(receipt.releaseId) &&
    COMMIT.test(receipt.sourceCommit) &&
    SEMVER.test(receipt.version) &&
    new Date(receipt.generatedAt).toISOString() === receipt.generatedAt &&
    receipt.loopbackOrigin === configuration.listenOrigin &&
    receipt.readinessHost === configuration.readinessHost &&
    receipt.readinessPath === configuration.readinessPath &&
    receipt.componentEvidence.canonicalOrigin === configuration.canonicalOrigin &&
    SHA256.test(receipt.artifactSha256) && !/^0{64}$/u.test(receipt.artifactSha256) &&
    SHA256.test(receipt.configurationSha256) &&
    !/^0{64}$/u.test(receipt.configurationSha256) &&
    SHA256.test(receipt.componentEvidence.authorityManifestSha256) &&
    !/^0{64}$/u.test(receipt.componentEvidence.authorityManifestSha256) &&
    SHA256.test(receiptSha256) && receiptSha256 === digest(receiptBody),
  "operator receipt contract is invalid");
  if (v2) {
    for (const key of ["oidcRedirectUris", "webOrigins", "corsOrigins", "sessionOrigins"]) {
      invariant(JSON.stringify(receipt.componentEvidence[key]) ===
        JSON.stringify(configuration[key]), `operator receipt ${key} differs from configuration`);
    }
  } else {
    invariant(receipt.componentEvidence.privateOrigin === configuration.privateOrigin,
      "operator receipt private origin differs from configuration");
  }
}

export function allowedOperatorRuntimeHosts(configuration) {
  return new Set([
    new URL(configuration.canonicalOrigin).host,
    ...(configuration.schemaVersion === 1
      ? [new URL(configuration.privateOrigin).host]
      : [])
  ]);
}

function loadReleaseBinding() {
  const executable = realpathSync(process.argv[1]);
  const releaseDirectory = dirname(executable);
  const files = {
    executable,
    configuration: join(releaseDirectory, "runtime.json"),
    authority: join(releaseDirectory, "authority.json"),
    receipt: join(releaseDirectory, "runtime-receipt.json")
  };
  const executableBytes = stableRead(files.executable, 0o550, "operator executable");
  const configurationBytes = stableRead(files.configuration, 0o440,
    "operator configuration");
  const authorityBytes = stableRead(files.authority, 0o440, "operator authority");
  const receiptBytes = stableRead(files.receipt, 0o440, "operator receipt");
  const configuration = json(configurationBytes, "operator configuration");
  const authority = json(authorityBytes, "operator authority");
  const receipt = json(receiptBytes, "operator receipt");

  validateOperatorRuntimeDocuments(configuration, authority, receipt);
  invariant(
    receipt.artifactSha256 === createHash("sha256").update(executableBytes).digest("hex") &&
    receipt.configurationSha256 ===
      createHash("sha256").update(configurationBytes).digest("hex") &&
    receipt.componentEvidence.authorityManifestSha256 ===
      createHash("sha256").update(authorityBytes).digest("hex"),
  "operator receipt does not bind the installed release");

  return Object.freeze({ configuration, receipt });
}

function responseHeaders(headers) {
  const output = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP_HEADERS.has(name.toLowerCase()) && value !== undefined) output[name] = value;
  }
  return output;
}

function readinessResponse(binding) {
  return {
    schemaVersion: 1,
    kind: "topomare-external-runtime-readiness",
    component: "operator-console",
    releaseReceiptSha256: binding.receipt.receiptSha256,
    artifactSha256: binding.receipt.artifactSha256,
    configurationSha256: binding.receipt.configurationSha256,
    componentEvidenceSha256: digest(binding.receipt.componentEvidence)
  };
}

function probeUpstream(origin) {
  return new Promise((resolve, reject) => {
    const target = new URL("/health", origin);
    const request = http.request(target, {
      method: "GET",
      headers: { host: target.host, accept: "application/json" },
      timeout: 3_000
    }, (response) => {
      let source = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        source += chunk;
        if (source.length > 4_096) request.destroy(new Error("health response too large"));
      });
      response.on("end", () => {
        try {
          const body = JSON.parse(source);
          invariant(response.statusCode === 200 && body?.ok === true &&
            body?.service === "operator-console", "operator console health is invalid");
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on("timeout", () => request.destroy(new Error("operator console health timed out")));
    request.on("error", reject);
    request.end();
  });
}

export function startOperatorRuntime() {
  const server = http.createServer(async (request, response) => {
  try {
    const binding = loadReleaseBinding();
    const host = exactRawHeader(request, "host");
    invariant(typeof request.url === "string" && request.url.startsWith("/") &&
      !request.url.startsWith("//"), "request target must use origin form");
    const url = new URL(request.url ?? "/", binding.configuration.listenOrigin);
    if (host === binding.configuration.readinessHost && request.method === "GET" &&
        url.pathname === binding.configuration.readinessPath && !url.search) {
      await probeUpstream(binding.configuration.upstreamOrigin);
      response.writeHead(200, {
        "cache-control": "no-store",
        "content-type": "application/json; charset=utf-8"
      });
      response.end(`${JSON.stringify(readinessResponse(binding))}\n`);
      return;
    }
    const allowedHosts = allowedOperatorRuntimeHosts(binding.configuration);
    if (!allowedHosts.has(host)) {
      response.writeHead(404, { "cache-control": "no-store" });
      response.end();
      return;
    }
    const upstream = new URL(binding.configuration.upstreamOrigin);
    const headers = responseHeaders(request.headers);
    headers.host = host;
    const proxy = http.request({
      hostname: upstream.hostname,
      port: upstream.port,
      method: request.method,
      path: request.url,
      headers,
      timeout: 15_000
    }, (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode ?? 502,
        responseHeaders(upstreamResponse.headers));
      upstreamResponse.pipe(response);
    });
    proxy.on("timeout", () => proxy.destroy(new Error("operator console upstream timed out")));
    proxy.on("error", () => {
      if (!response.headersSent) response.writeHead(502, { "cache-control": "no-store" });
      response.end();
    });
    request.pipe(proxy);
  } catch {
    response.writeHead(503, { "cache-control": "no-store" });
    response.end();
  }
});

  server.requestTimeout = 20_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.listen(3214, "127.0.0.1");
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startOperatorRuntime();
}
