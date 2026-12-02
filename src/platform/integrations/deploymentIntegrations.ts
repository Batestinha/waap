import type { DeploymentIntegration, DeploymentIntegrationPreparation } from './deploymentIntegration';
import { topomareBindingRoles } from './topomareDeployment/hostRoles';
import {
  createTopomareDeployment,
  prepareTopomareDeployment,
  type TopomareCreateInput,
  type TopomarePrepareInput
} from './topomareDeployment/runtime';

/**
 * The deployment integrations bundled with WABP, the single place the account runtime reaches them from.
 * Today: the Topomare deployment's (inert unless its settings are configured).
 */
/** Platform roles a bot holds for the deployment, from its runtime settings (see topomareDeployment/hostRoles.ts). */
export interface DeploymentBindingRoles {
  /** The bot sends the deployment's sign-in codes. */
  sendsLoginCodes: boolean;
  /** The bot sends sign-in codes or provisions registrations for the deployment. */
  registrationSender: boolean;
  /** Scopes the bot's members' archive website (the deployment's) serves. */
  chatArchiveScopeIds: string[];
}

export function deploymentBindingRoles(settings: Record<string, unknown>): DeploymentBindingRoles {
  const value = (key: string) => {
    const raw = settings[key];
    return typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean'
      ? String(raw).trim().replace(/^"(.*)"$/, '$1') : '';
  };
  return topomareBindingRoles(value);
}

export type DeploymentPrepareInput = TopomarePrepareInput;
export type DeploymentCreateInput = TopomareCreateInput;

export async function prepareDeploymentIntegrations(input: DeploymentPrepareInput): Promise<Record<string, DeploymentIntegrationPreparation>> {
  return { topomare: await prepareTopomareDeployment(input) };
}

export async function createDeploymentIntegrations(
  prepared: Record<string, DeploymentIntegrationPreparation>,
  input: DeploymentCreateInput
): Promise<DeploymentIntegration[]> {
  return [await createTopomareDeployment(prepared.topomare ?? {}, input)];
}
