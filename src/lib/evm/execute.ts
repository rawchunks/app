import {
  sendAndConfirmTransaction,
  simulateTransaction,
  type Chain,
  type PreparedTransaction,
} from 'thirdweb';
import type { Account } from 'thirdweb/wallets';
import { prepareTempoTransaction } from './tempo';
import type { SmartAccountAdminWallet } from './wallet';

export interface EvmExecutionContext {
  chain: Chain;
  account: Account;
  adminWallet?: SmartAccountAdminWallet;
  assertCurrent: () => void;
}

export async function prepareEvmTransaction(
  context: EvmExecutionContext,
  transaction: PreparedTransaction<any>,
): Promise<{ account: Account; transaction: PreparedTransaction<any> }> {
  context.assertCurrent();
  if (context.chain.id === 42431 && context.adminWallet) {
    const admin = context.adminWallet.getAccount();
    if (!admin) throw new Error('The admin signer is not ready');
    return prepareTempoTransaction(
      {
        chain: context.chain,
        admin,
        adminWallet: context.adminWallet,
        accountAddress: context.account.address,
        assertCurrent: context.assertCurrent,
      },
      transaction,
    );
  }
  return { account: context.account, transaction };
}

export async function executeEvmTransaction(
  context: EvmExecutionContext,
  transaction: PreparedTransaction<any>,
) {
  const prepared = await prepareEvmTransaction(context, transaction);
  await simulateTransaction(prepared);
  context.assertCurrent();
  const receipt = await sendAndConfirmTransaction(prepared);
  context.assertCurrent();
  return receipt;
}
