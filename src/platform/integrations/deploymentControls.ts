import type { ControlSchemaMetadata } from '../operatorConsole/controlCatalog/types';

/**
 * Settings of the deployment's integration that the control catalog lists as internal bootstrap entries. They are
 * listed here, not in the host's catalog, so the host names no deployment (scripts/check-neutral-host-boundary.mjs);
 * the catalog adds them as it does its own.
 */
export interface DeploymentBootstrapEnvEntry {
  key: string;
  reason: string;
  order: number;
  schema?: ControlSchemaMetadata | undefined;
  defaultValue?: unknown;
}

export const DEPLOYMENT_BOOTSTRAP_ENV: readonly DeploymentBootstrapEnvEntry[] = [
  {
    key: 'TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY',
    reason: 'The login-code sender is one of a crew\'s, on its own port behind the host\'s crew relay (which holds the attested loopback port); set together with the sender\'s port and its own release receipt.',
    order: 976.5,
    schema: { type: 'boolean' },
    defaultValue: false
  }
];
