import type { DefaultRole } from './permissions';

export const ROLE_LEVELS: Record<DefaultRole, number> = {
  subowner: 100,
  scope_admin: 80,
  group_sudoer: 70,
  moderator: 60,
  event_manager: 50,
  gallery_curator: 50,
  poll_manager: 50,
  trusted_member: 30,
  member: 20,
  guest: 10
};

export function highestRoleLevel(roleNames: string[], isSubowner = false): number {
  const levels = roleNames.map((roleName) => ROLE_LEVELS[roleName as DefaultRole] ?? 0);
  if (isSubowner) {
    levels.push(ROLE_LEVELS.subowner);
  }
  return levels.length > 0 ? Math.max(...levels) : ROLE_LEVELS.guest;
}

export function canActorTarget(input: {
  actorRoles: string[];
  targetRoles: string[];
  actorIsSubowner?: boolean | undefined;
  targetIsSubowner?: boolean | undefined;
}): boolean {
  if (input.actorIsSubowner) {
    return true;
  }
  const actorLevel = highestRoleLevel(input.actorRoles, input.actorIsSubowner);
  const targetLevel = highestRoleLevel(input.targetRoles, input.targetIsSubowner);
  return actorLevel > targetLevel;
}
