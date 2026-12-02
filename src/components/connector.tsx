import { useEffect, useMemo, useRef, useState } from "react";
import { PayPalScriptProvider, usePayPalScriptReducer } from '@paypal/react-paypal-js';
import { useActiveAccount } from "thirdweb/react";
import { toast } from "sonner";
import { useSession } from '@/hooks/use-session';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { creditLabel, creditsApi, formatCredits, formatDollars, purchaseCacheKey, type CheckoutIntent } from '@/lib/credits';
import { Button } from '@/components/button';
import type { Account, Wallet as ThirdwebWallet } from "thirdweb/wallets";
import { Bridge, getContract, readContract, prepareContractCall, prepareTransaction, encode, sendAndConfirmTransaction, type Chain, type PreparedTransaction } from "thirdweb";
import { allowance, approve, balanceOf } from "thirdweb/extensions/erc20";
import { createPublicClient, createWalletClient, encodeFunctionData, hexToBytes, http, parseEventLogs, type Transport } from "viem";
import { entryPoint06Abi, getUserOperationHash } from "viem/account-abstraction";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { tempoModerato } from "viem/chains";
import { withRelay } from "viem/tempo";
import { ShieldCheck, CreditCard } from "lucide-react";
import type { NetworkId } from "@compose-market/sdk/chains";
import { useChain } from "@/contexts/network";
import { evmChainId, getChainByNetwork, getEvmChainObject, isEvmNetwork, isMainnet, isSolanaNetwork, thirdwebClient } from "@/lib/chains";
import { getSmartAccountAdminWallet, setStorageItemWithEviction, type SmartAccountAdminWallet } from "@/lib/cache";
import { openGate } from "@/lib/gate";
import { cn } from "@/lib/utils";

export { getSmartAccountAdminWallet, type SmartAccountAdminWallet };

const TEMPO_ACCOUNT_FACTORY = "0x85e23b94e7F5E9cC1fF78BCe78cfb15B81f0DF00";
const TEMPO_ENTRY_POINT = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789";

type TempoAccountInput = {
  chain: Chain; admin: Account; adminWallet: Pick<ThirdwebWallet, "getAccount">; accountAddress: string;
  assertCurrent: () => void;
};

async function prepareTempoAccount(input: TempoAccountInput) {
  const { chain, admin, assertCurrent } = input;
  if (chain.id !== 42431 || !chain.rpc) throw new Error("Tempo Moderato configuration is unavailable");
  const rpc = createPublicClient({ transport: http(chain.rpc) });
  const check = () => {
    assertCurrent();
    if (input.adminWallet.getAccount()?.address.toLowerCase() !== admin.address.toLowerCase()) {
      throw new Error("The admin signer changed; retry session creation");
    }
  };
  const factory = getContract({ client: thirdwebClient, chain, address: TEMPO_ACCOUNT_FACTORY });
  const smart = getContract({ client: thirdwebClient, chain, address: input.accountAddress });
  check();
  if (await rpc.getChainId() !== chain.id) throw new Error("The Tempo RPC returned another network");
  const factoryCode = await rpc.getCode({ address: TEMPO_ACCOUNT_FACTORY });
  check();
  if (!factoryCode || factoryCode === "0x") throw new Error("Account factory is not deployed on Tempo Moderato");
  const predicted = await readContract({ contract: factory, method: "function getAddress(address, bytes) view returns (address)", params: [admin.address, "0x"] });
  check();
  if (predicted.toLowerCase() !== input.accountAddress.toLowerCase()) throw new Error("The derived Tempo smart account differs from the universal EVM address");
  const entryCode = await rpc.getCode({ address: TEMPO_ENTRY_POINT });
  check();
  if (!entryCode || entryCode === "0x") throw new Error("The canonical EntryPoint is not deployed on Tempo Moderato");
  const code = await rpc.getCode({ address: input.accountAddress as `0x${string}` });
  check();
  const deployed = Boolean(code && code !== "0x");
  if (deployed) {
    const isAdmin = await readContract({ contract: smart, method: "function isAdmin(address) view returns (bool)", params: [admin.address] });
    check();
    if (!isAdmin) throw new Error("The signer is not an admin of the Tempo smart account");
  }
  // The admin signs the ERC-4337 operation. An ephemeral broadcaster signs only
  // its Tempo envelope; Tempo's public testnet sponsor pays that envelope's fee.
  const broadcaster = privateKeyToAccount(generatePrivateKey());
  const guarded = (url: string): Transport => options => {
    const transport = http(url, { retryCount: 0 })(options);
    const request: typeof transport.request = async (request, requestOptions) => {
      check();
      const result = await transport.request(request, requestOptions);
      check();
      if (request.method === "eth_fillTransaction") {
        const filled = result as { tx?: { chainId?: string } };
        if (!filled.tx?.chainId || Number(BigInt(filled.tx.chainId)) !== chain.id) {
          throw new Error("The Tempo sponsor returned another network");
        }
      }
      return result as never;
    };
    return { ...transport, request };
  };
  const relay = createWalletClient({
    account: broadcaster, chain: tempoModerato,
    transport: withRelay(guarded(chain.rpc), guarded("https://sponsor.moderato.tempo.xyz"))
  });
  let operationHash: `0x${string}` | undefined;
  const sender: Account = {
    ...admin,
    address: broadcaster.address,
    sendTransaction: async tx => {
      check();
      if (tx.chainId !== chain.id) throw new Error("The Tempo transaction uses another network");
      if (!operationHash || tx.to?.toLowerCase() !== TEMPO_ENTRY_POINT.toLowerCase()) throw new Error("The Tempo smart-account operation is missing");
      const transactionHash = await relay.sendTransaction({
        to: TEMPO_ENTRY_POINT, data: tx.data,
        gas: tx.gas, feePayer: true
      });
      check();
      const receipt = await rpc.waitForTransactionReceipt({ hash: transactionHash, timeout: 120_000 });
      check();
      if (receipt.status !== "success") throw new Error("Tempo smart-account transaction reverted");
      const event = parseEventLogs({ abi: entryPoint06Abi, logs: receipt.logs, eventName: "UserOperationEvent" })
        .find(log => log.address.toLowerCase() === TEMPO_ENTRY_POINT.toLowerCase()
          && log.args.userOpHash === operationHash && log.args.sender.toLowerCase() === input.accountAddress.toLowerCase());
      if (!event?.args.success) throw new Error("Tempo smart-account operation failed");
      return { transactionHash };
    },
  };
  const prepare = async (callData: `0x${string}`) => {
    check();
    const nonce = await rpc.readContract({
      address: TEMPO_ENTRY_POINT, abi: entryPoint06Abi,
      functionName: "getNonce", args: [input.accountAddress as `0x${string}`, 0n]
    });
    const initCode = deployed ? "0x" as const : TEMPO_ACCOUNT_FACTORY + (await encode(prepareContractCall({
      contract: factory, method: "function createAccount(address, bytes) returns (address)", params: [admin.address, "0x"]
    }))).slice(2);
    check();
    // Native ETH prefunding is unavailable on Tempo. Only the outer Tempo
    // envelope has fees; the EntryPoint operation has zero native gas price.
    const operation = {
      sender: input.accountAddress as `0x${string}`, nonce, initCode: initCode as `0x${string}`, callData,
      callGasLimit: 3_000_000n, verificationGasLimit: 6_000_000n, preVerificationGas: 100_000n,
      maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, paymasterAndData: "0x" as const, signature: "0x" as `0x${string}`
    };
    operationHash = getUserOperationHash({
      chainId: chain.id, entryPointAddress: TEMPO_ENTRY_POINT,
      entryPointVersion: "0.6", userOperation: operation
    });
    operation.signature = await admin.signMessage({ message: { raw: hexToBytes(operationHash) }, chainId: chain.id });
    check();
    return prepareTransaction({
      client: thirdwebClient, chain, to: TEMPO_ENTRY_POINT,
      data: encodeFunctionData({ abi: entryPoint06Abi, functionName: "handleOps", args: [[operation], broadcaster.address] })
    });
  };
  const send = async (transaction: PreparedTransaction) => {
    check();
    const receipt = await sendAndConfirmTransaction({ account: sender, transaction: await prepare(await encode(transaction)) });
    check();
    if (receipt.status !== "success") throw new Error("Tempo account or approval transaction reverted");
  };
  return { sender, smart, check, send, prepare, deployed };
}

export async function prepareTempoTransaction(input: TempoAccountInput, transaction: PreparedTransaction<any>): Promise<{ account: Account; transaction: PreparedTransaction<any> }> {
  input.assertCurrent();
  if (transaction.chain.id !== input.chain.id || transaction.chain.rpc !== input.chain.rpc) throw new Error("The contract transaction uses another network configuration");
  const { sender, smart, check, prepare } = await prepareTempoAccount(input);
  const [data, to, value] = await Promise.all([
    encode(transaction),
    typeof transaction.to === "function" ? transaction.to() : transaction.to,
    typeof transaction.value === "function" ? transaction.value() : transaction.value,
  ]);
  check();
  if (!to) throw new Error("The contract transaction target is missing");
  return {
    account: sender, transaction: await prepare(await encode(prepareContractCall({
      contract: smart,
      method: "function execute(address, uint256, bytes)", params: [to, value ?? 0n, data]
    })))
  };
}

export async function approveTempoSession(input: TempoAccountInput & { asset: string; spender: string; amount: bigint }): Promise<void> {
  const { smart, check, send, deployed } = await prepareTempoAccount(input);
  const token = getContract({ client: thirdwebClient, chain: input.chain, address: input.asset });
  const approved = deployed ? await allowance({ contract: token, owner: input.accountAddress, spender: input.spender }) : 0n;
  check();
  if (approved < input.amount) {
    const data = await encode(approve({ contract: token, spender: input.spender, amountWei: input.amount }));
    check();
    await send(prepareContractCall({ contract: smart, method: "function execute(address, uint256, bytes)", params: [input.asset, 0n, data] }));
    if (await allowance({ contract: token, owner: input.accountAddress, spender: input.spender }) < input.amount) throw new Error("Tempo session spending approval was not applied onchain");
  }
  check();
}

function formatPayPalError(error: unknown, fallback = 'Card payment failed'): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return fallback;
}

const PAYPAL_STYLE_VARS: Record<string, Record<string, string>> = {
  body: {
    padding: '--paypal-card-body-padding',
    background: '--paypal-card-bg',
  },
  input: {
    background: '--paypal-card-bg',
    color: '--paypal-card-color',
    border: '--paypal-card-border',
    'border-radius': '--paypal-card-radius',
    'box-shadow': '--paypal-card-shadow-none',
    outline: '--paypal-card-outline-none',
    'font-family': '--paypal-card-font-family',
    'font-size': '--paypal-card-font-size',
    'font-weight': '--paypal-card-font-weight',
    'line-height': '--paypal-card-line-height',
    'letter-spacing': '--paypal-card-letter-spacing',
    padding: '--paypal-card-padding',
    height: '--paypal-card-height',
    transition: '--paypal-card-transition',
  },
  'input.card-field-number.display-icon': {
    'padding-left': '--paypal-card-icon-padding-left',
  },
  '::placeholder': {
    color: '--paypal-card-placeholder-color',
    opacity: '--paypal-card-placeholder-opacity',
  },
  ':hover': {
    border: '--paypal-card-border-hover',
  },
  ':focus': {
    background: '--paypal-card-bg',
    color: '--paypal-card-color',
    border: '--paypal-card-border-focus',
    'box-shadow': '--paypal-card-shadow-focus',
    outline: '--paypal-card-outline-none',
  },
  '.valid': {
    color: '--paypal-card-color',
  },
  '.invalid': {
    color: '--paypal-card-color-invalid',
    border: '--paypal-card-border-invalid',
    'box-shadow': '--paypal-card-shadow-none',
  },
  ':focus.invalid': {
    color: '--paypal-card-color',
    border: '--paypal-card-border-invalid',
    'box-shadow': '--paypal-card-shadow-invalid',
    outline: '--paypal-card-outline-none',
  },
};

function readPayPalCardStyle(element: HTMLElement): Record<string, Record<string, string>> {
  const computed = window.getComputedStyle(element);
  const style: Record<string, Record<string, string>> = {};
  for (const [selector, rules] of Object.entries(PAYPAL_STYLE_VARS)) {
    const resolved: Record<string, string> = {};
    for (const [prop, variable] of Object.entries(rules)) {
      const value = computed.getPropertyValue(variable).trim();
      if (value) resolved[prop] = value;
    }
    if (Object.keys(resolved).length > 0) style[selector] = resolved;
  }
  return style;
}

export interface PayPalCardFieldsProps {
  createOrder: () => Promise<string>;
  onApprove: (data: { orderID: string; liabilityShift?: string }) => Promise<void> | void;
  onError: (message: string | null) => void;
  onCancel: () => void;
  cancelLabel?: string;
  submitLabel: string;
  submitVariant?: 'primary' | 'accent';
  disabled?: boolean;
  error?: string | null;
  notice?: string;
  showBrand?: boolean;
}

function PayPalCardFieldsInner({
  createOrder,
  onApprove,
  onError,
  onCancel,
  cancelLabel = 'CANCEL',
  submitLabel,
  submitVariant = 'primary',
  disabled = false,
  error = null,
  notice = '1 Credit = $0.01 USD.',
}: PayPalCardFieldsProps) {
  const [{ isPending, isResolved, isRejected }] = usePayPalScriptReducer();
  const formRef = useRef<HTMLDivElement | null>(null);
  const nameSlotRef = useRef<HTMLDivElement | null>(null);
  const numberSlotRef = useRef<HTMLDivElement | null>(null);
  const expirySlotRef = useRef<HTMLDivElement | null>(null);
  const cvvSlotRef = useRef<HTMLDivElement | null>(null);
  const cardFieldsRef = useRef<NonNullable<NonNullable<Window['paypal']>['CardFields']> extends (...args: any[]) => infer R ? R | null : null>(null);
  const renderPromiseRef = useRef<Promise<unknown> | null>(null);
  const submittingRef = useRef(false);
  const orderInFlightRef = useRef<Promise<string> | null>(null);
  const [fieldsReady, setFieldsReady] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const callbacksRef = useRef({ createOrder, onApprove, onError });
  callbacksRef.current = { createOrder, onApprove, onError };

  useEffect(() => {
    if (!isResolved) {
      setFieldsReady(false);
      renderPromiseRef.current = null;
      return;
    }
    const formEl = formRef.current;
    const nameSlot = nameSlotRef.current;
    const numberSlot = numberSlotRef.current;
    const expirySlot = expirySlotRef.current;
    const cvvSlot = cvvSlotRef.current;
    if (!formEl || !nameSlot || !numberSlot || !expirySlot || !cvvSlot) return;

    let cancelled = false;
    const renderedFields: Array<{ close: () => Promise<void> }> = [];

    const cardFieldsFactory = window.paypal?.CardFields;
    if (!cardFieldsFactory) {
      callbacksRef.current.onError('Card checkout could not load.');
      return;
    }
    try {
      const instance = cardFieldsFactory({
        style: readPayPalCardStyle(formEl),
        inputEvents: {
          onChange: () => {
            callbacksRef.current.onError(null);
          },
        },
        createOrder: () => {
          if (!orderInFlightRef.current) {
            orderInFlightRef.current = Promise.resolve()
              .then(() => callbacksRef.current.createOrder())
              .finally(() => {
                orderInFlightRef.current = null;
              });
          }
          return orderInFlightRef.current;
        },
        onApprove: async (data) => {
          try {
            await callbacksRef.current.onApprove(data);
          } catch (cause) {
            callbacksRef.current.onError(formatPayPalError(cause));
          }
        },
        onError: (cause) => {
          callbacksRef.current.onError(formatPayPalError(cause));
        },
      });

      if (!instance.isEligible()) {
        callbacksRef.current.onError('Card checkout is not available right now.');
        return;
      }

      cardFieldsRef.current = instance;

      const nameHost = document.createElement('div');
      const numberHost = document.createElement('div');
      const expiryHost = document.createElement('div');
      const cvvHost = document.createElement('div');

      nameSlot.replaceChildren(nameHost);
      numberSlot.replaceChildren(numberHost);
      expirySlot.replaceChildren(expiryHost);
      cvvSlot.replaceChildren(cvvHost);

      const fieldStyleOptions = { disablePrerender: true };
      const nameField = instance.NameField({
        placeholder: 'CARDHOLDER NAME',
        styleOptions: fieldStyleOptions,
      } as Parameters<typeof instance.NameField>[0]);
      const numberField = instance.NumberField({
        placeholder: '0000 0000 0000 0000',
        styleOptions: fieldStyleOptions,
      } as Parameters<typeof instance.NumberField>[0]);
      const expiryField = instance.ExpiryField({
        placeholder: 'MM / YY',
        styleOptions: fieldStyleOptions,
      } as Parameters<typeof instance.ExpiryField>[0]);
      const cvvField = instance.CVVField({
        placeholder: 'CVV',
        styleOptions: fieldStyleOptions,
      } as Parameters<typeof instance.CVVField>[0]);

      renderedFields.push(nameField, numberField, expiryField, cvvField);

      const renderPromise = Promise.all([
        nameField.render(nameHost),
        numberField.render(numberHost),
        expiryField.render(expiryHost),
        cvvField.render(cvvHost),
      ]);
      renderPromiseRef.current = renderPromise;

      void renderPromise
        .then(() => {
          if (!cancelled) setFieldsReady(true);
        })
        .catch((cause) => {
          if (!cancelled) callbacksRef.current.onError(formatPayPalError(cause, 'Failed to initialize card fields'));
        });
    } catch (cause) {
      if (!cancelled) callbacksRef.current.onError(formatPayPalError(cause, 'Failed to initialize card checkout'));
    }

    return () => {
      cancelled = true;
      cardFieldsRef.current = null;
      renderPromiseRef.current = null;
      setFieldsReady(false);
      for (const field of renderedFields) {
        void field.close().catch(() => { });
      }
      nameSlot.replaceChildren();
      numberSlot.replaceChildren();
      expirySlot.replaceChildren();
      cvvSlot.replaceChildren();
    };
  }, [isResolved]);

  const handleSubmit = async () => {
    if (submittingRef.current || submitting || disabled) return;
    submittingRef.current = true;
    callbacksRef.current.onError(null);
    setSubmitting(true);
    try {
      if (renderPromiseRef.current) {
        await renderPromiseRef.current;
      }
      const form = cardFieldsRef.current;
      if (!form) {
        callbacksRef.current.onError('Card form is still loading. Try again.');
        return;
      }
      const state = await form.getState().catch(() => null);
      if (state && !state.isFormValid) {
        callbacksRef.current.onError('Enter a valid card number, expiration date, and security code.');
        return;
      }
      await form.submit();
    } catch (cause) {
      callbacksRef.current.onError(formatPayPalError(cause));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <>
      <div className="connector-card-form" ref={formRef} data-ready={fieldsReady || undefined}>
        <div className="connector-card-field-row connector-card-field-row-top">
          <div className="connector-card-field-group">
            <span className="connector-card-field-label">CARDHOLDER NAME</span>
            <div className="connector-card-field-slot" data-placeholder="CARDHOLDER NAME" ref={nameSlotRef} />
          </div>
          <div className="connector-card-field-group">
            <span className="connector-card-field-label">CARD NUMBER</span>
            <div className="connector-card-field-slot" data-placeholder="0000 0000 0000 0000" ref={numberSlotRef} />
          </div>
        </div>
        <div className="connector-card-field-row">
          <div className="connector-card-field-group">
            <span className="connector-card-field-label">EXPIRATION</span>
            <div className="connector-card-field-slot" data-placeholder="MM / YY" ref={expirySlotRef} />
          </div>
          <div className="connector-card-field-group">
            <span className="connector-card-field-label">SECURITY CODE (CVV)</span>
            <div className="connector-card-field-slot" data-placeholder="CVV" ref={cvvSlotRef} />
          </div>
        </div>
        {(isPending || (!fieldsReady && !isRejected && !error)) && (
          <div className="connector-card-status" role="status">
            LOADING CARD FORM...
          </div>
        )}
      </div>
      {notice && (
        <div className="session-notice-strip">
          <ShieldCheck className="session-notice-icon" size={14} />
          <span>{notice}</span>
        </div>
      )}
      {isRejected && (
        <div className="alert alert-error" role="alert">
          Card checkout could not load.
        </div>
      )}
      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}
      <div className="session-actions-footer">
        <div className="session-actions-btns">
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={submitting || disabled}>
            {cancelLabel}
          </Button>
          <Button
            variant={submitVariant}
            size="sm"
            className={submitVariant === 'primary' ? 'btn-solid' : undefined}
            disabled={submitting || disabled || isRejected}
            onClick={() => void handleSubmit()}
          >
            {submitting ? 'PROCESSING...' : submitLabel}
          </Button>
        </div>
      </div>
    </>
  );
}

export function PayPalCardFields(props: PayPalCardFieldsProps) {
  const { credits, creditsLoading } = useSession();
  const clientId = (import.meta.env.VITE_PAYPAL_CLIENT_ID || credits.paypalClientId || '').trim();
  const options = useMemo(
    () => ({
      clientId,
      components: 'card-fields',
      currency: 'USD',
      intent: 'capture',
    }),
    [clientId],
  );

  if (!clientId) {
    return (
      <>
        <div className="connector-card-form">
          {creditsLoading ? (
            <div className="connector-card-status" role="status">
              LOADING CARD FORM...
            </div>
          ) : (
            <div className="alert alert-error" role="alert">
              Card checkout is unavailable right now.
            </div>
          )}
        </div>
        {props.notice && (
          <div className="session-notice-strip">
            <ShieldCheck className="session-notice-icon" size={14} />
            <span>{props.notice}</span>
          </div>
        )}
        {props.error && (
          <div className="alert alert-error" role="alert">
            {props.error}
          </div>
        )}
        <div className="session-actions-footer">
          <div className="session-actions-btns">
            <Button variant="ghost" size="sm" onClick={props.onCancel} disabled={props.disabled}>
              {props.cancelLabel ?? 'CANCEL'}
            </Button>
            <Button variant={props.submitVariant ?? 'primary'} size="sm" disabled>
              {props.submitLabel}
            </Button>
          </div>
        </div>
      </>
    );
  }

  return (
    <PayPalScriptProvider options={options}>
      <PayPalCardFieldsInner {...props} />
    </PayPalScriptProvider>
  );
}

type Provider = 'stripe' | 'coinbase' | 'transak' | 'rampnow';

const PROVIDERS: readonly Provider[] = ['stripe', 'coinbase', 'transak', 'rampnow'];

export type Order = {
  operationId: string;
  chainId: number;
  tokenAddress: string;
  receiverAddress: string;
  amountAtomics: string;
  network: string;
};

export type Confirmation = {
  operationId: string;
  onrampId: string;
  transactionHash?: string;
  chainId?: number;
};

type Quote = { provider: Provider; currencyAmount: number };

async function pollOnramp(id: string, popup: Window | null, active: () => boolean) {
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 2500));
    if (!active()) throw new Error('Checkout cancelled');
    const status = await Bridge.Onramp.status({ id, client: thirdwebClient });
    if (status.status === 'COMPLETED') {
      popup?.close();
      const last = status.transactions.at(-1);
      return { transactionHash: last?.transactionHash, chainId: last?.chainId };
    }
    if (status.status === 'FAILED') {
      popup?.close();
      throw new Error('Card payment failed. Please try another card.');
    }
    if (popup && popup.closed && status.status === 'CREATED') {
      throw new Error('Card checkout window was closed before completion.');
    }
  }
  popup?.close();
  throw new Error('Card checkout timed out. Refresh to check status.');
}

async function executeBridgeSteps(
  steps: Array<{ transactions: PreparedTransaction[] }>,
  account: Account | undefined,
  active: () => boolean,
) {
  let finalTx: { transactionHash?: string; chainId?: number } = {};
  if (!steps.length) return finalTx;
  if (!account) throw new Error('Connect your account to finalize card settlement.');
  for (const step of steps) {
    for (const transaction of step.transactions) {
      if (!active()) throw new Error('Checkout cancelled');
      const receipt = await sendAndConfirmTransaction({ transaction, account });
      const chainId = transaction.chain.id;
      finalTx = { transactionHash: receipt.transactionHash, chainId };
      const deadline = Date.now() + 5 * 60 * 1000;
      while (Date.now() < deadline) {
        if (!active()) throw new Error('Checkout cancelled');
        const bridgeStatus = await Bridge.status({
          chainId,
          transactionHash: receipt.transactionHash,
          client: thirdwebClient,
        });
        if (bridgeStatus.status === 'COMPLETED') {
          const destTx = bridgeStatus.transactions.at(-1);
          if (destTx) finalTx = { transactionHash: destTx.transactionHash, chainId: destTx.chainId };
          break;
        }
        if (bridgeStatus.status === 'FAILED') {
          throw new Error('Card settlement failed.');
        }
        await new Promise(resolve => setTimeout(resolve, 2500));
      }
    }
  }
  return finalTx;
}

async function readOnChainUsdcBalance(params: {
  network: NetworkId;
  walletAddress: string;
  tokenAddress: string;
  rpcUrl?: string;
}): Promise<bigint> {
  if (isEvmNetwork(params.network)) {
    const chain = getEvmChainObject(params.network);
    if (!chain) return 0n;
    const contract = getContract({ client: thirdwebClient, chain, address: params.tokenAddress as `0x${string}` });
    return balanceOf({ contract, address: params.walletAddress as `0x${string}` });
  }
  if (isSolanaNetwork(params.network)) {
    if (!params.rpcUrl) return 0n;
    const { createSolanaRpcFromNetwork, readSvmTokenBalance } = await import("@/lib/svm/swig");
    const rpc = createSolanaRpcFromNetwork(params.network, params.rpcUrl);
    return readSvmTokenBalance({ owner: params.walletAddress as any, mint: params.tokenAddress, rpc });
  }
  return 0n;
}

async function waitForOnChainUsdc(params: {
  network: NetworkId;
  walletAddress: string;
  tokenAddress: string;
  rpcUrl?: string;
  minBalance: bigint;
  previousBalance: bigint;
  active: () => boolean;
}): Promise<bigint> {
  const deadline = Date.now() + 30_000;
  let latest = params.previousBalance;
  while (Date.now() < deadline && params.active()) {
    try {
      latest = await readOnChainUsdcBalance(params);
      if (latest >= params.minBalance || latest > params.previousBalance) {
        return latest;
      }
    } catch {
      // Wait for RPC confirmation
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  return latest;
}

function isSupportedCardNetwork(network: NetworkId | null): boolean {
  if (!network) return false;
  if (isMainnet()) return network === 'eip155:8453';
  return network === 'eip155:84532' || network === 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
}

export function ThirdwebCard({
  amountAtomics,
  receiverAddress,
  chainId,
  tokenAddress,
  createOrder,
  onComplete,
  onError,
  onCancel,
  cancelLabel = 'CANCEL',
  submitLabel,
  submitVariant = 'primary',
  disabled = false,
  error,
  notice = '1 Credit = $0.01 USD.',
  showBrand: _showBrand = true,
}: {
  amountAtomics: bigint;
  receiverAddress: string | null;
  chainId?: number;
  tokenAddress?: `0x${string}`;
  createOrder: () => Promise<Order>;
  onComplete: (confirmation: Confirmation) => Promise<void>;
  onError: (message: string | null) => void;
  onCancel: () => void;
  cancelLabel?: string;
  submitLabel: string;
  submitVariant?: 'primary' | 'accent';
  disabled?: boolean;
  error: string | null;
  notice?: string;
  showBrand?: boolean;
}) {
  const account = useActiveAccount();
  const [bestQuote, setBestQuote] = useState<Quote | null>(null);
  const [loadingQuotes, setLoadingQuotes] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [checkoutUrl, setCheckoutUrl] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const hasValidQuoteParams = Boolean(
    chainId &&
    tokenAddress &&
    receiverAddress &&
    /^0x[a-fA-F0-9]{40}$/.test(receiverAddress) &&
    amountAtomics > 0n,
  );

  useEffect(() => {
    if (!hasValidQuoteParams || !chainId || !tokenAddress || !receiverAddress) {
      setBestQuote(null);
      setLoadingQuotes(false);
      return;
    }
    let cancelled = false;
    setLoadingQuotes(true);
    void Promise.allSettled(
      PROVIDERS.map(async (provider) => {
        const prepared = await Bridge.Onramp.prepare({
          client: thirdwebClient,
          onramp: provider,
          chainId,
          tokenAddress,
          receiver: receiverAddress as `0x${string}`,
          amount: amountAtomics,
          currency: 'USD',
        });
        const amount = Number(prepared.currencyAmount);
        return { provider, currencyAmount: Number.isFinite(amount) ? amount : 0 };
      }),
    ).then(results => {
      if (cancelled) return;
      const available = results
        .filter((r): r is PromiseFulfilledResult<Quote> => r.status === 'fulfilled')
        .map(r => r.value);
      const priced = available
        .filter(q => q.currencyAmount > 0)
        .sort((a, b) => a.currencyAmount - b.currencyAmount);
      setBestQuote(priced[0] ?? available[0] ?? null);
      setLoadingQuotes(false);
    });
    return () => { cancelled = true; };
  }, [amountAtomics, chainId, receiverAddress, tokenAddress, hasValidQuoteParams]);

  const handleSubmit = async () => {
    if (submittingRef.current || disabled || !bestQuote) return;
    submittingRef.current = true;
    setSubmitting(true);
    setCheckoutUrl(null);
    onError(null);
    const popup = typeof window !== 'undefined'
      ? window.open('about:blank', 'rawchunks_card_checkout', 'width=480,height=720')
      : null;
    try {
      const order = await createOrder();
      const prepared = await Bridge.Onramp.prepare({
        client: thirdwebClient,
        onramp: bestQuote.provider,
        chainId: order.chainId,
        tokenAddress: order.tokenAddress as `0x${string}`,
        receiver: order.receiverAddress as `0x${string}`,
        amount: BigInt(order.amountAtomics),
        currency: 'USD',
        purchaseData: { operationId: order.operationId },
      });
      if (popup && !popup.closed) {
        popup.location.href = prepared.link;
      } else {
        setCheckoutUrl(prepared.link);
      }
      const onrampResult = await pollOnramp(prepared.id, popup, () => mountedRef.current);
      const bridgeResult = await executeBridgeSteps(
        prepared.steps ?? [],
        account,
        () => mountedRef.current,
      );
      await onComplete({
        operationId: order.operationId,
        onrampId: prepared.id,
        transactionHash: bridgeResult.transactionHash ?? onrampResult.transactionHash,
        chainId: bridgeResult.chainId ?? onrampResult.chainId ?? order.chainId,
      });
    } catch (cause) {
      popup?.close();
      onError(cause instanceof Error ? cause.message : 'Card checkout failed. Please try again.');
    } finally {
      setCheckoutUrl(null);
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const unavailable = !loadingQuotes && !bestQuote;

  return (
    <>
      <div className="connector-card-form" data-ready={!loadingQuotes || undefined}>
        {loadingQuotes ? (
          <div className="connector-card-status" role="status">
            LOADING CARD CHECKOUT...
          </div>
        ) : submitting ? (
          <div className="connector-card-status" role="status">
            {checkoutUrl ? (
              <a href={checkoutUrl} target="_blank" rel="noreferrer" className="underline">
                OPEN CARD CHECKOUT
              </a>
            ) : (
              'CONFIRMING CARD PAYMENT...'
            )}
          </div>
        ) : bestQuote && bestQuote.currencyAmount > 0 ? (
          <div className="session-balance-strip">
            <span className="session-balance-chain">ESTIMATED TOTAL</span>
            <span className="session-balance-val">
              ~${bestQuote.currencyAmount.toFixed(2)} USD
            </span>
          </div>
        ) : null}
      </div>
      {notice && (
        <div className="session-notice-strip">
          <ShieldCheck className="session-notice-icon" size={14} />
          <span>{notice}</span>
        </div>
      )}
      {unavailable && !error && (
        <div className="alert alert-error" role="alert">
          Card checkout is unavailable for this amount right now.
        </div>
      )}
      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}
      <div className="session-actions-footer">
        <div className="session-actions-btns">
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={submitting || disabled}>
            {cancelLabel}
          </Button>
          <Button
            variant={submitVariant}
            size="sm"
            className={submitVariant === 'primary' ? 'btn-solid' : undefined}
            disabled={submitting || disabled || loadingQuotes || unavailable}
            onClick={() => void handleSubmit()}
          >
            {submitting ? 'PROCESSING...' : submitLabel}
          </Button>
        </div>
      </div>
    </>
  );
}

export interface CardRailProps {
  amountAtomics: bigint;
  receiverAddress: string | null;
  chainId?: number;
  tokenAddress?: `0x${string}`;
  createMainnetOrder: () => Promise<Order>;
  onCompleteMainnet: (confirmation: Confirmation) => Promise<void>;
  createTestnetOrder: () => Promise<string>;
  onApproveTestnet: (data: { orderID: string; liabilityShift?: string }) => Promise<void> | void;
  onError: (message: string | null) => void;
  onCancel: () => void;
  cancelLabel?: string;
  submitLabel: string;
  submitVariant?: 'primary' | 'accent';
  disabled?: boolean;
  error: string | null;
  notice?: string;
  showBrand?: boolean;
}

export function CardRail({
  amountAtomics,
  receiverAddress,
  chainId,
  tokenAddress,
  createMainnetOrder,
  onCompleteMainnet,
  createTestnetOrder,
  onApproveTestnet,
  onError,
  onCancel,
  cancelLabel = 'CANCEL',
  submitLabel,
  submitVariant = 'primary',
  disabled = false,
  error,
  notice,
  showBrand,
}: CardRailProps) {
  if (isMainnet()) {
    return (
      <ThirdwebCard
        amountAtomics={amountAtomics}
        receiverAddress={receiverAddress}
        chainId={chainId}
        tokenAddress={tokenAddress}
        createOrder={createMainnetOrder}
        onComplete={onCompleteMainnet}
        onError={onError}
        onCancel={onCancel}
        cancelLabel={cancelLabel}
        submitLabel={submitLabel}
        submitVariant={submitVariant}
        disabled={disabled}
        error={error}
        notice={notice}
        showBrand={showBrand}
      />
    );
  }
  return (
    <PayPalCardFields
      createOrder={createTestnetOrder}
      onApprove={onApproveTestnet}
      onError={onError}
      onCancel={onCancel}
      cancelLabel={cancelLabel}
      submitLabel={submitLabel}
      submitVariant={submitVariant}
      disabled={disabled}
      error={error}
      notice={notice}
      showBrand={showBrand}
    />
  );
}

export function CardCheckout({
  intent: effectiveIntent = { kind: 'balance' },
  version = 0,
  cancelLabel = 'CANCEL',
  compact = false,
  showBrand: _showBrand,
  onComplete,
  onCancel,
  onAuthRedirect,
}: {
  intent?: CheckoutIntent;
  version?: number;
  cancelLabel?: string;
  compact?: boolean;
  showBrand?: boolean;
  onComplete: () => void;
  onCancel: () => void;
  onAuthRedirect?: () => void;
}) {
  const { session, credits, creditOwner, createSession, refreshSession, completeCreditPurchase } = useSession();
  const { chains, selectedNetwork, getChainByNetworkId } = useChain();
  const { paymentNetwork, userAddress, readAddress, evmAddress, svmAddress } = useSelectedUserAddress();
  const packs = credits.packs;
  const [packId, setPackId] = useState(packs[0]?.id ?? '');
  const pack = packs.find(value => value.id === packId) ?? packs[0];
  const [error, setError] = useState<string | null>(null);
  const [activating, setActivating] = useState(false);
  const mountedRef = useRef(true);
  const operation = useRef<{ operationId: string; orderId: string; tokenAddress?: string; rpcUrl?: string; network?: NetworkId; walletAddress?: string; priorBalance?: bigint } | null>(null);
  const requestKey = useRef(crypto.randomUUID());

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const resolvedNetwork = (selectedNetwork || paymentNetwork || chains[0]?.network || null) as NetworkId | null;
  const cardNetworkSupported = isSupportedCardNetwork(resolvedNetwork);
  const activeChain = resolvedNetwork
    ? (getChainByNetworkId(resolvedNetwork) ?? getChainByNetwork(resolvedNetwork))
    : undefined;
  const activeChainId = activeChain && isEvmNetwork(activeChain.network) ? evmChainId(activeChain.network) : undefined;
  const activeTokenAddress = activeChain?.assetAddress as `0x${string}` | undefined;
  const targetWallet = resolvedNetwork && isSolanaNetwork(resolvedNetwork)
    ? (svmAddress || (userAddress && !userAddress.startsWith('0x') ? userAddress : null) || (readAddress && !readAddress.startsWith('0x') ? readAddress : null))
    : (evmAddress || (userAddress && userAddress.startsWith('0x') ? userAddress : null) || (readAddress && readAddress.startsWith('0x') ? readAddress : null) || creditOwner);

  const orderParamsRef = useRef({
    packId: pack?.id ?? '',
    intent: effectiveIntent,
    creditOwner,
    network: resolvedNetwork,
    targetWallet,
    tokenAddress: activeChain?.assetAddress,
    rpcUrl: activeChain?.rpcUrl,
  });
  orderParamsRef.current = {
    packId: pack?.id ?? '',
    intent: effectiveIntent,
    creditOwner,
    network: resolvedNetwork,
    targetWallet,
    tokenAddress: activeChain?.assetAddress,
    rpcUrl: activeChain?.rpcUrl,
  };

  useEffect(() => {
    operation.current = null;
    requestKey.current = crypto.randomUUID();
    setError(null);
  }, [version, resolvedNetwork]);

  const activateFundedSession = async (
    operationId: string,
    fallbackAtomics: string,
    opContext: { network?: NetworkId; walletAddress?: string; tokenAddress?: string; rpcUrl?: string; priorBalance?: bigint },
  ) => {
    const completed = await completeCreditPurchase(operationId);
    const deliveredWei = BigInt(completed.deliveredAtomics || fallbackAtomics);
    const targetNet = ((completed.network as NetworkId | undefined) || opContext.network || orderParamsRef.current.network) as NetworkId | null;
    const targetAddr = completed.walletAddress || opContext.walletAddress || orderParamsRef.current.targetWallet;
    const chainMeta = targetNet ? (getChainByNetworkId(targetNet) ?? getChainByNetwork(targetNet)) : undefined;
    const tokenAddr = opContext.tokenAddress || chainMeta?.assetAddress || orderParamsRef.current.tokenAddress;
    const rpcUrl = opContext.rpcUrl || chainMeta?.rpcUrl || orderParamsRef.current.rpcUrl;

    if (!targetNet || !targetAddr || !tokenAddr) {
      await refreshSession().catch(() => { });
      onComplete();
      return;
    }

    setActivating(true);
    try {
      const priorBalance = opContext.priorBalance ?? 0n;
      const arrivedBalance = await waitForOnChainUsdc({
        network: targetNet,
        walletAddress: targetAddr,
        tokenAddress: tokenAddr,
        rpcUrl,
        minBalance: priorBalance + deliveredWei,
        previousBalance: priorBalance,
        active: () => mountedRef.current,
      });
      const existingRemaining =
        session.active && session.network === targetNet ? BigInt(session.budgetRemaining || '0') : 0n;
      const desiredBudget = existingRemaining + deliveredWei;
      const budgetToApprove =
        arrivedBalance > 0n
          ? (arrivedBalance >= desiredBudget ? desiredBudget : arrivedBalance)
          : desiredBudget;
      if (budgetToApprove > 0n) {
        await createSession(budgetToApprove.toString(), 24);
        toast.success('Session funded and activated');
      }
    } catch {
      await refreshSession().catch(() => { });
      toast.info('USDC delivered to your wallet. Open Manage Session to activate.');
    } finally {
      if (mountedRef.current) setActivating(false);
    }
    onComplete();
  };

  return (
    <div className={cn('session-modal-content', compact && 'is-compact')}>
      {!compact && (
        <div className="session-info-strip">
          <CreditCard className="session-info-icon" size={16} />
          <div className="session-info-text">
            <span className="session-info-title">TOP UP WITH CARD</span>
            <span className="session-info-desc">
              Top up your account balance and activate your session automatically.
            </span>
          </div>
        </div>
      )}
      <div className="session-section">
        <div className="session-section-head">
          <span className="session-section-label">TOP-UP AMOUNT</span>
          {pack && (
            <span className="session-section-val">
              {creditLabel(pack.amountAtomics)}
            </span>
          )}
        </div>
        <div data-guide="funding.card-amount" className="session-pills-row">
          {packs.map(value => (
            <button
              type="button"
              key={value.id}
              className={cn('session-pill-btn session-pack-pill', pack?.id === value.id && 'active')}
              disabled={Boolean(operation.current) || activating}
              onClick={() => {
                if (pack?.id === value.id) return;
                setPackId(value.id);
                operation.current = null;
                requestKey.current = crypto.randomUUID();
                setError(null);
              }}
            >
              <span className="session-pack-credits">{formatCredits(value.amountAtomics)} CR</span>
              <span className="session-pack-songs">${formatDollars(value.amountAtomics)}</span>
            </button>
          ))}
        </div>
      </div>
      {activating && (
        <div className="connector-card-status" role="status">
          ACTIVATING SESSION...
        </div>
      )}
      {!cardNetworkSupported ? (
        <>
          <div className="session-notice-strip" role="status">
            <ShieldCheck className="session-notice-icon" size={14} />
            <span>
              {isMainnet()
                ? 'Switch to Base to top up with Card.'
                : 'Switch to Base Sepolia or Solana Devnet to top up with Card.'}
            </span>
          </div>
          <div className="session-actions-footer">
            <div className="session-actions-btns">
              <Button variant="ghost" size="sm" onClick={onCancel}>{cancelLabel}</Button>
            </div>
          </div>
        </>
      ) : pack && creditOwner && targetWallet ? (
        <CardRail
          amountAtomics={BigInt(pack.amountAtomics)}
          receiverAddress={targetWallet}
          chainId={activeChainId}
          tokenAddress={activeTokenAddress}
          disabled={activating}
          notice="1 Credit = $0.01 USD. Your session activates automatically."
          createMainnetOrder={async () => {
            setError(null);
            const current = orderParamsRef.current;
            if (!current.creditOwner || !current.targetWallet) throw new Error('Connect your account first');
            if (!current.network) throw new Error('Payment network is unavailable');
            const priorBalance = current.tokenAddress
              ? await readOnChainUsdcBalance({
                network: current.network,
                walletAddress: current.targetWallet,
                tokenAddress: current.tokenAddress,
                rpcUrl: current.rpcUrl,
              }).catch(() => 0n)
              : 0n;
            try {
              const result = await creditsApi<Order>(
                'thirdweb/create-order',
                {
                  packId: current.packId,
                  checkout: current.intent,
                  network: current.network,
                  walletAddress: current.targetWallet,
                },
                requestKey.current,
              );
              operation.current = {
                operationId: result.operationId,
                orderId: result.operationId,
                tokenAddress: result.tokenAddress,
                rpcUrl: current.rpcUrl,
                network: result.network as NetworkId,
                walletAddress: current.targetWallet,
                priorBalance,
              };
              setStorageItemWithEviction(localStorage, purchaseCacheKey(current.creditOwner), result.operationId);
              return result;
            } catch (err) {
              operation.current = null;
              requestKey.current = crypto.randomUUID();
              throw err;
            }
          }}
          onCompleteMainnet={async confirmation => {
            const currentOp = operation.current ?? { operationId: confirmation.operationId, orderId: confirmation.operationId };
            try {
              await creditsApi('thirdweb/confirm-order', confirmation);
              await activateFundedSession(confirmation.operationId, pack.amountAtomics, currentOp);
              operation.current = null;
              requestKey.current = crypto.randomUUID();
            } catch (err) {
              operation.current = null;
              requestKey.current = crypto.randomUUID();
              throw err;
            }
          }}
          createTestnetOrder={async () => {
            setError(null);
            const current = orderParamsRef.current;
            if (!current.creditOwner || !current.targetWallet) throw new Error('Connect your account first');
            if (!current.network) throw new Error('Select a payment network first');
            const priorBalance = current.tokenAddress
              ? await readOnChainUsdcBalance({
                network: current.network,
                walletAddress: current.targetWallet,
                tokenAddress: current.tokenAddress,
                rpcUrl: current.rpcUrl,
              }).catch(() => 0n)
              : 0n;
            try {
              const result = await creditsApi<{ operationId: string; orderId: string }>(
                'paypal/create-order',
                {
                  packId: current.packId,
                  checkout: current.intent,
                  network: current.network,
                  walletAddress: current.targetWallet,
                },
                requestKey.current,
              );
              operation.current = {
                operationId: result.operationId,
                orderId: result.orderId,
                tokenAddress: current.tokenAddress,
                rpcUrl: current.rpcUrl,
                network: current.network,
                walletAddress: current.targetWallet,
                priorBalance,
              };
              return result.orderId;
            } catch (err) {
              operation.current = null;
              requestKey.current = crypto.randomUUID();
              throw err;
            }
          }}
          onApproveTestnet={async data => {
            if (!operation.current || data.orderID !== operation.current.orderId) {
              operation.current = null;
              requestKey.current = crypto.randomUUID();
              throw new Error('Checkout order mismatch');
            }
            const currentOp = operation.current;
            const currentOwner = orderParamsRef.current.creditOwner;
            if (currentOwner) {
              setStorageItemWithEviction(localStorage, purchaseCacheKey(currentOwner), currentOp.operationId);
            }
            try {
              await creditsApi('paypal/capture-order', {
                operationId: currentOp.operationId,
                orderId: currentOp.orderId,
              });
              await activateFundedSession(currentOp.operationId, pack.amountAtomics, currentOp);
              operation.current = null;
              requestKey.current = crypto.randomUUID();
            } catch (err) {
              operation.current = null;
              requestKey.current = crypto.randomUUID();
              throw err;
            }
          }}
          onError={(msg) => {
            if (msg && operation.current) {
              operation.current = null;
              requestKey.current = crypto.randomUUID();
            }
            setError(msg);
          }}
          onCancel={onCancel}
          cancelLabel={cancelLabel}
          submitLabel={`TOP UP $${Number(pack.usd)}`}
          error={error}
        />
      ) : (
        <>
          {error ? (
            <div className="alert alert-error" role="alert">{error}</div>
          ) : (
            <div className="session-notice-strip">
              <ShieldCheck className="session-notice-icon" size={14} />
              <span>Sign in to top up with Card.</span>
            </div>
          )}
          <div className="session-actions-footer">
            <div className="session-actions-btns">
              <Button variant="ghost" size="sm" onClick={onCancel}>{cancelLabel}</Button>
              <Button
                variant="primary"
                size="sm"
                className="btn-solid"
                onClick={() => {
                  (onAuthRedirect ?? onCancel)();
                  void openGate({ steps: ['login', 'terms', 'funding'], funding: 'card', force: true });
                }}
              >
                {pack ? `LOGIN TO TOP UP $${Number(pack.usd)}` : 'LOGIN TO TOP UP'}
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

