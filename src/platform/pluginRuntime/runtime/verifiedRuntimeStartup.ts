/**
 * Orders account-bound plugin startup behind authoritative provider identity
 * verification. A missing identity leaves startup deferred; a verification
 * failure propagates without invoking any plugin-owned data maintenance.
 */
export async function runPluginRuntimeStartupAfterIdentityVerification<TIdentity>(input: {
  verifyIdentity: () => Promise<TIdentity | undefined>;
  initializeVerifiedRuntime: () => Promise<void>;
}): Promise<TIdentity | undefined> {
  const identity = await input.verifyIdentity();
  if (identity === undefined) {
    return undefined;
  }
  await input.initializeVerifiedRuntime();
  return identity;
}
