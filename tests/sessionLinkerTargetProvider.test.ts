import { describe, expect, it } from 'vitest';
import { linkerTargetIsReady } from '../src/runtime/sessionLinker/targetProvider.js';

describe('session linker target readiness', () => {
  it('completes an untargeted primary link on the first ready provider', () => {
    expect(linkerTargetIsReady(undefined, 'whatsmeow')).toBe(true);
  });

  it('keeps linking when a non-target provider becomes ready first', () => {
    expect(linkerTargetIsReady('web', 'whatsmeow')).toBe(false);
  });

  it('completes linking when the targeted provider becomes ready', () => {
    expect(linkerTargetIsReady('web', 'web')).toBe(true);
  });

  it('does not treat an unidentified ready event as the targeted provider', () => {
    expect(linkerTargetIsReady('baileys', undefined)).toBe(false);
  });
});
