export function linkerTargetIsReady(
  targetProviderId: string | undefined,
  readyProviderId: string | undefined
): boolean {
  return !targetProviderId || targetProviderId === readyProviderId;
}
