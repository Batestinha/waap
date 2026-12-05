import type { ReactElement } from 'react';
import { Alert, Button, Card, Col, Empty, List, Row, Segmented, Select, Space, Statistic, Typography } from 'antd';
import { RefreshCw } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { useOptionalPageData } from '../../app/hooks';
import type { RoutedPageProps } from '../../app/routes';
import { AsyncBoundary } from '../../components/AsyncState';
import type { StatisticsReport } from '../../../../../statistics/contracts';

const ranges = ['24h','7d','30d','90d'];
const classes = [
  {value:'production',label:'Production'}, {value:'fixture',label:'Fixtures'}, {value:'unclassified',label:'Unclassified'}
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
  const binding = props.runtimeContext.selectedRuntimeBindingId;
  const view = params.get('statsView') ?? 'account';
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
  if (!path) return <Empty description="Choose a linked account to view statistics." />;
  return <div className="statistics-page">
    <Space wrap>
      <Select aria-label="Accounts included in statistics" value={view==='crew'?'crew/'+crew:view}
        options={[{value:'account',label:'Selected account'},...(state.data?.canAggregate ? [
          ...state.data.crews.map(c=>({value:'crew/'+c.id,label:c.label+' · Crew'})),{value:'all',label:'All accounts'}] : [])]}
        onChange={v=>filter({statsView:v.startsWith('crew/')?'crew':v,crew:v.startsWith('crew/')?v.slice(5):''})} />
      <Segmented aria-label="Traffic" options={classes} value={traffic} onChange={v=>filter({traffic:String(v)})} />
      <Segmented aria-label="Time range" options={ranges} value={range} onChange={v=>filter({range:String(v)})} />
      <Button aria-label="Refresh statistics" icon={<RefreshCw size={16}/>} onClick={state.reload}/>
    </Space>
    <AsyncBoundary state={state}>{report=>{
      const t=report.totals;
      const community = [['Messages', t.messages ?? 0], ['Active groups', report.activeGroups]] as const;
      const operations = [
        ['Outbox sends',t.sent ?? 0],
        ['Queued to sent',report.averageSendMs===null?'—':(report.averageSendMs/1000).toFixed(1)+' s'],
        ['Delivery retries',t.retries ?? 0],['Failed sends',t.failed ?? 0],['Crew handoffs',t.handoffs ?? 0],
        ['Reclaimed handoffs',t.reclaimed ?? 0],['Completed jobs',t['jobs.completed'] ?? 0],['Job retries',t['jobs.retry'] ?? 0],
        ['Failed jobs',t['jobs.failed'] ?? 0],['Disconnects',t.disconnects ?? 0]
      ] as const;
      const selectedCrew=report.crews.find(c=>c.id===crew);
      return <>
        {report.dedicated && traffic==='production' && !Object.keys(t).length && <Alert type="info" message="This is a dedicated fixture account."
          action={<Button onClick={()=>filter({traffic:'fixture'})}>View fixtures</Button>}/>}
        {view==='crew' && selectedCrew && <Typography.Text>{selectedCrew.members.join(' · ')}</Typography.Text>}
        <Typography.Text type="secondary">Message and send history begins at {date(report.historicalFrom)} where records are available. Live outcomes from {date(report.started)}.
          {report.importing && ' Importing retained history.'}</Typography.Text>
        <section><Typography.Title level={4}>Community activity</Typography.Title><Row gutter={[12,12]}>
          {community.map(([label,value])=><Col xs={12} sm={8} xl={6} key={label}>
            <Card size="small"><Statistic title={label} value={value}/></Card></Col>)}</Row></section>
        <section><Typography.Title level={4}>Runtime operations</Typography.Title><Row gutter={[12,12]}>
          {operations.map(([label,value])=><Col xs={12} sm={8} xl={6} key={label}>
            <Card size="small"><Statistic title={label} value={value}/></Card></Col>)}</Row></section>
        <Card title="Activity over time"><Row gutter={18}>{(['messages','sent','failed'] as const).map((metric,i)=>
          <Col key={metric} xs={24} md={8}><Trend report={report} metric={metric} label={['Messages','Outbox sends','Failed sends'][i]!} hourly={range==='24h'}/></Col>)}</Row></Card>
        <Row gutter={[12,12]}><Col xs={24} lg={12}><Card title="Busiest groups"><List dataSource={report.groups}
          locale={{emptyText:'No group messages in this period'}} renderItem={g=><List.Item><span>{g.label}</span><strong>{number.format(g.count)}</strong></List.Item>}/></Card></Col>
          <Col xs={24} lg={12}><Card title="Command usage"><List dataSource={report.commands} locale={{emptyText:'No commands in this period'}}
            renderItem={c=><List.Item><span>{c.name} · {c.outcome}</span><strong>{number.format(c.count)}</strong></List.Item>}/></Card></Col></Row>
      </>;
    }}</AsyncBoundary>
  </div>;
}
