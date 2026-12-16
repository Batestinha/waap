import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  allowedOperatorRuntimeHosts,
  validateOperatorRuntimeDocuments
} from "./topomare-operator-runtime.mjs";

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

function documents() {
  const configuration = {
    schemaVersion: 2,
    listenOrigin: "http://127.0.0.1:3214",
    upstreamOrigin: "http://127.0.0.1:3100",
    canonicalOrigin: "https://waap.topomare.de",
    oidcRedirectUris: ["https://waap.topomare.de/api/v1/auth/callback"],
    webOrigins: ["https://waap.topomare.de"],
    corsOrigins: ["https://waap.topomare.de"],
    sessionOrigins: ["https://waap.topomare.de"],
    readinessHost: "operator-runtime.loopback.topomare.de",
    readinessPath: "/.well-known/topomare-runtime-readiness"
  };
  const authority = {
    schemaVersion: 2,
    kind: "topomare-operator-authority",
    ownerUserId: "f2dd5762-3a40-48a9-a59b-3657dcd3c828",
    canonicalOrigin: "https://waap.topomare.de",
    sessionUrl: "http://topomare-central-api:3200/v1/integrations/operator-console/session"
  };
  const body = {
    schemaVersion: 2,
    kind: "topomare-external-runtime-release",
    component: "operator-console",
    releaseId: "operator-canonical-v2",
    sourceCommit: "a".repeat(40),
    version: "2.0.0",
    loopbackOrigin: configuration.listenOrigin,
    readinessHost: configuration.readinessHost,
    readinessPath: configuration.readinessPath,
    artifactSha256: "b".repeat(64),
    configurationSha256: "c".repeat(64),
    componentEvidence: {
      canonicalOrigin: configuration.canonicalOrigin,
      oidcRedirectUris: configuration.oidcRedirectUris,
      webOrigins: configuration.webOrigins,
      corsOrigins: configuration.corsOrigins,
      sessionOrigins: configuration.sessionOrigins,
      authorityManifestSha256: "d".repeat(64)
    },
    generatedAt: "2026-08-31T12:00:00.000Z"
  };
  return { configuration, authority, receipt: { ...body, receiptSha256: digest(body) } };
}

test("canonical-only operator release excludes every alternate host", () => {
  const { configuration, authority, receipt } = documents();
  assert.doesNotThrow(() =>
    validateOperatorRuntimeDocuments(configuration, authority, receipt));
  assert.deepEqual([...allowedOperatorRuntimeHosts(configuration)], ["waap.topomare.de"]);
});

test("canonical-only operator release rejects an alternate session origin", () => {
  const { configuration, authority, receipt } = documents();
  const invalidConfiguration = {
    ...configuration,
    sessionOrigins: [
      "https://waap.topomare.de",
      "https://wa-bot-operator-console.example.ts.net"
    ]
  };
  assert.throws(() =>
    validateOperatorRuntimeDocuments(invalidConfiguration, authority, receipt),
  /sessionOrigins/u);
});

test("canonical-only operator authority rejects a legacy private origin", () => {
  const { configuration, authority, receipt } = documents();
  assert.throws(() => validateOperatorRuntimeDocuments(configuration, {
    ...authority,
    privateOrigin: "https://wa-bot-operator-console.example.ts.net"
  }, receipt), /unexpected or missing fields/u);
});
