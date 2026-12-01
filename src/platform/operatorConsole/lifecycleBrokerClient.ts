import { randomUUID } from 'node:crypto';
import net from 'node:net';

const RELEASE_DIGEST = /^sha256:[a-f0-9]{64}$/u;
const SAFE_BINDING_ID = /^[a-z0-9][a-z0-9_.-]{0,127}$/u;
const CANONICAL_SOCKET = '/run/topomare/wabp/lifecycle.sock';
/** The standalone Compose deployment's broker sidecar (see standaloneLifecycleBroker.ts). */
export const STANDALONE_LIFECYCLE_SOCKET = '/run/wabp-lifecycle/lifecycle.sock';
const MAX_OUTPUT_BYTES = 16 * 1024;
// The JSON envelope can be larger than its decoded output when control bytes,
// quotes, or backslashes require escaping. Keep the wire response bounded
// independently without rejecting a valid maximum-sized output payload.
const MAX_RESPONSE_BYTES = 128 * 1024;

export type LifecycleBrokerAction = 'start' | 'stop' | 'restart' | 'status';

export interface LifecycleBrokerResponse {
  schemaVersion: 'topomare.wabp.lifecycle-result.v1';
  action: LifecycleBrokerAction;
  runtimeBindingId: string;
  requestId: string;
  status: 'succeeded' | 'failed';
  exitCode: number | null;
  output: string;
}

export interface LifecycleBroker {
  request(action: LifecycleBrokerAction, runtimeBindingId: string): Promise<LifecycleBrokerResponse>;
}

interface LifecycleBrokerRequest {
  schemaVersion: 'topomare.wabp.lifecycle.v1';
  action: LifecycleBrokerAction;
  runtimeBindingId: string;
  requestId: string;
  expectedReleaseDigest: string;
}

export function validateLifecycleBrokerResponse(raw: unknown, request: LifecycleBrokerRequest): LifecycleBrokerResponse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Lifecycle broker returned a non-object response.');
  }
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).sort().join(',') !== 'action,exitCode,output,requestId,runtimeBindingId,schemaVersion,status') {
    throw new Error('Lifecycle broker response has unexpected fields.');
  }
  if (
    value.schemaVersion !== 'topomare.wabp.lifecycle-result.v1'
    || value.action !== request.action
    || value.runtimeBindingId !== request.runtimeBindingId
    || value.requestId !== request.requestId
    || (value.status !== 'succeeded' && value.status !== 'failed')
    || (value.exitCode !== null && (!Number.isSafeInteger(value.exitCode) || Number(value.exitCode) < 0))
    || (value.status === 'succeeded' && value.exitCode !== 0)
    || (value.status === 'failed' && value.exitCode === 0)
    || typeof value.output !== 'string'
    || Buffer.byteLength(value.output, 'utf8') > MAX_OUTPUT_BYTES
  ) {
    throw new Error('Lifecycle broker response failed correlation or bounds validation.');
  }
  return value as unknown as LifecycleBrokerResponse;
}

export class UnixLifecycleBrokerClient implements LifecycleBroker {
  constructor(
    private readonly socketPath: string,
    private readonly releaseDigest: string,
    private readonly timeoutMs = 20 * 60 * 1000
  ) {
    if (socketPath !== CANONICAL_SOCKET && socketPath !== STANDALONE_LIFECYCLE_SOCKET) {
      throw new Error(`WABP lifecycle broker socket must be ${CANONICAL_SOCKET} or ${STANDALONE_LIFECYCLE_SOCKET}.`);
    }
    // The host broker serves one signed release; the standalone sidecar runs the image it was started with.
    if (socketPath === CANONICAL_SOCKET ? !RELEASE_DIGEST.test(releaseDigest) : releaseDigest !== '' && !RELEASE_DIGEST.test(releaseDigest)) {
      throw new Error('WABP coordinated release digest is invalid.');
    }
  }

  static fromEnvironment(env: NodeJS.ProcessEnv = process.env): UnixLifecycleBrokerClient | null {
    const socketPath = env.WABP_LIFECYCLE_BROKER_SOCKET?.trim();
    if (!socketPath) return null;
    const configuredTimeout = Number.parseInt(env.WABP_LIFECYCLE_BROKER_TIMEOUT_MS ?? '', 10);
    return new UnixLifecycleBrokerClient(
      socketPath,
      env.WABP_COORDINATED_RELEASE_DIGEST?.trim() ?? '',
      Number.isSafeInteger(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : undefined
    );
  }

  async request(action: LifecycleBrokerAction, runtimeBindingId: string): Promise<LifecycleBrokerResponse> {
    if (!['start', 'stop', 'restart', 'status'].includes(action)) {
      throw new Error('Lifecycle action is not allowlisted.');
    }
    if (!SAFE_BINDING_ID.test(runtimeBindingId)) {
      throw new Error('Runtime binding ID is unsafe for broker transport.');
    }
    const request: LifecycleBrokerRequest = {
      schemaVersion: 'topomare.wabp.lifecycle.v1',
      action,
      runtimeBindingId,
      requestId: randomUUID(),
      expectedReleaseDigest: this.releaseDigest
    };
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ path: this.socketPath });
      const chunks: Buffer[] = [];
      let length = 0;
      let settled = false;
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        callback();
      };
      const timeout = setTimeout(
        () => socket.destroy(new Error('Lifecycle broker request timed out.')),
        action === 'status' ? 3000 : this.timeoutMs
      );
      timeout.unref();
      socket.on('connect', () => socket.end(`${JSON.stringify(request)}\n`));
      socket.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > MAX_RESPONSE_BYTES) {
          socket.destroy(new Error('Lifecycle broker response envelope exceeded 128 KiB.'));
          return;
        }
        chunks.push(chunk);
      });
      socket.on('error', (error) => finish(() => reject(error)));
      socket.on('end', () => finish(() => {
        try {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          resolve(validateLifecycleBrokerResponse(JSON.parse(text), request));
        } catch (error) {
          reject(error);
        }
      }));
    });
  }
}
