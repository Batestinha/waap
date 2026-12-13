import { useEffect, useState, type ReactElement } from 'react';
import { Alert, Button, List, Modal, Radio, Space, Tag, Typography } from '@m3/ui';
import { structuredBranches, structuredGet, type StructuredListLayout } from '../../../../../../../packages/plugin-sdk/src/structured-list';
import { parseTemplatePredicate, templatePredicateUsesValue } from '../../../../../../../packages/plugin-sdk/src/template-predicates';
import {
  applyRemoval, capabilityKey, fieldSites, findUses, removeItemRow, removalFor, setAtDataPath, siteLabel,
  type FieldSite, type Item, type Path, type RemovalTarget, type RowRef, type Use
} from './model';
import type { RemoveRowRequest } from './fields';

export interface RemovalPlan { request: RemoveRowRequest; target?: RemovalTarget | undefined; uses: Use[] }
export type ConditionDecision = 'always' | 'remove-row';

const language = (locale: string) => { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(locale) ?? locale; } catch { return locale; } };

/** What removing the row would touch: its uses in the item's texts (every stored language), conditions and selects. */
export function planRemoval(request: RemoveRowRequest, layout: StructuredListLayout, item: Item, itemIndex: number, configPath: string,
  sourceLocale: string, storedItem: Item | undefined): RemovalPlan {
  const target = removalFor(request.item, request.row, request.parentRow, request.parentItem);
  if (!target) return { request, uses: [] };
  const sites = fieldSites(layout, item, itemIndex, configPath).filter((site) => !siteInsideRow(site, request));
  const rowValue = request.listName ? String(structuredGet(request.row, request.item.idPath) ?? '') : undefined;
  const uses = findUses(sites, target, { sourceLocale, storedItem, rowList: request.listName, rowValue });
  if (layout.view.kind !== 'timeline') return { request, target, uses };
  for (const stage of layout.view.stages) {
    const spec = stage.steps?.branches;
    if (!spec) continue;
    const matches = (rule: string) => {
      try { return templatePredicateUsesValue(parseTemplatePredicate(rule), target.token, target.kind === 'option' ? target.value : undefined); }
      catch { return false; }
    };
    for (const [index, branch] of structuredBranches(structuredGet(item, spec.path)).entries()) {
      const referencing = branch.arms.some(arm => arm.when === undefined
        ? branch.on === target.token && (target.kind === 'variable' || arm.values.some(value => String(value) === target.value))
        : matches(arm.when));
      if (!referencing) continue;
      const site: FieldSite = { field: { label: 'Branch rule', path: spec.path, kind: 'condition' }, dataPath: [configPath, itemIndex, ...spec.path.split('.'), index],
        group: stage.id, branch: branch.id, owner: item, rows: [], visible: true };
      uses.push({ kind: 'select', site, locales: [] });
    }
  }
  return { request, target, uses };
}

/** The removed row's own fields do not count as uses: they go with it. */
function siteInsideRow(site: FieldSite, request: RemoveRowRequest): boolean {
  const prefix = [...request.listPath, request.index].map(String);
  const path = site.dataPath.slice(2).map(String);
  return prefix.every((part, index) => path[index] === part);
}

/** A row's list path from the item, e.g. ['questions'] or ['questions', 0, 'choices']. */
export function rowListPath(rows: readonly RowRef[]): Path {
  const path: Path = [];
  rows.forEach((row, index) => { path.push(...row.list.split('.')); if (index < rows.length - 1) path.push(row.index); });
  return path;
}

/** The item after the removal: texts and conditions rewritten, the operator's choice for conditions that cannot hold, rows removed. */
export function applyPlan(item: Item, plan: RemovalPlan, decisions: ReadonlyMap<string, ConditionDecision>, layout: StructuredListLayout,
  itemIndex: number, configPath: string): Item {
  let next = plan.target ? applyRemoval(item, fieldSites(layout, item, itemIndex, configPath), plan.target) : item;
  const removals: Array<{ listPath: Path; index: number }> = [{ listPath: plan.request.listPath, index: plan.request.index }];
  for (const use of plan.uses) {
    if (!use.alwaysFalse) continue;
    const decision = decisions.get(capabilityKey(use.site.dataPath));
    if (decision === 'always') next = setAtDataPath(next, use.site.dataPath.slice(2), '');
    else if (decision === 'remove-row' && use.site.rows.length) removals.push({ listPath: rowListPath(use.site.rows), index: use.site.rows.at(-1)!.index });
  }
  const seen = new Set<string>();
  // Deeper lists first, then later rows first, so earlier removals never shift the rows still to remove.
  for (const removal of removals.sort((a, b) => b.listPath.length - a.listPath.length || b.index - a.index)) {
    const key = JSON.stringify([removal.listPath, removal.index]);
    if (seen.has(key)) continue;
    seen.add(key);
    next = removeItemRow(next, layout, removal.listPath, removal.index);
  }
  return next;
}

export function SafeDeleteDialog(props: {
  plan: RemovalPlan | undefined; layout: StructuredListLayout; sourceLocale: string;
  onCancel(): void; onConfirm(decisions: Map<string, ConditionDecision>): void; onGoTo(site: FieldSite): void;
}): ReactElement {
  const [decisions, setDecisions] = useState(new Map<string, ConditionDecision>());
  useEffect(() => setDecisions(new Map()), [props.plan]);
  const plan = props.plan;
  if (!plan) return <Modal open={false} footer={null} />;
  const noun = plan.request.item.noun.toLowerCase();
  const name = plan.target?.label ?? String(structuredGet(plan.request.row, plan.request.item.labelPath) || noun);
  const blocking = plan.uses.filter((use) => use.kind === 'select');
  const undecided = plan.uses.filter((use) => use.alwaysFalse && !decisions.has(capabilityKey(use.site.dataPath)));
  const otherLanguages = [...new Set(plan.uses.flatMap((use) => use.locales.filter((locale) => locale !== props.sourceLocale)))];
  const fixable = plan.uses.filter((use) => use.kind !== 'select').length;
  const ownerNoun = (use: Use) => use.site.rows.at(-1)?.item.noun.toLowerCase() ?? 'item';
  const describe = (use: Use): ReactElement => {
    if (use.kind === 'select') return <Typography.Text type="danger">{use.site.branch ? 'This branch uses the answer. Update its rule before removing it.' : `Points at this ${noun}. Choose another one first.`}</Typography.Text>;
    if (use.kind === 'condition' && use.alwaysFalse) return <Space direction="vertical" size={4}>
      <Typography.Text type="warning">This condition can only hold for “{name}”, so it could never hold again.</Typography.Text>
      <Radio.Group value={decisions.get(capabilityKey(use.site.dataPath))} onChange={(event) => setDecisions(new Map(decisions).set(capabilityKey(use.site.dataPath), event.target.value as ConditionDecision))}
        options={[{ value: 'always', label: `Keep the ${ownerNoun(use)}, always ask it` }, { value: 'remove-row', label: `Remove that ${ownerNoun(use)} too` }]} />
    </Space>;
    if (use.kind === 'condition') return <Typography.Text type="secondary">The condition stops mentioning “{name}”.</Typography.Text>;
    return <Space wrap size={4}>
      {use.locales.map((locale) => <Tag key={locale} {...(locale === props.sourceLocale ? { color: 'blue' } : {})}>{language(locale)}</Tag>)}
      <Typography.Text type="secondary">{plan.target?.kind === 'variable' ? `“${name}” is taken out; conditions on it read as unanswered.` : 'Reads the same for every answer still possible.'}</Typography.Text>
    </Space>;
  };
  return <Modal open title={`Remove “${name}”?`} onCancel={props.onCancel} width={640}
    footer={<Space>
      <Button onClick={props.onCancel}>Cancel</Button>
      <Button type="primary" danger disabled={blocking.length > 0 || undecided.length > 0} onClick={() => props.onConfirm(decisions)}>
        {fixable ? `Update ${fixable === 1 ? 'it' : `these ${fixable}`} and remove` : `Remove ${noun}`}</Button>
    </Space>}>
    <Space direction="vertical" size="middle" className="full-width">
      {plan.uses.length ? <Typography.Text>“{name}” is used in {plan.uses.length === 1 ? 'one place' : `${plan.uses.length} places`}:</Typography.Text>
        : <Typography.Text>Nothing else uses this {noun}.</Typography.Text>}
      {plan.uses.length ? <List size="small" dataSource={plan.uses} renderItem={(use) => <List.Item
        actions={[<Button key="go" size="small" type="link" onClick={() => props.onGoTo(use.site)}>Go to</Button>]}>
        <List.Item.Meta title={siteLabel(use.site, props.layout)} description={describe(use)} />
      </List.Item>} /> : null}
      {otherLanguages.length ? <Alert type="info" showIcon message={`${otherLanguages.map(language).join(', ')} wording follows once translated again`}
        description="The editor changes your own wording. The other languages are translated again about 30 seconds after the save; until then they use your wording." /> : null}
      {blocking.length ? <Alert type="warning" showIcon message={`Choose another ${noun} where this one is selected, then remove it.`} /> : null}
    </Space>
  </Modal>;
}
