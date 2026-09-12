export interface PluginRateLimitDimension {
  key: string;
  limit: number;
}

export interface PluginRateLimitAdmissionInput {
  idempotencyKey: string;
  idempotencyTtlMilliseconds: number;
  windowSeconds: number;
  dimensions: PluginRateLimitDimension[];
}

export type PluginRateLimitAdmissionResult = 'allowed' | 'rejected';

export interface PluginEphemeralStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown, ttlSeconds?: number | undefined): Promise<void>;
  setIfAbsent(key: string, value: unknown, ttlMilliseconds: number): Promise<boolean>;
  delete(key: string): Promise<number>;
  increment(key: string, ttlSeconds?: number | undefined): Promise<number>;
  admitRateLimit(input: PluginRateLimitAdmissionInput): Promise<PluginRateLimitAdmissionResult>;
}

