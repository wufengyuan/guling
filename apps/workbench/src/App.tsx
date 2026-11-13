import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp, ConfigProvider, Spin, message } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { useCallback, useEffect, useState } from 'react';
import { ApiError, api, setUnauthenticatedHandler, type Me } from './api/client.ts';
import { Login } from './pages/Login.tsx';
import { Workbench } from './pages/Workbench.tsx';
import { theme } from './theme.ts';

/** Read errors are shown, never a silently empty page (spec 007 AC1). 401 is handled by the logout path. */
export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
    queryCache: new QueryCache({
      onError: (error) => {
        if (error instanceof ApiError && error.status === 401) return;
        void message.error(error instanceof ApiError ? error.message : String(error));
      },
    }),
  });
}

export function App(props: { client?: QueryClient }) {
  // Created once: a new client per render would re-run the effect below and log the user back in.
  const [client] = useState(() => props.client ?? createQueryClient());
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  // Leaving (logout, any 401, a stream closed by 401) always drops every cached query: on a shared ward computer
  // the next doctor must never see the previous doctor's sessions or to-dos.
  const leave = useCallback(() => {
    client.clear();
    setMe(null);
  }, [client]);
  useEffect(() => {
    // AC1: any 401 returns to the login page.
    setUnauthenticatedHandler(leave);
    api.me({ quiet401: true }).then(setMe, () => setMe(null));
  }, [leave]);
  return (
    <ConfigProvider theme={theme} locale={zhCN}>
      <AntApp style={{ height: '100%' }}>
        <QueryClientProvider client={client}>
          {me === undefined ? <Spin style={{ display: 'block', marginTop: '30vh' }} /> : me === null ? <Login onLoggedIn={setMe} /> : <Workbench me={me} onLogout={leave} />}
        </QueryClientProvider>
      </AntApp>
    </ConfigProvider>
  );
}
