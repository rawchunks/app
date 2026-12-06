import type { Account } from 'thirdweb/wallets';
import type { FacilitatorChain } from '@compose-market/sdk/chains';
import { getSwigWalletAddress } from '@swig-wallet/kit';
import { compose } from '../api/compose';
import { isTestnet } from '../chain/registry';
import {
  deriveSwigConfigAddress,
  deriveSwigId,
  deriveSwigWalletAddress,
  recoverEvmSecp256k1Pubkey,
  SWIG_AUTH_SIGN_MESSAGE,
} from './account';
import {
  buildSelfFundedCreateSwigTransaction,
  buildUsdcFundedCreateSwigTransaction,
  createSolanaRpcFromNetwork,
  fetchSwigAccount,
  readSvmTokenBalance,
  SVM_ACTIVATION_MINIMUM_LAMPORTS,
} from './swig';

export interface SolanaActivationResult {
  signature: string;
  confirmed: boolean;
  reimbursementLamports: bigint;
}

const activationDependencies = {
  rpc: createSolanaRpcFromNetwork,
  config: deriveSwigConfigAddress,
  deriveWallet: deriveSwigWalletAddress,
  fetch: fetchSwigAccount,
  wallet: getSwigWalletAddress,
  balance: readSvmTokenBalance,
  pubkey: recoverEvmSecp256k1Pubkey,
  selfFunded: buildSelfFundedCreateSwigTransaction,
  usdcFunded: buildUsdcFundedCreateSwigTransaction,
  feePayer: () => compose.svm.feePayer(),
  relay: (input: Parameters<typeof compose.svm.relay>[0]) => compose.svm.relay(input),
};

export function createActivationService(deps = activationDependencies) {
  const pending = new Map<string, Promise<SolanaActivationResult | null>>();
  return function activate(input: {
    chain: FacilitatorChain;
    signer: Account;
    walletAddress: string;
    assertCurrent: () => void;
    onFunding?: (balance: bigint) => void;
  }): Promise<SolanaActivationResult | null> {
    const { chain, signer, walletAddress, assertCurrent } = input;
    assertCurrent();
    const key = `${signer.address.toLowerCase()}:${chain.network}:${chain.rpcUrl}:${chain.assetAddress}:${walletAddress}`;
    const existingPromise = pending.get(key);
    if (existingPromise) {
      return existingPromise.then((result) => {
        assertCurrent();
        return result;
      });
    }

    const operation = (async () => {
      const rpc = deps.rpc(chain.network, chain.rpcUrl);
      const config = await deps.config(signer.address);
      assertCurrent();
      const derivedWallet = await deps.deriveWallet(signer.address);
      assertCurrent();
      if (derivedWallet !== walletAddress) {
        throw new Error('Derived Swig wallet does not match the selected Solana address');
      }
      const verify = async (swig: NonNullable<Awaited<ReturnType<typeof fetchSwigAccount>>>) => {
        if ((await deps.wallet(swig)) !== walletAddress) {
          throw new Error('Swig wallet does not match the selected Solana address');
        }
        if (!swig.findRolesBySecp256k1SignerAddress(signer.address).length) {
          throw new Error('The admin signer has no role on the Swig account');
        }
      };
      const swig = await deps.fetch(rpc, config);
      assertCurrent();
      if (swig) {
        await verify(swig);
        assertCurrent();
        return null;
      }

      const balance = (await rpc.getBalance(walletAddress as any).send()).value;
      assertCurrent();
      input.onFunding?.(balance);
      const useUsdc = balance < SVM_ACTIVATION_MINIMUM_LAMPORTS && !isTestnet(chain);
      const availableUsdc = useUsdc
        ? await deps.balance({ owner: walletAddress as any, mint: chain.assetAddress, rpc })
        : 0n;
      assertCurrent();
      if (balance < SVM_ACTIVATION_MINIMUM_LAMPORTS && availableUsdc === 0n) {
        throw new Error(`Fund Solana account ${walletAddress} with at least 0.05 SOL before activation`);
      }
      const { feePayer } = await deps.feePayer();
      assertCurrent();
      const signature = await signer.signMessage({ message: SWIG_AUTH_SIGN_MESSAGE });
      assertCurrent();
      const evmPubkey = await deps.pubkey(signature, SWIG_AUTH_SIGN_MESSAGE);
      assertCurrent();
      const signMessage = async (message: Uint8Array) => {
        assertCurrent();
        const signed = await signer.signMessage({ message: { raw: message } });
        assertCurrent();
        return signed;
      };
      const args = {
        swigId: deriveSwigId(signer.address),
        evmPubkey,
        feePayer: feePayer as any,
        usdcMint: chain.assetAddress,
        rpc,
        signMessage,
      };
      const activation = useUsdc
        ? await deps.usdcFunded({ ...args, availableUsdc, network: chain.network })
        : await deps.selfFunded(args);
      assertCurrent();
      const relayed = await deps.relay({
        unsignedTransaction: activation.unsignedTransaction,
        network: chain.network,
      });
      assertCurrent();
      if (!relayed.confirmed) throw new Error('Solana activation is awaiting confirmation');
      const created = await deps.fetch(rpc, config);
      assertCurrent();
      if (!created) throw new Error('Solana account creation relayed but Swig account was not found');
      await verify(created);
      assertCurrent();
      return { ...relayed, reimbursementLamports: activation.reimbursementLamports };
    })();
    pending.set(key, operation);
    void operation
      .finally(() => {
        if (pending.get(key) === operation) pending.delete(key);
      })
      .catch(() => undefined);
    return operation;
  };
}

export const activateSolanaAccount = createActivationService();
