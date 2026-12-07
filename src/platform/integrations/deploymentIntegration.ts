import type { FastifyInstance } from 'fastify';

/**
 * A deployment's own integration with the account runtime: services that exist only for one deployment
 * (another product's sign-in codes, its website registration, its gallery callback...), inert unless that
 * deployment configures them. The host knows them only through this interface; see deploymentIntegrations.ts.
 */
export interface DeploymentIntegration {
  id: string;
  /** Adds the integration's routes to the runtime's internal HTTP server. */
  registerRoutes?(server: FastifyInstance): void;
  /** Plugin action ids only this integration's own routes may trigger; the generic admin action route refuses them. */
  reservedActionIds?: readonly string[] | undefined;
  /**
   * Services the deployment depends on that a crew can fail over (crewRoles.ts): role name → whether this bot can
   * serve it right now. The host's crew relay asks through the runtime's crew-role endpoint.
   */
  crewRoles?: Readonly<Record<string, () => Promise<boolean>>> | undefined;
}

/** Whatever a deployment integration set up early in startup, handed back to it when it is created. */
export type DeploymentIntegrationPreparation = Record<string, unknown>;
