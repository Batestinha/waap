import { domainMatches } from '../shared';
import type { ModerationConfig } from './config';

export type ModerationViolationSource = 'link' | 'phrase' | 'media' | 'flood';

export interface ModerationViolation {
  source: ModerationViolationSource;
  reason: string;
  policy: string;
}

interface ModerationMessageInput {
  body: string;
  links: Array<{ hostname?: string | undefined; raw: string }>;
  type: string;
  hasMedia: boolean;
  mediaMimeType?: string | undefined;
}

export function evaluateMessageRules(config: ModerationConfig, message: ModerationMessageInput): ModerationViolation[] {
  return [
    ...evaluateTextRules(config, message.body, message.links.map((link) => link.hostname ?? link.raw)),
    ...evaluateMediaRules(config, message)
  ];
}

export function evaluateTextRules(
  config: ModerationConfig,
  body: string,
  hostnames: string[] = []
): ModerationViolation[] {
  const violations: ModerationViolation[] = [];
  if (config.linkPolicy !== 'off') {
    const blockedHosts = hostnames.filter((hostname) => isBlockedLink(config, hostname));
    if (blockedHosts.length > 0) {
      violations.push({
        source: 'link',
        reason: `Blocked link domain: ${blockedHosts[0]}`,
        policy: config.linkPolicy
      });
    }
  }
  if (config.bannedPhrasePolicy !== 'off' && config.bannedPhrases.length > 0) {
    const normalized = body.toLowerCase();
    const phrase = config.bannedPhrases.find((candidate) => normalized.includes(candidate.toLowerCase()));
    if (phrase) {
      violations.push({
        source: 'phrase',
        reason: `Banned phrase matched: ${phrase}`,
        policy: config.bannedPhrasePolicy
      });
    }
  }
  return violations;
}

function evaluateMediaRules(config: ModerationConfig, message: ModerationMessageInput): ModerationViolation[] {
  if (config.mediaPolicy === 'allow') {
    return [];
  }
  const isSticker = message.type.toLowerCase() === 'sticker' || message.mediaMimeType === 'image/webp';
  const blocked =
    config.mediaPolicy === 'block-all-media'
      ? message.hasMedia
      : isSticker;
  return blocked
    ? [{
        source: 'media',
        reason: config.mediaPolicy === 'block-all-media' ? 'Media messages are blocked' : 'Stickers are blocked',
        policy: config.mediaViolationPolicy
      }]
    : [];
}

function isBlockedLink(config: ModerationConfig, hostname: string): boolean {
  if (config.allowedDomains.some((domain) => domainMatches(hostname, domain))) {
    return false;
  }
  if (config.blockedDomains.length > 0) {
    return config.blockedDomains.some((domain) => domainMatches(hostname, domain));
  }
  return true;
}
