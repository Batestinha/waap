import type { AppConfig } from '../../config/runtimeConfig';

/** Only the connection owner receives the Workspace machine credential in its host context. */
export function pluginDeploymentConfig(config: AppConfig, pluginId: string,
  dependencies?: readonly { pluginId: string }[]): AppConfig {
  if (pluginId === 'official.integration-manager' || pluginId === 'official.workspace-connector') return config;
  const { workspaceConnectorOidcClientSecret, WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE, ...publicConfig } = config;
  if (workspaceConnectorOidcClientSecret && pluginId === 'official.community-events' &&
      dependencies?.some(d => d.pluginId === 'official.workspace-connector')) {
    return { ...publicConfig, workspaceConnectorOidcClientSecret: 'calendar-service-available' };
  }
  return publicConfig;
}
