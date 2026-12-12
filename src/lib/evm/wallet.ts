import type { Account, Wallet } from 'thirdweb/wallets';

export type SmartAccountAdminWallet = Pick<Wallet, 'getAccount'>;

const adminWalletCache = new WeakMap<Wallet, SmartAccountAdminWallet>();

export function getSmartAccountAdminWallet(
  activeWallet?: Wallet | null,
  activeAccount?: Account | null,
  adminWallet?: Wallet | null,
): SmartAccountAdminWallet | undefined {
  const directAdmin = activeWallet?.getAdminAccount?.();
  if (
    activeWallet &&
    directAdmin &&
    (!activeAccount || directAdmin.address.toLowerCase() !== activeAccount.address.toLowerCase())
  ) {
    let wrapper = adminWalletCache.get(activeWallet);
    if (!wrapper) {
      wrapper = {
        getAccount: () => activeWallet.getAdminAccount?.(),
      };
      adminWalletCache.set(activeWallet, wrapper);
    }
    return wrapper;
  }
  const fallbackAdmin =
    adminWallet && adminWallet !== activeWallet ? adminWallet.getAccount?.() : undefined;
  if (
    fallbackAdmin &&
    (!activeAccount || fallbackAdmin.address.toLowerCase() !== activeAccount.address.toLowerCase())
  ) {
    return adminWallet ?? undefined;
  }
  return undefined;
}
