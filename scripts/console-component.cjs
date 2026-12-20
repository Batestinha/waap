#!/usr/bin/env node
'use strict';
/*
 * The operator console as a component released on its own (docs/operator-console-release.md).
 *
 * ops/release/console-component.json declares which files the console owns and which files make up the four
 * contracts the console shares with the rest of WABP: the database schema, the account runtime's API, the
 * lifecycle broker and the plugin contracts. A console release may change only files the console owns, and
 * every contract must stay byte for byte what the running core release has.
 *
 *   console-component.cjs contract [--root DIR | --repo DIR --rev REV]
 *       The contract fingerprint of a tree: an /app directory of an image, or a commit.
 *   console-component.cjs ownership [--root DIR | --repo DIR [--rev REV]]
 *       Proves that no file the console owns is loaded by the bots, the worker or a plugin.
 *       Without --rev, checks the current files in the checkout.
 *   console-component.cjs change --repo DIR --base REV [--head REV]
 *       Whether BASE..HEAD can go out as a console release: only owned files changed (and documentation or tests,
 *       which no image runs), and every contract is equal. Exit status 3 when it cannot.
 *
 * Plain Node (no dependencies): it runs in the images, in a source checkout and in the maintainers' tools.
 */
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DECLARATION = 'ops/release/console-component.json';
const SCHEMA = 'wabp.console-component.v1';
const CONTRACT_SCHEMA = 'wabp.console-contract.v1';
const AXES = ['database', 'runtimeApi', 'lifecycleBroker', 'plugins'];
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'];
const IMPORT_PATTERNS = [
  /\b(?:import|export)\s+(?:type\s+)?[^'";]*?\bfrom\s*['"]([^'"]+)['"]/gu,
  /\bimport\s*['"]([^'"]+)['"]/gu,
  /\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/gu,
  /\brequire\.resolve\s*\(\s*['"]([^'"]+)['"]\s*\)/gu
];

class ComponentError extends Error {}

function fail(message) {
  throw new ComponentError(message);
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

/** A tree of repository-relative POSIX paths: a directory on disk (an image's /app, a checkout) or a commit. */
function directoryTree(root) {
  const base = path.resolve(root);
  const cache = new Map();
  return {
    label: base,
    list(prefix) {
      if (cache.has(prefix)) return cache.get(prefix);
      const found = [];
      const start = path.join(base, prefix);
      const walk = (directory, relative) => {
        let entries;
        try {
          entries = fs.readdirSync(directory, { withFileTypes: true });
        } catch (error) {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
          throw error;
        }
        for (const entry of entries) {
          if (entry.name === 'node_modules' || entry.name === '.git') continue;
          const child = relative ? `${relative}/${entry.name}` : entry.name;
          if (entry.isDirectory()) walk(path.join(directory, entry.name), child);
          else if (entry.isFile()) found.push(child);
        }
      };
      let metadata = null;
      try {
        metadata = fs.statSync(start);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (metadata?.isFile()) found.push(prefix);
      else if (metadata?.isDirectory()) walk(start, prefix);
      found.sort();
      cache.set(prefix, found);
      return found;
    },
    read(file) {
      return fs.readFileSync(path.join(base, file));
    },
    has(file) {
      try {
        return fs.statSync(path.join(base, file)).isFile();
      } catch {
        return false;
      }
    }
  };
}

function git(repo, args, options = {}) {
  return execFileSync('git', ['-C', repo, ...args], { maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...options });
}

function gitTree(repo, rev) {
  const commit = git(repo, ['rev-parse', '--verify', `${rev}^{commit}`], { encoding: 'utf8' }).trim();
  const files = git(repo, ['ls-tree', '-r', '-z', '--name-only', commit], { encoding: 'utf8' })
    .split('\0').filter(Boolean).sort();
  const known = new Set(files);
  return {
    label: `${repo}@${commit}`,
    commit,
    list(prefix) {
      return files.filter((file) => file === prefix || file.startsWith(`${prefix}/`) || prefix === '');
    },
    read(file) {
      return git(repo, ['cat-file', 'blob', `${commit}:${file}`]);
    },
    has(file) {
      return known.has(file);
    }
  };
}

/** Glob to RegExp: `**` crosses directories, `*` stays within one. */
function globPattern(glob) {
  let expression = '';
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index];
    if (character === '*' && glob[index + 1] === '*') {
      const slash = glob[index + 2] === '/';
      expression += slash ? '(?:.*/)?' : '.*';
      index += slash ? 2 : 1;
    } else if (character === '*') {
      expression += '[^/]*';
    } else {
      expression += character.replace(/[.+?^${}()|[\]\\]/gu, '\\$&');
    }
  }
  return new RegExp(`^${expression}$`, 'u');
}

function staticPrefix(glob) {
  const parts = [];
  for (const part of glob.split('/')) {
    if (part.includes('*')) break;
    parts.push(part);
  }
  return parts.join('/');
}

function matcher(globs) {
  const patterns = globs.map(globPattern);
  return (file) => patterns.some((pattern) => pattern.test(file));
}

function filesMatching(tree, globs, { required = false } = {}) {
  const found = new Set();
  for (const glob of globs) {
    const pattern = globPattern(glob);
    const matches = tree.list(staticPrefix(glob)).filter((file) => pattern.test(file));
    if (required && matches.length === 0) fail(`${tree.label}: ${glob} names no file`);
    for (const file of matches) found.add(file);
  }
  return [...found].sort();
}

function readDeclaration(tree) {
  if (!tree.has(DECLARATION)) fail(`${tree.label} has no ${DECLARATION}: it predates console releases`);
  let declaration;
  try {
    declaration = JSON.parse(tree.read(DECLARATION).toString('utf8'));
  } catch (error) {
    fail(`${tree.label}: cannot read ${DECLARATION}: ${error.message}`);
  }
  if (declaration?.schemaVersion !== SCHEMA) fail(`${DECLARATION} is not ${SCHEMA}`);
  const lists = ['owned', 'shared', 'inert', 'runtimeEntryPoints'];
  for (const key of lists) {
    if (!Array.isArray(declaration[key]) || declaration[key].some((value) => typeof value !== 'string' || !value)) {
      fail(`${DECLARATION} ${key} must be a list of paths`);
    }
  }
  if (!declaration.contract || Object.keys(declaration.contract).sort().join() !== [...AXES].sort().join()) {
    fail(`${DECLARATION} contract must name exactly ${AXES.join(', ')}`);
  }
  for (const axis of AXES) {
    const files = declaration.contract[axis];
    if (!Array.isArray(files) || files.length === 0 || files.some((value) => typeof value !== 'string' || !value)) {
      fail(`${DECLARATION} contract.${axis} must be a non-empty list of paths`);
    }
  }
  return declaration;
}

/**
 * The contract fingerprint: for each axis, the sha256 of every file it names (sorted, with its path), and one
 * digest over all four. The declaration's own contract lists are part of it, so narrowing a contract is a
 * contract change too.
 */
function contract(tree) {
  const declaration = readDeclaration(tree);
  const axes = {};
  for (const axis of AXES) {
    const files = filesMatching(tree, declaration.contract[axis], { required: true });
    const lines = files.map((file) => `${sha256(tree.read(file))}  ${file}\n`).join('');
    axes[axis] = {
      files: files.length,
      sha256: sha256(`${JSON.stringify(declaration.contract[axis])}\n${lines}`)
    };
  }
  const body = canonical({ schemaVersion: CONTRACT_SCHEMA, axes });
  return { ...body, sha256: sha256(JSON.stringify(body)) };
}

function resolveImport(tree, from, specifier) {
  let base;
  if (specifier.startsWith('.')) {
    base = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
  } else if (specifier === '@wabs/plugin-sdk' || specifier === '@waaps/plugin-sdk') {
    base = 'packages/plugin-sdk/src/index';
  } else if (specifier.startsWith('@wabs/plugin-sdk/') || specifier.startsWith('@waaps/plugin-sdk/')) {
    base = `packages/plugin-sdk/src/${specifier.split('/').slice(2).join('/')}`;
  } else {
    return null;
  }
  const stripped = base.replace(/\.(?:js|mjs|cjs)$/u, '');
  const candidates = [base];
  for (const extension of SOURCE_EXTENSIONS) candidates.push(`${stripped}${extension}`);
  for (const extension of SOURCE_EXTENSIONS) candidates.push(`${base}/index${extension}`);
  return candidates.find((candidate) => tree.has(candidate)) ?? null;
}

function importsOf(tree, file) {
  if (!SOURCE_EXTENSIONS.includes(path.posix.extname(file)) || file.endsWith('.json')) return [];
  const text = tree.read(file).toString('utf8');
  const found = new Set();
  for (const pattern of IMPORT_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const resolved = resolveImport(tree, file, match[1]);
      if (resolved) found.add(resolved);
    }
  }
  return [...found];
}

/** Every source file the bots, the worker and the in-tree plugins load, following static imports. */
function runtimeClosure(tree, declaration) {
  const roots = filesMatching(tree, declaration.runtimeEntryPoints, { required: true });
  const seen = new Map(roots.map((file) => [file, null]));
  const queue = [...roots];
  while (queue.length) {
    const file = queue.shift();
    for (const next of importsOf(tree, file)) {
      if (!seen.has(next)) {
        seen.set(next, file);
        queue.push(next);
      }
    }
  }
  return seen;
}

function importChain(closure, file) {
  const chain = [file];
  for (let parent = closure.get(file); parent; parent = closure.get(parent)) chain.push(parent);
  return chain.reverse().join(' -> ');
}

/** The files the console owns: a console release may change these and nothing else. */
function owned(tree, declaration = readDeclaration(tree)) {
  const shared = matcher(declaration.shared);
  return filesMatching(tree, declaration.owned).filter((file) => !shared(file));
}

function isOwnedPath(declaration, file) {
  return matcher(declaration.owned)(file) && !matcher(declaration.shared)(file);
}

function ownership(tree) {
  const declaration = readDeclaration(tree);
  const closure = runtimeClosure(tree, declaration);
  const mine = owned(tree, declaration);
  const loaded = mine.filter((file) => closure.has(file));
  if (loaded.length) {
    fail(`files the console owns are loaded outside the console; list them under "shared" in ${DECLARATION}:\n`
      + loaded.map((file) => `  ${importChain(closure, file)}`).join('\n'));
  }
  return { owned: mine.length, runtimeFiles: closure.size };
}

/** Whether base..head can go out as a console release. */
function change(repo, baseRev, headRev = 'HEAD') {
  const base = gitTree(repo, baseRev);
  const head = gitTree(repo, headRev);
  const declaration = readDeclaration(head);
  const before = readDeclaration(base);
  ownership(head);
  const changed = git(repo, ['diff', '--no-renames', '--name-only', '-z', base.commit, head.commit], { encoding: 'utf8' })
    .split('\0').filter(Boolean).sort();
  // Documentation and tests change freely: no image runs them.
  const inert = matcher(declaration.inert);
  const shipped = changed.filter((file) => !inert(file));
  // A file the console owns at head and at base: the declaration itself cannot widen what this release may change.
  const outside = shipped.filter((file) => !isOwnedPath(declaration, file) || !isOwnedPath(before, file));
  const fingerprints = { base: contract(base), head: contract(head) };
  const contracts = AXES.filter((axis) => fingerprints.base.axes[axis].sha256 !== fingerprints.head.axes[axis].sha256);
  return {
    base: base.commit,
    head: head.commit,
    changed: shipped,
    inert: changed.filter(inert),
    outside,
    contracts,
    contract: fingerprints.head.sha256,
    eligible: shipped.length > 0 && outside.length === 0 && contracts.length === 0 && fingerprints.base.sha256 === fingerprints.head.sha256
  };
}

function treeFromArguments(options, defaultRevision) {
  if (options['--root']) return directoryTree(options['--root']);
  const revision = options['--rev'] ?? defaultRevision;
  if (options['--repo'] && revision) return gitTree(options['--repo'], revision);
  return directoryTree(options['--repo'] ?? process.cwd());
}

function parse(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index];
    if (!['--root', '--repo', '--rev', '--base', '--head'].includes(key) || rest[index + 1] === undefined) {
      fail(`unexpected argument ${key}`);
    }
    options[key] = rest[index + 1];
  }
  return { command, options };
}

function main(argv) {
  const { command, options } = parse(argv);
  if (command === 'contract') return contract(treeFromArguments(options, 'HEAD'));
  if (command === 'ownership') return ownership(treeFromArguments(options));
  if (command === 'change') {
    if (!options['--repo'] || !options['--base']) fail('change needs --repo and --base');
    const result = change(options['--repo'], options['--base'], options['--head'] ?? 'HEAD');
    if (!result.eligible) process.exitCode = 3;
    return result;
  }
  fail('usage: console-component.cjs contract|ownership|change [options]');
}

module.exports = { AXES, ComponentError, change, contract, directoryTree, gitTree, globPattern, owned, ownership, readDeclaration };

if (require.main === module) {
  try {
    process.stdout.write(`${JSON.stringify(main(process.argv.slice(2)), null, 2)}\n`);
  } catch (error) {
    if (!(error instanceof ComponentError)) throw error;
    process.stderr.write(`console component: ${error.message}\n`);
    process.exitCode = 2;
  }
}
