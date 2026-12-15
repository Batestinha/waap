import { MetricGrid, MetricTile } from '../../components/modern';
import { useState, type ReactElement } from 'react';
import { Alert, Button, Card, Col, Dropdown, Empty, List, Modal, Row, Select, Typography, WorkspaceFilterChips, useSkin } from '@m3/ui';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { useOptionalPageData } from '../../app/hooks';
import type { RoutedPageProps } from '../../app/routes';
import { AsyncBoundary } from '../../components/AsyncState';
import { PageChrome } from '../../components/PageSearch';
import type { StatisticsReport } from '../../../../../statistics/contracts';

const ranges = ['24h','7d','30d','90d'];
const classes = [
  {value:'production',label:'Production'}, {value:'fixture',label:'Test'}, {value:'unclassified',label:'Unclassified'}
];
const number = new Intl.NumberFormat();
const date = (value: string) => new Date(value).toLocaleDateString(undefined,{month:'short',day:'numeric'});

function Trend({report, metric, label, hourly}: {
  report: StatisticsReport; metric: 'messages'|'sent'|'failed'; label: string; hourly:boolean
}) {
  const values = new Map(report.series.map(point => [Date.parse(point.at),point[metric]]));
  const step = hourly ? 3_600_000 : 86_400_000;
  const start = Math.floor(Date.parse(report.from)/step)*step;
  const known = Date.parse(metric==='failed' ? report.started : report.historicalFrom);
  const items = [];
  for (let at=start; at<=Date.now(); at+=step) {
    const when=new Date(at);
    items.push({at, label:hourly ? when.toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'}) :
      when.toLocaleDateString(undefined,{month:'short',day:'numeric',timeZone:'UTC'}), count:at+step<=known ? null : values.get(at) ?? 0});
  }
  const max = Math.max(1,...items.map(x=>x.count ?? 0));
  return <figure className="statistics-trend"><figcaption>{label}</figcaption>
    <div className="statistics-bars" role="img" aria-label={label + ' over the selected period'}>
      {items.map(x => <span key={x.at} className={x.count===null?'no-coverage':''}
        title={x.label+' · '+(x.count===null?'No coverage':number.format(x.count))}
        style={{height:x.count===null?'100%':Math.max(3,100*x.count/max)+'%'}} />)}
    </div>
    <div className="statistics-axis"><small>{items[0]?.label}</small><small>{items.at(-1)?.label}</small></div>
  </figure>;
}

export function StatisticsPage(props: RoutedPageProps): ReactElement {
  const [params, setParams] = useSearchParams();
  const [scopeOpen, setScopeOpen] = useState(false);
  const { skin } = useSkin();
  const bots = props.runtimeContext.state?.bots ?? [];
  const binding = params.get('statsAccount') || props.runtimeContext.selectedRuntimeBindingId;
  const view = params.get('statsView') ?? (!binding && props.canAggregate ? 'all' : 'account');
  const traffic = params.get('traffic') ?? 'production';
  const range = params.get('range') ?? '7d';
  const crew = params.get('crew') ?? '';
  const query = new URLSearchParams({ view, traffic, range });
  if (view==='account' && binding) query.set('runtimeBindingId',binding);
  if (view==='crew') query.set('crewId',crew);
  const path = view==='account' && !binding ? null : props.page.apiPath+'?'+query;
  const state = useOptionalPageData<StatisticsReport>(path,props.refreshKey,props.onAuthLost);
  function filter(values: Record<string,string>) {
    const next = new URLSearchParams(params);
    for (const [k,v] of Object.entries(values)) { if (v) next.set(k,v); else next.delete(k); }
    setParams(next);
  }
  const filters = [
    { key: 'scope', label: 'Statistics scope', onClick: () => setScopeOpen(true) },
    { key: 'traffic', label: 'Traffic', children: classes.map(option => ({
      key: option.value, label: option.label, onClick: () => filter({ traffic: option.value }),
    })) },
    { key: 'range', label: 'Time range', children: ranges.map(option => ({
      key: option, label: option, onClick: () => filter({ range: option }),
    })) },
  ];
  return <div className="statistics-page">
    <PageChrome commands={{ view: [{ key: 'refresh-statistics', label: 'Refresh', disabled: !path, onClick: state.reload }, ...filters] }}
      controls={skin === 'm3' && <>
        <WorkspaceFilterChips label="Traffic" value={traffic} options={classes} onChange={value => filter({ traffic: value })} />
        <WorkspaceFilterChips label="Time range" value={range} options={ranges.map(value => ({ value, label: value }))} onChange={value => filter({ range: value })} />
      </>} actions={<>
      {skin === 'breeze' ? <Dropdown trigger={['click']} menu={{ items: filters }}>
        <Button type="text" size="small" icon={<ChevronDown size={16} />} aria-label="Statistics filters">
          {classes.find(option => option.value === traffic)?.label} · {range}
        </Button>
      </Dropdown> : <Button type="text" aria-label="Statistics scope" icon={<ChevronDown size={16} />} onClick={() => setScopeOpen(true)} />}
      <Button type="text" aria-label="Refresh statistics" icon={<RefreshCw size={17} />} onClick={state.reload} disabled={!path} />
    </>} />
    {scopeOpen && <Modal title="Statistics scope" open footer={null} onCancel={() => setScopeOpen(false)}>
      <Select showSearch optionFilterProp="label" aria-label="Statistics scope" value={view === 'crew' ? 'crew/' + crew : view === 'account' ? 'account/' + binding : view}
        options={[...bots.map(bot => ({ value: 'account/' + bot.runtimeBindingId, label: bot.whatsAppAccountDisplayName || bot.label })),
          ...(props.canAggregate ? [...(state.data?.crews ?? []).map(c => ({ value: 'crew/' + c.id, label: c.label + ' · Crew' })),
            { value: 'all', label: 'Installation' }] : [])]}
        onChange={value => {
          const slash = value.indexOf('/');
          const kind = slash < 0 ? value : value.slice(0, slash);
          const id = value.slice(slash + 1);
          setScopeOpen(false);
          filter({ statsView: kind, statsAccount: kind === 'account' ? id : '', crew: kind === 'crew' ? id : '' });
        }} />
    </Modal>}
    {!path ? <Empty description="Choose a linked account to view statistics." /> :     <AsyncBoundary state={state}>{report=>{
      const t=report.totals;
      const operations = [
        ['Recorded messages',t.messages ?? 0], ['Outbox sends',t.sent ?? 0],
        ['Queued to sent',report.averageSendMs===null?'—':(report.averageSendMs/1000).toFixed(1)+' s'],
        ['Delivery retries',t.retries ?? 0],['Failed sends',t.failed ?? 0],['Crew handoffs',t.handoffs ?? 0],
        ['Reclaimed handoffs',t.reclaimed ?? 0],['Completed jobs',t['jobs.completed'] ?? 0],['Job retries',t['jobs.retry'] ?? 0],
        ['Failed jobs',t['jobs.failed'] ?? 0],['Disconnects',t.disconnects ?? 0]
      ] as const;
      const selectedCrew=report.crews.find(c=>c.id===crew);
      return <>
        {report.dedicated && traffic==='production' && !Object.keys(t).length && <Alert type="info" message="This is a dedicated test account."
          action={<Button onClick={()=>filter({traffic:'fixture'})}>View test traffic</Button>}/>}
        {view==='crew' && selectedCrew && <Typography.Text>{selectedCrew.members.join(' · ')}</Typography.Text>}
        <Typography.Text type="secondary">Message and send history begins at {date(report.historicalFrom)} where records are available. Live outcomes from {date(report.started)}.
          {report.importing && ' Importing retained history.'}</Typography.Text>
        <section><Typography.Title level={4}>Traffic and reliability</Typography.Title><MetricGrid label="Traffic and reliability">
          {operations.map(([label,value]) => <MetricTile key={label} label={label}
            value={typeof value === 'number' ? number.format(value) : value} />)}</MetricGrid></section>
        <Card title="Activity over time"><Row gutter={18}>{(['messages','sent','failed'] as const).map((metric,i)=>
          <Col key={metric} xs={24} md={8}><Trend report={report} metric={metric} label={['Recorded messages','Outbox sends','Failed sends'][i]!} hourly={range==='24h'}/></Col>)}</Row></Card>
        <Card title="Command outcomes"><List dataSource={report.commands} locale={{emptyText:'No commands in this period'}}
            renderItem={c=><List.Item><span>{c.name} · {c.outcome}</span><strong>{number.format(c.count)}</strong></List.Item>}/></Card>
      </>;
    }}</AsyncBoundary>}
  </div>;
}
