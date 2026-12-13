import { useId, useState, type ReactElement, type ReactNode } from 'react';
import { Button, Pagination, Typography } from '@m3/ui';

export function CollectionPreview<Row>(props: {
  rows: Row[];
  label: string;
  previewSize?: number;
  pageSize?: number;
  children: (rows: Row[], offset: number) => ReactNode;
}): ReactElement {
  const { rows, label, previewSize = 8, pageSize = 15 } = props;
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState(1);
  const listId = useId();
  const expandable = rows.length > previewSize;
  const showPages = expandable && expanded;
  const currentPage = Math.min(page, Math.max(1, Math.ceil(rows.length / pageSize)));
  const start = showPages ? (currentPage - 1) * pageSize : 0;
  const visibleRows = rows.slice(start, start + (showPages ? pageSize : previewSize));

  return <>
    {expandable ? <div className="collection-preview-controls">
      <Typography.Text type="secondary" role="status">
        Showing {start + 1}–{start + visibleRows.length} of {rows.length}
      </Typography.Text>
      <Button size="small" type="link" aria-controls={listId} aria-expanded={showPages}
        aria-label={showPages ? `Collapse ${label}` : `Browse all ${rows.length} ${label}`}
        onClick={() => { setExpanded(!showPages); setPage(1); }}>
        {showPages ? 'Collapse' : 'Browse all'}
      </Button>
      {showPages && rows.length > pageSize ? <nav aria-label={`Pagination for ${label}`}>
        <Pagination size="small" simple current={currentPage} pageSize={pageSize} total={rows.length}
          showSizeChanger={false} onChange={setPage} />
      </nav> : null}
    </div> : null}
    <div id={listId}>{props.children(visibleRows, start)}</div>
  </>;
}
