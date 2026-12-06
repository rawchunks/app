import { createThirdwebClient, type ThirdwebClient } from 'thirdweb';

function resolveClientId(): string {
  const metaEnv = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env;
  const procEnv = typeof process !== 'undefined' ? process.env : undefined;
  const clientId = (metaEnv?.VITE_THIRDWEB_CLIENT_ID ?? procEnv?.VITE_THIRDWEB_CLIENT_ID ?? '').trim();
  if (!clientId) {
    throw new Error('VITE_THIRDWEB_CLIENT_ID is required');
  }
  return clientId;
}

export const thirdwebClient: ThirdwebClient = createThirdwebClient({
  clientId: resolveClientId(),
});
