import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

describe('standalone worker plugin event composition', () => {
  it('delegates plugin message deletion to the worker transport', () => {
    const filePath = path.resolve('src/platform/jobs/processors.ts');
    const sourceFile = ts.createSourceFile(
      filePath,
      readFileSync(filePath, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    );
    const dispatcherOptions = findPluginEventDispatcherOptions(sourceFile);
    const deleteMessage = dispatcherOptions?.properties.find((property) =>
      ts.isPropertyAssignment(property)
      && property.name.getText(sourceFile) === 'deleteMessage'
    );

    expect(deleteMessage && ts.isPropertyAssignment(deleteMessage)
      ? deleteMessage.initializer.getText(sourceFile)
      : undefined).toBe('(messageId) => transport.deleteMessage(messageId)');
  });
});

function findPluginEventDispatcherOptions(sourceFile: ts.SourceFile): ts.ObjectLiteralExpression | undefined {
  let result: ts.ObjectLiteralExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (
      ts.isNewExpression(node)
      && node.expression.getText(sourceFile) === 'PluginEventDispatcher'
      && node.arguments?.[0]
      && ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      result = node.arguments[0];
      return;
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return result;
}
