import type { ReactElement, ReactNode } from 'react';
import { Empty, Space, Typography } from '@m3/ui';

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
        <Typography.Title level={4}>{props.title}</Typography.Title>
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
          {typeof props.title === 'string' ? <Typography.Title level={4}>{props.title}</Typography.Title> : props.title}
          {props.description ? <Typography.Text type="secondary">{props.description}</Typography.Text> : null}
        </div>
        {props.extra ? <div className="entity-workspace-actions">{props.extra}</div> : null}
      </div>
      {props.children ?? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={props.emptyDescription ?? 'Select an item to manage it.'}
        />
      )}
    </section>
  );
}

export function WorkspaceStack(props: { children: ReactNode }): ReactElement {
  return <Space direction="vertical" size="large" className="full-width">{props.children}</Space>;
}
