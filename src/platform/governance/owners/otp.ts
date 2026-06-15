import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

export function generateOtpCode(): string {
  return String(randomInt(0, 1_000_000_000)).padStart(9, '0');
}

export function isOtpCode(input: string): boolean {
  return /^\d{9}$/.test(input.trim());
}

export function hashOtpCode(code: string, secret: string): string {
  return createHmac('sha256', secret).update(code).digest('hex');
}

export function otpHashMatches(hashA: string, hashB: string): boolean {
  const bufferA = Buffer.from(hashA, 'hex');
  const bufferB = Buffer.from(hashB, 'hex');
  return bufferA.length === bufferB.length && timingSafeEqual(bufferA, bufferB);
}
