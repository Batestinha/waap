import { Alert } from '#ui';
import { useEffect, useState } from 'react';
import { api, errorMessage } from '../../api/client';
import {
  PRIMARY_DEVICE_API, businessShareText, type ActivityKind, type NextPlacement, type PlacementView, type PrimaryDeviceApp
} from './primaryDeviceModel';

export type PolicyDraft = Pick<PlacementView, 'businessShare' | 'appSharing' | 'revision'> & {
  separateIdentities: PlacementView['identities']['separateIdentities'];
};
export interface Forecast {
  next: NextPlacement;
  shared: boolean;
  activity?: { kind: ActivityKind; text: string } | undefined;
  businessShare: number;
}

export function poolForecast(placement: PlacementView): Forecast {
  const { next, users, businessShare } = placement;
  const target = next.slot === null ? null : users.find(user => user.id === next.androidUser)?.apps.find(app => app.app === next.app);
  return { next, businessShare, shared: Boolean(target?.used) };
}

export function ForecastMessage({ forecast, override, preview }: {
  forecast: Forecast; override?: boolean; preview?: boolean;
}) {
  const { next, activity, shared, businessShare } = forecast;
  if (activity?.kind === 'offline') return <Alert tone="warning" withIcon title={activity.text} />;
  const heading = preview ? 'Preview' : 'Next new account';
  const busy = activity?.kind === 'step' ? activity.text + '. Wait for this step to finish.' : '';
  const reason = override ? 'Selected app' : businessShareText(businessShare);
  return <Alert tone={next.slot === null ? 'warning' : 'info'} withIcon
    title={next.slot === null ? 'No eligible place for a new account' : heading + ' · ' + next.label}
    detail={[busy, reason, next.slot === null ? next.reason : shared
      ? 'Shares the app and its identity with the existing account.' : 'Uses an empty app.'].filter(Boolean).join(' · ')} />;
}

/** Debounce slider changes and never show a response for an earlier set of choices. */
export function PlacementForecast(props: { policy?: PolicyDraft; app?: PrimaryDeviceApp | 'policy' }) {
  const request = JSON.stringify({ policy: props.policy, app: props.app === 'policy' ? undefined : props.app });
  const [result, setResult] = useState<{ request: string; forecast?: Forecast; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      api<Forecast>(PRIMARY_DEVICE_API + '/placement/preview', {
        method: 'POST', bodyJson: JSON.parse(request), signal: controller.signal
      }).then(forecast => {
        if (!controller.signal.aborted) setResult({ request, forecast });
      }).catch(error => {
        if (!controller.signal.aborted) setResult({ request, error: errorMessage(error) });
      });
    }, 240);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [request]);
  return <div aria-live="polite">
    {result?.request !== request ? 'Checking placement…' : result.forecast?.next
      ? <ForecastMessage forecast={result.forecast} preview={Boolean(props.policy)} override={Boolean(props.app && props.app !== 'policy')} />
      : <Alert tone="warning" title="Placement preview unavailable" detail={result.error} />}
  </div>;
}
