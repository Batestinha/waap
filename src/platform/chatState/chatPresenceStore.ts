import { findTransportRateLimitError } from '../transport/transportErrors';
import type { ChatPresence } from '../transport/chatStateEvents';
import { normalizeOrganizationAddress as normalizeAddress } from './chatOrganizationStore';

export const CHAT_PRESENCE_TTL_MS = 25_000;
const SUBSCRIPTION_TTL_MS = 600_000;
const MAX_ENTRIES = 10_000;

type ActivePresence = ChatPresence & { expiresAt: number };
type PresenceEntry = { value: ActivePresence; timer: ReturnType<typeof setTimeout> };

export class ChatPresenceStore {
  private readonly activity = new Map<string, PresenceEntry>();
  private readonly availability = new Map<string, PresenceEntry>();
  private readonly subscribed = new Map<string, number>();

  constructor(private readonly hint: (chatId: string) => void, private readonly now = Date.now) {}

  observe(observation: ChatPresence): void {
    const chatId = normalizeAddress(observation.chatId);
    const participant = normalizeAddress(observation.participant);
    const activity = ['typing', 'recording', 'paused'].includes(observation.kind);
    const entries = activity ? this.activity : this.availability;
    const key = JSON.stringify([chatId, participant]);
    const old = entries.get(key);
    if (old) clearTimeout(old.timer);
    entries.delete(key);
    const ttl = activity ? CHAT_PRESENCE_TTL_MS : SUBSCRIPTION_TTL_MS;
    if (observation.kind !== 'paused' && (observation.kind !== 'offline' || observation.lastSeen) && entries.size < MAX_ENTRIES) {
      const value = { ...observation, chatId, participant, expiresAt: this.now() + ttl };
      const timer = setTimeout(() => {
        entries.delete(key);
        this.hint(chatId);
      }, ttl);
      timer.unref();
      entries.set(key, { value, timer });
    }
    if (old || entries.has(key)) this.hint(chatId);
  }

  read(addresses: string[]): ActivePresence[] {
    const chats = new Set(addresses.map(normalizeAddress));
    const active = (entries: Map<string, PresenceEntry>) => [...entries.values()]
      .map(entry => entry.value).filter(value => chats.has(value.chatId) && value.expiresAt > this.now()).reverse();
    return [...active(this.activity), ...active(this.availability)];
  }

  async subscribe(addresses: string[], attempt: () => Promise<void>): Promise<void> {
    const now = this.now();
    const keys = [...new Set(addresses.map(normalizeAddress))];
    for (const [key, expiresAt] of this.subscribed) {
      if (expiresAt > now) break;
      this.subscribed.delete(key);
    }
    if (keys.some(key => this.subscribed.has(key)) || this.subscribed.size + keys.length > MAX_ENTRIES) return;
    // Reserve before awaiting the transport so simultaneous opens share the same attempt.
    const expiresAt = now + SUBSCRIPTION_TTL_MS;
    keys.forEach(key => this.subscribed.set(key, expiresAt));
    try {
      await attempt();
    } catch (error) {
      const refusal = findTransportRateLimitError(error);
      if (refusal?.providerId === 'transport-governor' && refusal.outcome === 'not_attempted') {
        for (const key of keys) {
          if (this.subscribed.get(key) === expiresAt) this.subscribed.delete(key);
        }
      }
    }
  }
}
