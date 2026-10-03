import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SOURCE_ROOT = join(process.cwd(), 'src');
const IDENTITY_ROOT = join(SOURCE_ROOT, 'platform', 'identity');
const ARCHITECTURE_SCAN_TIMEOUT_MS = 30_000;
const LEGACY_IDENTITY_HELPERS = new Set([
  'actorIdentityWids',
  'actorMatchesWid',
  'canonicalDeviceScopedWid',
  'identityAddressFromPhone',
  'identityPhoneNumber',
  'normalizedIdentityAddress',
  'sameWhatsAppIdentityWid'
]);
const IDENTITY_ALIAS_OWNER = /(?:actor|author|identity|address|recipient|requester|principal|sender|target|contact|user|bot)/i;
const LEGACY_ALIAS_COLLECTION = /^(?:(?:actor|author|identity|sender|recipient|requester|principal|user|contact)Aliases|(?:(?:known|current)?)BotWids|aliasWids)$/i;
const ALIAS_ARRAY_OPERATIONS = new Set([
  'concat',
  'every',
  'filter',
  'find',
  'findIndex',
  'flatMap',
  'includes',
  'indexOf',
  'lastIndexOf',
  'map',
  'reduce',
  'reduceRight',
  'reverse',
  'some',
  'sort',
  'splice'
]);

interface SourceFileEntry {
  path: string;
  sourceFile: ts.SourceFile;
}

let cachedSourceFiles: SourceFileEntry[] | undefined;

describe('authoritative identity architecture', () => {
  it('keeps identity persistence and alias lookup private to the identity platform service', () => {
    const violations = sourceFilesOutsideIdentity().flatMap(({ path, sourceFile }) => {
      const reasons = new Set<string>();
      visit(sourceFile, (node) => {
        if (ts.isImportDeclaration(node)
          && ts.isStringLiteral(node.moduleSpecifier)
          && /(?:^|\/)identityRepository$/.test(node.moduleSpecifier.text)) {
          reasons.add(violation(path, sourceFile, node, 'imports the private identity repository module'));
        }
        if (ts.isIdentifier(node) && (
          node.text === 'IdentityRepository'
          || node.text === 'identityRepository'
          || node.text === 'identityRepo'
        )) {
          reasons.add(violation(path, sourceFile, node, 'references the private identity repository'));
        }
        if (isWaIdentityAliasReference(node)) {
          reasons.add(violation(path, sourceFile, node, 'accesses Prisma WaIdentityAlias directly'));
        }
        if (ts.isPropertyAssignment(node) && propertyName(node.name) === 'aliases' && isAliasWidQuery(node.initializer)) {
          reasons.add(violation(path, sourceFile, node, 'queries identity aliases through Prisma'));
        }
      });
      return [...reasons];
    });

    expect(violations).toEqual([]);
  }, ARCHITECTURE_SCAN_TIMEOUT_MS);

  it('keeps authoritative raw address aliases passive outside the identity service', () => {
    const violations = sourceFilesOutsideIdentity().flatMap(({ path, sourceFile }) => {
      const reasons = new Set<string>();
      visit(sourceFile, (node) => {
        if (ts.isIdentifier(node) && LEGACY_IDENTITY_HELPERS.has(node.text)) {
          reasons.add(violation(path, sourceFile, node, `uses legacy identity helper ${node.text}`));
          return;
        }
        if (!isIdentityAliasAccess(node) || isPassiveSerialization(node)) {
          if (isLegacyAliasCollectionOperation(node) || isLegacyAliasCollectionConstruction(node)) {
            reasons.add(violation(
              path,
              sourceFile,
              node,
              'derives identity from a raw alias array'
            ));
          }
          return;
        }
        reasons.add(violation(
          path,
          sourceFile,
          node,
          'derives identity from a raw alias array'
        ));
      });
      return [...reasons];
    });

    expect(violations).toEqual([]);
  }, ARCHITECTURE_SCAN_TIMEOUT_MS);

  it('does not export raw address projection helpers from the identity service', () => {
    const path = join(IDENTITY_ROOT, 'identityAddressService.ts');
    const sourceFile = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    );
    const exportedProjectionHelpers: string[] = [];
    visit(sourceFile, (node) => {
      if (!ts.isFunctionDeclaration(node) || !node.name || !hasExportModifier(node)) {
        return;
      }
      if (LEGACY_IDENTITY_HELPERS.has(node.name.text)) {
        exportedProjectionHelpers.push(node.name.text);
      }
    });

    expect(exportedProjectionHelpers).toEqual([]);
  });
});

function sourceFilesOutsideIdentity(): SourceFileEntry[] {
  cachedSourceFiles ??= sourcePaths(SOURCE_ROOT)
    .filter((path) => !path.startsWith(`${IDENTITY_ROOT}${sep}`))
    .map((path) => ({
      path,
      sourceFile: ts.createSourceFile(
        path,
        readFileSync(path, 'utf8'),
        ts.ScriptTarget.Latest,
        true,
        path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
      )
    }));
  return cachedSourceFiles;
}

function sourcePaths(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      return sourcePaths(path);
    }
    return entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) ? [path] : [];
  });
}

function visit(node: ts.Node, inspect: (node: ts.Node) => void): void {
  inspect(node);
  node.forEachChild((child) => visit(child, inspect));
}

function isWaIdentityAliasReference(node: ts.Node): boolean {
  return (ts.isIdentifier(node) && (node.text === 'waIdentityAlias' || node.text === 'WaIdentityAlias'))
    || (ts.isElementAccessExpression(node)
      && ts.isStringLiteral(node.argumentExpression)
      && node.argumentExpression.text === 'waIdentityAlias');
}

function isAliasWidQuery(node: ts.Expression): boolean {
  if (!ts.isObjectLiteralExpression(node)) {
    return false;
  }
  const some = node.properties.find((property) => propertyName(property.name) === 'some');
  if (!some || !ts.isPropertyAssignment(some) || !ts.isObjectLiteralExpression(some.initializer)) {
    return false;
  }
  return containsProperty(some.initializer, 'wid');
}

function containsProperty(node: ts.ObjectLiteralExpression, name: string): boolean {
  return node.properties.some((property) => {
    if (propertyName(property.name) === name) {
      return true;
    }
    return ts.isPropertyAssignment(property)
      && ts.isObjectLiteralExpression(property.initializer)
      && containsProperty(property.initializer, name);
  });
}

function propertyName(name: ts.PropertyName | undefined): string | undefined {
  if (!name) {
    return undefined;
  }
  return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)
    ? name.text
    : undefined;
}

function isIdentityAliasAccess(node: ts.Node): node is ts.PropertyAccessExpression {
  if (!ts.isPropertyAccessExpression(node) || !['aliases', 'phoneWids', 'lidWids'].includes(node.name.text)) {
    return false;
  }
  return IDENTITY_ALIAS_OWNER.test(node.expression.getText(node.getSourceFile()));
}

function hasExportModifier(node: ts.Node): boolean {
  return ts.canHaveModifiers(node)
    && (ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false);
}

function isLegacyAliasCollectionOperation(node: ts.Node): boolean {
  if (ts.isSpreadElement(node)) {
    return containsLegacyAliasCollection(node.expression);
  }
  if (ts.isForOfStatement(node)) {
    return containsLegacyAliasCollection(node.expression);
  }
  if (ts.isCallExpression(node)) {
    if (ts.isPropertyAccessExpression(node.expression)
      && ALIAS_ARRAY_OPERATIONS.has(node.expression.name.text)
      && containsLegacyAliasCollection(node.expression.expression)) {
      return true;
    }
    if (ts.isIdentifier(node.expression)
      && (node.expression.text === 'uniqueStrings' || node.expression.text === 'uniqueWids')
      && node.arguments.some(containsLegacyAliasCollection)) {
      return true;
    }
  }
  if (ts.isNewExpression(node)
    && ts.isIdentifier(node.expression)
    && node.expression.text === 'Set'
    && node.arguments?.some(containsLegacyAliasCollection)) {
    return true;
  }
  return false;
}

function isLegacyAliasCollectionConstruction(node: ts.Node): boolean {
  if (!ts.isPropertyAssignment(node)
    || !LEGACY_ALIAS_COLLECTION.test(propertyName(node.name) ?? '')
    || !ts.isCallExpression(node.initializer)
    || !ts.isIdentifier(node.initializer.expression)) {
    return false;
  }
  return node.initializer.expression.text === 'uniqueStrings'
    || node.initializer.expression.text === 'uniqueWids';
}

function containsLegacyAliasCollection(node: ts.Node): boolean {
  let found = false;
  visit(node, (candidate) => {
    if (found) {
      return;
    }
    if (ts.isIdentifier(candidate) && LEGACY_ALIAS_COLLECTION.test(candidate.text)) {
      found = true;
      return;
    }
    if (ts.isPropertyAccessExpression(candidate)
      && (LEGACY_ALIAS_COLLECTION.test(candidate.name.text) || isIdentityAliasAccess(candidate))) {
      found = true;
    }
  });
  return found;
}

/**
 * Raw addresses may be exposed for archive/display diagnostics, but consuming
 * code must treat them as inert metadata. Identity decisions use identityId.
 */
function isPassiveSerialization(node: ts.PropertyAccessExpression): boolean {
  const parent = node.parent;
  return ts.isPropertyAssignment(parent) && parent.initializer === node;
}

function violation(path: string, sourceFile: ts.SourceFile, node: ts.Node, reason: string): string {
  const location = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return `${relative(process.cwd(), path)}:${location.line + 1} ${reason}`;
}
