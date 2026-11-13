import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { RemoteBackHistory } from './remoteBackHistory';

const BackContext = createContext<RemoteBackHistory | null>(null);

export function WhatsAppWebBackNavigation({ children }: { children: ReactNode }) {
  const history = useMemo(() => new RemoteBackHistory(window), []);
  const location = useLocation();
  useLayoutEffect(() => { history.start(); return () => history.stop(); }, [history]);
  useLayoutEffect(() => history.routeChanged(), [history, location.key, location.pathname, location.search]);
  return <BackContext.Provider value={history}>{children}</BackContext.Provider>;
}

export function useWhatsAppWebBack(id: string, enabled: boolean, back: () => void): void {
  const history = useContext(BackContext);
  const location = useLocation();
  const callback = useRef(back);
  callback.current = back;
  useEffect(() => {
    if (!enabled) return;
    history?.setOwner(id, () => callback.current());
    return () => history?.setOwner(id, null);
  }, [history, id, enabled, location.key]);
}
