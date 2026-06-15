export interface CaptchaChallenge {
  answer: string;
  expiresAt: string;
}

export function generateCaptcha(scopeId: string, userWid: string, now = new Date()): CaptchaChallenge {
  const seed = `${scopeId}:${userWid}:${Math.floor(now.getTime() / 60_000)}`;
  let hash = 0;
  for (const char of seed) {
    hash = (hash * 31 + char.charCodeAt(0)) % 10_000;
  }
  return {
    answer: String(hash).padStart(4, '0'),
    expiresAt: now.toISOString()
  };
}
