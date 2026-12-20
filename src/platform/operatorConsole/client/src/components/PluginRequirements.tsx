import { Tag } from '#ui';
import { createContext, useContext, useMemo, type ReactElement, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  pluginRequirementReason,
  pluginRequirements,
  type PluginRequirement,
  type PluginRequirementState
} from '../../../../../../packages/plugin-sdk/src/plugin-requires';
import { withQueryParams } from '../api/client';
import { useOptionalPageData } from '../app/hooks';
import { waapsPath } from '../../../pluginNavigation';
import { pluginSettingsPath } from '../../../pluginSettingsLayout';

/**
 * Core API 0.3.103: "Needs …" marks for settings that only work with other plugins (plugin-requires.ts). The Bot Profile
 * being edited comes from the nearest RequirementScope; without one the marks show, but nothing is greyed out.
 */
export interface RequirementScopeValue {
  profileId: string;
  runtimeBindingId: string;
  refreshKey: number;
  onAuthLost: () => void;
}

export const RequirementScope = createContext<RequirementScopeValue | null>(null);

export function RequirementScopeProvider(props: RequirementScopeValue & { children: ReactNode }): ReactElement {
  const { profileId, runtimeBindingId, refreshKey, onAuthLost, children } = props;
  const value = useMemo(() => ({ profileId, runtimeBindingId, refreshKey, onAuthLost }), [profileId, runtimeBindingId, refreshKey, onAuthLost]);
  return <RequirementScope.Provider value={value}>{children}</RequirementScope.Provider>;
}

export interface RequirementCheck {
  requirements: PluginRequirement[];
  /** Why the setting is greyed out, when a required plugin is missing or off here. */
  reason?: string | undefined;
  blocked: boolean;
}

const NONE: RequirementCheck = { requirements: [], blocked: false };

/** The status of each required plugin in the Bot Profile in scope. Nothing is blocked until the states have loaded. */
export function useRequirements(requires: readonly string[] | undefined): RequirementCheck {
  const scope = useContext(RequirementScope);
  const wanted = Boolean(requires?.length && scope?.profileId);
  const states = useOptionalPageData<{ plugins: PluginRequirementState[] }>(wanted && scope
    ? withQueryParams('/api/v1/operator-console/plugin-requirements', { runtimeBindingId: scope.runtimeBindingId, profileId: scope.profileId })
    : null, scope?.refreshKey ?? 0, scope?.onAuthLost ?? (() => undefined));
  return useMemo(() => {
    if (!requires?.length) return NONE;
    if (!states.data) return { requirements: requires.map(pluginId => ({ pluginId, name: pluginId, status: 'available' as const })), blocked: false };
    const map = new Map(states.data.plugins.map(row => [row.pluginId, row]));
    const requirements = pluginRequirements(requires, map);
    const reason = pluginRequirementReason(requirements);
    return { requirements, ...(reason ? { reason } : {}), blocked: Boolean(reason) };
  }, [requires, states.data]);
}

/** The "Needs …" tags; a required plugin that is missing or off here is drawn as a warning. */
export function RequiresTags(props: { check: RequirementCheck }): ReactElement | null {
  if (!props.check.requirements.length) return null;
  return <span className="requires-tags">
    {props.check.requirements.map(row => <Tag key={row.pluginId} color={row.status === 'available' ? 'default' : 'gold'}
      title={row.status === 'off' ? `${row.name} is turned off in this Bot Profile` : row.status === 'missing' ? `${row.name} is not installed` : undefined}>
      Needs {row.name}
    </Tag>)}
  </span>;
}

/** One line saying why, with a link to turn each plugin on in this Bot Profile (or to find a missing one). */
export function RequiresReason(props: { check: RequirementCheck }): ReactElement | null {
  const scope = useContext(RequirementScope);
  if (!props.check.reason) return null;
  const unmet = props.check.requirements.filter(row => row.status !== 'available');
  return <p className="requires-reason" role="note">
    {props.check.reason}{' '}
    {unmet.map((row, index) => <span key={row.pluginId}>
      {index > 0 && ' · '}
      {row.status === 'off' && scope
        ? <Link to={withQueryParams(pluginSettingsPath(row.pluginId), { runtimeBindingId: scope.runtimeBindingId, profileId: scope.profileId })}>Turn on {row.name}</Link>
        : <Link to={withQueryParams(waapsPath, { plugin: row.pluginId })}>Find {row.name}</Link>}
    </span>)}
  </p>;
}

/**
 * Wraps a setting that needs other plugins: the tags always, and while one is missing or off here the setting is drawn
 * greyed out and cannot be used (its saved value is kept), with the reason underneath.
 */
export function RequiresGate(props: { requires: readonly string[] | undefined; children: ReactNode; tags?: 'above' | 'none' }): ReactElement {
  const check = useRequirements(props.requires);
  if (!check.requirements.length) return <>{props.children}</>;
  return <div className="requires-gate" data-blocked={check.blocked ? 'true' : undefined}>
    {props.tags !== 'none' && <RequiresTags check={check} />}
    <div className="requires-body" {...(check.blocked ? { inert: true, 'aria-disabled': true } : {})}>{props.children}</div>
    <RequiresReason check={check} />
  </div>;
}
