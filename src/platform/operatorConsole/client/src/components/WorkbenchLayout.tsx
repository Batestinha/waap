import type { ReactElement, ReactNode } from 'react';
import { Empty, Space, BodyText, Heading } from '#ui';

export function WorkbenchLayout(props: {
  rail: ReactNode;
  workspace: ReactNode;
  className?: string | undefined;
}): ReactElement {
  return (
    <div className={['operator-workbench', props.className].filter(Boolean).join(' ')}>
      <aside className="operator-workbench-rail">{props.rail}</aside>
      <main className="operator-workbench-main">{props.workspace}</main>
    </div>
  );
}

export function EntityRail(props: {
  title: string;
  extra?: ReactNode;
  children: ReactNode;
}): ReactElement {
  return (
    <section className="entity-rail">
      <div className="entity-workspace-header">
        <Heading level={4}>{props.title}</Heading>
        {props.extra ? <div className="entity-workspace-actions">{props.extra}</div> : null}
      </div>
      {props.children}
    </section>
  );
}

export function EntityWorkspace(props: {
  title: ReactNode;
  description?: ReactNode;
  extra?: ReactNode;
  children?: ReactNode;
  emptyDescription?: string | undefined;
}): ReactElement {
  return (
    <section className="entity-workspace">
      <div className="entity-workspace-header">
        <div className="entity-workspace-title">
          {typeof props.title === 'string' ? <Heading level={4}>{props.title}</Heading> : props.title}
          {props.description ? <BodyText type="secondary">{props.description}</BodyText> : null}
        </div>
        {props.extra ? <div className="entity-workspace-actions">{props.extra}</div> : null}
      </div>
      {props.children ?? (
        <Empty
          compact
          description={props.emptyDescription ?? 'Select an item to manage it.'}
        />
      )}
    </section>
  );
}

export function WorkspaceStack(props: { children: ReactNode }): ReactElement {
  return <Space direction="vertical" size="large" className="full-width">{props.children}</Space>;
}
