type Row = Record<string, unknown>;
function record(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function each(value: unknown, visit: (row: Row) => void) {
  if (Array.isArray(value)) for (const item of value) if (record(item)) visit(item);
}
function rename(row: Row, old: string, key: string) {
  if (Object.hasOwn(row, old) && !Object.hasOwn(row, key)) {
    row[key] = row[old];
    delete row[old];
  }
}
function binding(row: Row) {
  rename(row, 'scope', 'binding');
  if (row.binding === 'scope') row.binding = 'unit';
  if (row.binding === 'actor-scope') row.binding = 'actor-unit';
}

/** Published WAAPS listings are immutable. Decode only the host-owned fields
 * of pre-0.4 records. The package parser and installation floor stay strict. */
export function historicalListing(input: unknown): unknown {
  if (!record(input) || (input.sdkVersion !== undefined &&
      !(typeof input.sdkVersion === 'string' && /^0\.[0-3]\.\d+$/.test(input.sdkVersion)))) return input;
  const row = structuredClone(input);
  if (Array.isArray(row.eventSubscriptions)) row.eventSubscriptions = row.eventSubscriptions.map(event =>
    event === 'group.scope.covered' ? 'group.unit.covered' : event === 'scope.transferred' ? 'unit.transferred' : event);
  rename(row, 'scopeClock', 'unitClock');
  if (record(row.configuration)) rename(row.configuration, 'scopeEnabledOperationId', 'profileEnabledOperationId');
  for (const field of ['externalActions', 'databases', 'memberSubscriptions']) each(row[field], binding);
  if (record(row.cancellation)) each(row.cancellation.workflows, binding);
  each(row.operationPermissions, permission => {
    rename(permission, 'requiresScopeMembership', 'requiresUnitMembership');
    rename(permission, 'allowScopeMembersConfigPath', 'allowUnitMembersConfigPath');
    if (permission.defaultAccess === 'scope-member') permission.defaultAccess = 'unit-member';
  });
  each(row.services, service => each(service.methods, method => {
    const read = method.assistantRead;
    if (!record(read)) return;
    rename(read, 'allowScopeMembers', 'allowUnitMembers');
    if (read.membership === 'effective_scope') read.membership = 'effective_unit';
  }));
  if (record(row.help)) each(row.help.topics, topic => {
    const access = topic.availability;
    if (record(access) && access.currentManagedGroupMembershipMode === 'effective_scope')
      access.currentManagedGroupMembershipMode = 'effective_unit';
  });
  return row;
}
