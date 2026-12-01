import type { AppConfig } from '../../config/runtimeConfig';
import { HOST_CONTRACTS } from '../hostContracts';

/**
 * Only the workspace-registration owner receives the Workspace machine credential in its host context: a plugin that
 * declares host.workspace-registration.v1, or (until the plugins declare it) one of the two that always owned it.
 * A plugin that depends on the connector learns only that the calendar service is available.
 */
const LEGACY_REGISTRATION_OWNERS = new Set(['official.integration-manager', 'official.workspace-connector']);

export function pluginDeploymentConfig(config: AppConfig, pluginId: string, manifest?: {
  dependencies?: readonly { pluginId: string }[] | undefined;
  hostContracts?: readonly { contract: string }[] | undefined;
} | undefined): AppConfig {
  const ownsRegistration = manifest?.hostContracts?.some((entry) => entry.contract === HOST_CONTRACTS.workspaceRegistration)
    || LEGACY_REGISTRATION_OWNERS.has(pluginId);
  if (ownsRegistration) return config;
  const { workspaceConnectorOidcClientSecret, WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE, ...publicConfig } = config;
  if (workspaceConnectorOidcClientSecret && manifest?.dependencies?.some(d => d.pluginId === 'official.workspace-connector')) {
    return { ...publicConfig, workspaceConnectorOidcClientSecret: 'calendar-service-available' };
  }
  return publicConfig;
}
