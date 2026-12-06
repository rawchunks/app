import { useContext } from 'react';
import { IdentityContext, type IdentityContextValue } from '@/contexts/identity';

export type { IdentityContextValue };

export function useIdentity(): IdentityContextValue {
  const context = useContext(IdentityContext);
  if (!context) {
    throw new Error('useIdentity must be used within an IdentityProvider');
  }
  return context;
}

export const useAddress = useIdentity;
export const useSelectedUserAddress = useIdentity;
