import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * The page code that runs the private probes, as the source of one function. WhatsApp Web renames
 * its modules often, so this code can be released on its own as a signed bundle: the release
 * controller verifies the signature and writes the bundle to `PRIVATE_PROBE_BUNDLE_KEY`, and every
 * process that runs probes picks it up within a minute, with no restart.
 */
export interface PrivateProbeRunner {
  source: string;
  /** sha256 of `source`. */
  sha256: string;
  /** `built-in`, or the WABP commit a bundle was built from. */
  revision: string;
}

/** The request and result shapes between the host and the page code. A bundle names the one it implements. */
export const PRIVATE_PROBE_INTERFACE = 1;
export const PRIVATE_PROBE_BUNDLE_KEY = 'privateProbes.bundle.v1';
export const PRIVATE_PROBE_BUNDLE_SCHEMA = 'wabp.private-probe-bundle.v1';
export const BUILT_IN_REVISION = 'built-in';
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

export const privateProbeBundleSchema = z.object({
  schemaVersion: z.literal(PRIVATE_PROBE_BUNDLE_SCHEMA),
  interface: z.number().int().positive(),
  revision: z.string().regex(/^[0-9a-f]{40}$/),
  /** The built-in runner this bundle was qualified against. */
  replaces: sha256Schema,
  probes: z.array(z.string().regex(/^[a-zA-Z0-9.]+$/).max(100)).max(500),
  sha256: sha256Schema,
  source: z.string().min(1).max(MAX_SOURCE_BYTES)
}).passthrough();
export type PrivateProbeBundle = z.infer<typeof privateProbeBundleSchema>;

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function privateProbeRunner(source: string, revision = BUILT_IN_REVISION): PrivateProbeRunner {
  return { source, sha256: sha256Hex(source), revision };
}

/** A runner handed over the viewer protocol: its hash must name its source. */
export function receivedPrivateProbeRunner(value: { source: string; sha256: string; revision: string }): PrivateProbeRunner {
  if (sha256Hex(value.source) !== value.sha256) throw new Error('Private-probe code does not match its hash.');
  return { source: value.source, sha256: value.sha256, revision: value.revision };
}

/**
 * A released bundle replaces the built-in page code only when it fits this host exactly: the same interface, every
 * probe this host knows, and qualified against this host's built-in code. A core release that changes the built-in
 * code therefore sets an older bundle aside by itself.
 */
export function acceptPrivateProbeBundle(
  value: unknown,
  builtIn: PrivateProbeRunner,
  probeIds: readonly string[]
): { runner: PrivateProbeRunner } | { rejected: string } {
  const parsed = privateProbeBundleSchema.safeParse(value);
  if (!parsed.success) return { rejected: 'The private-probe bundle is malformed.' };
  const bundle = parsed.data;
  if (bundle.interface !== PRIVATE_PROBE_INTERFACE) {
    return { rejected: `The private-probe bundle implements interface ${bundle.interface}; this host speaks ${PRIVATE_PROBE_INTERFACE}.` };
  }
  if (sha256Hex(bundle.source) !== bundle.sha256) return { rejected: 'The private-probe bundle does not match its hash.' };
  if (bundle.replaces !== builtIn.sha256) {
    return { rejected: 'The private-probe bundle was qualified against other built-in probe code; the built-in code runs.' };
  }
  const offered = new Set(bundle.probes);
  const missing = probeIds.filter(id => !offered.has(id));
  if (missing.length) return { rejected: 'The private-probe bundle lacks probes this host uses: ' + missing.slice(0, 5).join(', ') + '.' };
  if (!/^(?:async\s+)?function\s+runPrivateProbeInPage\s*\(/.test(bundle.source)) {
    return { rejected: 'The private-probe bundle is not the page runner.' };
  }
  return { runner: { source: bundle.source, sha256: bundle.sha256, revision: bundle.revision } };
}
