// Reads ops/upstream-components.json: which core code depends on an upstream, and which upstream.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `*` stays inside one directory, `**` crosses directories, `{a,b}` is either. */
export function globToRegExp(glob) {
  const source = glob.split(/(\*\*|\*|\{[^}]*\})/).map((part) => {
    if (part === '**') return '.+';
    if (part === '*') return '[^/]*';
    if (part.startsWith('{')) return `(?:${part.slice(1, -1).split(',').map(escape).join('|')})`;
    return escape(part);
  }).join('');
  return new RegExp(`^${source}$`);
}

export function readRegistry(root) {
  return JSON.parse(readFileSync(join(root, 'ops/upstream-components.json'), 'utf8'));
}

/** Structural problems in the registry, as readable lines. */
export function registryProblems(registry) {
  const problems = [];
  const ids = new Set();
  if (registry.schemaVersion !== 1) problems.push('schemaVersion must be 1');
  for (const [id, upstream] of Object.entries(registry.upstreams)) {
    if (!['live', 'pinned'].includes(upstream.kind)) problems.push(`upstream ${id}: kind must be live or pinned`);
    if (!registry.components.some((component) => component.upstreams.includes(id))) problems.push(`upstream ${id}: no component declares it`);
  }
  for (const component of registry.components) {
    const { id } = component;
    if (ids.has(id)) problems.push(`component ${id}: declared twice`);
    ids.add(id);
    for (const key of ['title', 'contract', 'rollback']) if (!component[key]) problems.push(`component ${id}: ${key} is missing`);
    if (!component.paths?.length || !component.upstreams?.length) problems.push(`component ${id}: paths and upstreams must not be empty`);
    if (!['core', 'sidecar', 'bundle'].includes(component.release)) problems.push(`component ${id}: release must be core, sidecar or bundle`);
    for (const upstream of component.upstreams ?? []) if (!registry.upstreams[upstream]) problems.push(`component ${id}: unknown upstream ${upstream}`);
    for (const path of component.paths ?? []) if (path.startsWith('src/plugins/')) problems.push(`component ${id}: plugins are developed independently and never belong here`);
    for (const suite of component.repairSuites ?? []) if (!component.offlineSuites.includes(suite)) problems.push(`component ${id}: repair suite ${suite} is not one of its offline suites`);
  }
  return problems;
}

/** The components that own a file. */
export function componentsFor(registry, file) {
  return registry.components.filter((component) => component.paths.some((path) => globToRegExp(path).test(file)));
}

/** Count upstream uses in one file that none of its components declares. */
export function undeclaredUses(registry, file, text) {
  const declared = new Set(componentsFor(registry, file).flatMap((component) => component.upstreams));
  const counts = {};
  const add = (rule, count) => { if (count > 0) counts[rule] = (counts[rule] ?? 0) + count; };
  const hostOwner = new Map();
  for (const [id, upstream] of Object.entries(registry.upstreams)) {
    for (const host of upstream.hosts ?? []) hostOwner.set(host, id);
    if (declared.has(id)) continue;
    for (const name of upstream.packages ?? []) {
      add(id, text.match(new RegExp(`(?:\\bfrom|\\bimport|\\brequire(?:\\.resolve)?|\\bnativeImport(?:<[^>]*>)?)\\s*\\(?\\s*['"]${escape(name)}(?:/[^'"]*)?['"]`, 'g'))?.length ?? 0);
    }
    for (const pattern of upstream.patterns ?? []) add(id, text.match(new RegExp(pattern, 'g'))?.length ?? 0);
  }
  for (const [, host] of text.matchAll(/https?:\/\/([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.[a-zA-Z]{2,})/g)) {
    const name = host.toLowerCase();
    const owner = hostOwner.get(name);
    if (owner) {
      if (!declared.has(owner)) add(owner, 1);
    } else if (!registry.ordinaryHosts.some((known) => known.startsWith('*.') ? name.endsWith(known.slice(1)) : name === known)) {
      add(`unknown-host:${name}`, 1);
    }
  }
  return counts;
}
