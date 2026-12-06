import type { Account, Wallet } from 'thirdweb/wallets';

export type SmartAccountAdminWallet = Pick<Wallet, 'getAccount'>;

export function getSmartAccountAdminWallet(
  activeWallet?: Wallet | null,
  activeAccount?: Account | null,
  adminWallet?: Wallet | null,
): SmartAccountAdminWallet | undefined {
  const directAdmin = activeWallet?.getAdminAccount?.();
  if (
    directAdmin &&
    (!activeAccount || directAdmin.address.toLowerCase() !== activeAccount.address.toLowerCase())
  ) {
    return {
      getAccount: () => activeWallet?.getAdminAccount?.(),
    };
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
