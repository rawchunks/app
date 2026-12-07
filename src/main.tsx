import { detachLegacyIframes } from '@/lib/dom/iframe';

if (typeof window !== 'undefined') {
  (window as unknown as { TONE_SILENCE_LOGGING?: boolean }).TONE_SILENCE_LOGGING = true;
  detachLegacyIframes();
}

import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThirdwebProvider } from 'thirdweb/react';
import { ChainProvider } from '@/contexts/network';
import { IdentityProvider } from '@/contexts/identity';
import { GateProvider } from '@/contexts/gate';
import { SessionProvider } from '@/contexts/session';
import { Toaster } from 'sonner';
import { registerQueryClient } from '@/lib/store';
import { App } from './app';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      staleTime: 30_000,
    },
  },
});

registerQueryClient(queryClient);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <ThirdwebProvider>
        <ChainProvider>
          <IdentityProvider>
            <SessionProvider>
              <GateProvider>
                <App />
              </GateProvider>
              <Toaster
                position="top-right"
                theme="dark"
                offset={{ top: 'calc(var(--header-height) + 10px)', right: 12 }}
                mobileOffset={{ top: 'calc(var(--header-height) + 8px)', right: 8, left: 8 }}
                toastOptions={{
                  style: {
                    background: 'var(--surface)',
                    color: 'var(--text)',
                    border: '1px solid var(--border-bright)',
                    borderRadius: '2px',
                    fontFamily: 'var(--font-mono)',
                    fontSize: '12px',
                  },
                }}
              />
            </SessionProvider>
          </IdentityProvider>
        </ChainProvider>
      </ThirdwebProvider>
    </QueryClientProvider>
  </React.StrictMode>
);
