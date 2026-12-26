import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useActiveAccount,
  useActiveWallet,
  useAutoConnect,
  useConnectModal,
} from 'thirdweb/react';
import { createWallet, inAppWallet } from 'thirdweb/wallets';
import type { Chain } from 'thirdweb';
import type { Wallet as ThirdwebWallet } from 'thirdweb/wallets';
import type { EvmNetworkId } from '@compose-market/sdk/chains';
import { RefreshCw, Wallet } from 'lucide-react';
import { ProfileModal, subscribeProfileModal } from '@/components/creator/modal';
import { draftCanLeave, prepareViews, useGuideOwner } from '@/components/guide/owners';
import { Modal } from '@/components/ui/modal';
import { Tooltip } from '@/components/ui/tooltip';
import { useChain } from '@/contexts/network';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { useDisclaimerConsent } from '@/hooks/use-disclaimer';
import { useProfile } from '@/hooks/use-profile';
import { thirdwebClient } from '@/lib/chain/client';
import {
  classifyNetwork,
  evmChainId,
  getChainObject,
  getExplorerUrl,
  getUsdcAddress,
  isEvmNetwork,
} from '@/lib/chain/registry';
import { address as formatAddress } from '@/lib/format';
import { useGate } from '@/lib/gate';
import { rawchunksOAuthBridge } from '@/lib/oauth';
import { announceInstalledSolanaWallets, createSolanaBrowserWallet } from '@/lib/svm/wallet';
import { thirdwebTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';
import { AccountPanel } from './panel';
import { SendPanel } from './send';
import { DisclaimerBody } from './terms';

const IN_APP_AUTH_OPTIONS = [
  'google',
  'github',
  'discord',
  'x',
  'farcaster',
  'email',
  'passkey',
  'guest',
] as const;

const externalWallets = [
  createSolanaBrowserWallet('app.phantom'),
  createSolanaBrowserWallet('com.solflare'),
  createSolanaBrowserWallet('app.backpack'),
  createWallet('io.metamask'),
  createWallet('com.coinbase.wallet'),
  createWallet('walletConnect'),
  createWallet('io.rabby'),
  createWallet('me.rainbow'),
];

function AutoConnectBridge({
  wallets,
  chain,
  onLoadingChange,
}: {
  wallets: ThirdwebWallet[];
  chain: Chain;
  onLoadingChange: (loading: boolean) => void;
}) {
  const autoConnect = useAutoConnect({ client: thirdwebClient, wallets, chain, timeout: 30000 });
  const isLoading = Boolean(autoConnect?.isLoading);
  useEffect(() => {
    onLoadingChange(isLoading);
  }, [isLoading, onLoadingChange]);
  return null;
}

export interface AccountChipProps {
  className?: string;
}

export const AccountChip: React.FC<AccountChipProps> = ({ className }) => {
  const account = useActiveAccount();
  const wallet = useActiveWallet();
  const { connect: openConnectModal, isConnecting: isModalConnecting } = useConnectModal();
  const {
    paymentNetwork,
    chains,
    evmChains,
    solanaChains,
    error: networkError,
    retry: retryNetworks,
  } = useChain();
  const {
    userAddress,
    readAddress,
    isReconnecting: reconnecting,
    isResolving: userAddressResolving,
    disconnect,
  } = useSelectedUserAddress();
  const { hasConsented, isLoading: isConsentLoading } = useDisclaimerConsent();
  const gate = useGate();

  const displayAddress = userAddress ?? readAddress;
  const { nickname, avatar, bio, banner, socials } = useProfile(displayAddress);

  const [copied, setCopied] = useState(false);
  const [userOpen, setUserOpen] = useState(false);
  const [view, setView] = useState<'status' | 'terms' | 'send'>('status');
  const [showProfileModal, setShowProfileModal] = useState(false);
  const [profileModalAddress, setProfileModalAddress] = useState<string | null | undefined>(undefined);

  useEffect(
    () =>
      subscribeProfileModal((open, targetAddress) => {
        setProfileModalAddress(open ? targetAddress : undefined);
        setShowProfileModal(open);
      }),
    [],
  );

  const guideView = { userOpen, view, showProfileModal };
  const guideViewRef = useRef(guideView);
  guideViewRef.current = guideView;

  useGuideOwner({
    id: 'account',
    scope: displayAddress ?? 'guest',
    handles: (step) => ['A1', 'A3', 'A4', 'A5'].includes(step.id),
    prepare: ({ step }) => {
      if (!account) {
        return {
          target: 'account.sign-in',
          description: 'Sign in to keep your songs, voices and licenses in your workspace.',
        };
      }
      const profile = step.id === 'A4';
      const prepared = prepareViews(
        guideView,
        () => guideViewRef.current,
        { userOpen: setUserOpen, view: setView, showProfileModal: setShowProfileModal },
        { userOpen: !profile, view: step.id === 'A5' ? 'terms' : 'status', showProfileModal: profile },
      );
      return {
        ...prepared,
        canLeave: () => draftCanLeave('profile'),
        leave: () => {
          if (draftCanLeave('profile')) prepared.leave?.();
        },
        focus: step.id === 'A4' ? 'input' : step.id === 'A3' ? '[aria-label="Edit profile"]' : undefined,
      };
    },
  });

  // Payment selection cannot change the chain used to restore the login identity.
  const firstEvmNetwork = useMemo<EvmNetworkId | undefined>(() => {
    const candidate = (evmChains ?? chains.filter((chain) => isEvmNetwork(chain.network)))[0]?.network;
    return candidate && isEvmNetwork(candidate) ? candidate : undefined;
  }, [evmChains, chains]);

  const [latchedEvmNetwork, setLatchedEvmNetwork] = useState<EvmNetworkId | undefined>(() => firstEvmNetwork);
  useEffect(() => {
    if (!latchedEvmNetwork && firstEvmNetwork) {
      setLatchedEvmNetwork(firstEvmNetwork);
    }
  }, [latchedEvmNetwork, firstEvmNetwork]);

  const thirdwebNetwork = latchedEvmNetwork ?? firstEvmNetwork;
  const thirdwebChainIdValue =
    thirdwebNetwork && isEvmNetwork(thirdwebNetwork) ? evmChainId(thirdwebNetwork) : undefined;

  const connectChain = useMemo(() => {
    if (thirdwebChainIdValue == null) return undefined;
    return getChainObject(thirdwebChainIdValue);
  }, [thirdwebChainIdValue, chains]);

  const wallets = useMemo(
    () => [
      inAppWallet({
        auth: {
          options: [...IN_APP_AUTH_OPTIONS],
        },
        ...(connectChain
          ? {
            executionMode: {
              mode: 'EIP4337',
              smartAccount: { chain: connectChain, sponsorGas: true },
            },
          }
          : {}),
      }),
      ...externalWallets,
    ],
    [connectChain],
  );

  const [autoConnecting, setAutoConnecting] = useState(false);
  const isReconnecting = Boolean(reconnecting || (autoConnecting && readAddress));

  const hasPaymentToken = useMemo(
    () => Boolean(thirdwebChainIdValue != null && getUsdcAddress(thirdwebChainIdValue)),
    [thirdwebChainIdValue, chains],
  );

  const gateStep = gate.step;

  useEffect(() => {
    rawchunksOAuthBridge();
  }, []);

  // 1-Click Direct Login when gate requires 'login'
  const loginGateFiredRef = useRef(false);
  useEffect(() => {
    if (gateStep !== 'login') {
      loginGateFiredRef.current = false;
      return;
    }
    if (loginGateFiredRef.current || !connectChain || isModalConnecting) return;
    loginGateFiredRef.current = true;
    rawchunksOAuthBridge();
    announceInstalledSolanaWallets();
    openConnectModal({
      client: thirdwebClient,
      wallets,
      chain: connectChain,
      size: 'compact',
      title: 'RAWCHUNKS',
      titleIcon: '/branding/icon.svg',
      showThirdwebBranding: false,
      theme: thirdwebTheme,
    }).catch(() => {
      gate.cancel();
    });
  }, [gateStep, connectChain, isModalConnecting, openConnectModal, wallets, gate]);

  const forceTerms = Boolean(account && !hasConsented && !isConsentLoading);
  const showTerms = forceTerms || gateStep === 'terms' || view === 'terms';
  const sheetOpen = userOpen || gateStep === 'terms' || forceTerms;

  const connect = useCallback(() => {
    if (!connectChain) return;
    rawchunksOAuthBridge();
    announceInstalledSolanaWallets();
    void openConnectModal({
      client: thirdwebClient,
      wallets,
      chain: connectChain,
      size: 'compact',
      title: 'RAWCHUNKS',
      titleIcon: '/branding/icon.svg',
      showThirdwebBranding: false,
      theme: thirdwebTheme,
    }).catch(() => {});
  }, [openConnectModal, connectChain, wallets]);

  const close = useCallback(() => {
    setUserOpen(false);
    setView('status');
    if (gateStep === 'terms') {
      gate.cancel();
    }
  }, [gate, gateStep]);

  const autoConnectBridge = connectChain ? (
    <AutoConnectBridge wallets={wallets} chain={connectChain} onLoadingChange={setAutoConnecting} />
  ) : null;

  if (!account && !isReconnecting) {
    if (!connectChain || !hasPaymentToken) {
      if (networkError) {
        return (
          <>
            {autoConnectBridge}
            <button
              type="button"
              onClick={retryNetworks}
              aria-label="Retry loading networks"
              className={cn('btn btn-ghost connect', className)}
            >
              <RefreshCw className="icon" aria-hidden="true" />
              <span className="connect-address">RETRY</span>
            </button>
          </>
        );
      }
      return (
        <>
          {autoConnectBridge}
          <button
            type="button"
            disabled
            aria-label="Loading wallet"
            className={cn('btn btn-ghost connect', className)}
          >
            <Wallet className="icon" aria-hidden="true" />
            <span className="connect-address">Loading...</span>
          </button>
        </>
      );
    }

    return (
      <>
        {autoConnectBridge}
        <button
          type="button"
          disabled={isModalConnecting}
          data-guide="account.sign-in"
          onClick={connect}
          className={cn('btn btn-solid connect', className)}
        >
          <Wallet className="icon" aria-hidden="true" />
          <span className="connect-address">LOGIN</span>
        </button>
      </>
    );
  }

  const shortAddress = displayAddress
    ? formatAddress(displayAddress)
    : userAddressResolving || isReconnecting
      ? 'Resolving...'
      : 'Unavailable';
  const displayName = nickname || shortAddress;

  const selectedExplorerUrl = (() => {
    if (!displayAddress) return null;
    const explorerNetwork =
      displayAddress.startsWith('0x') && !isEvmNetwork(paymentNetwork)
        ? (thirdwebNetwork ?? firstEvmNetwork)
        : !displayAddress.startsWith('0x') && (!paymentNetwork || isEvmNetwork(paymentNetwork))
          ? (solanaChains ?? []).at(0)?.network
          : paymentNetwork;
    if (!explorerNetwork) return null;
    const url = getExplorerUrl(explorerNetwork, 'address', displayAddress);
    return url === '#' ? null : url;
  })();

  const handleCopy = async () => {
    if (!displayAddress) return;
    await navigator.clipboard.writeText(displayAddress);
    setCopied(true);
    globalThis.setTimeout(() => setCopied(false), 2_000);
  };

  const handleDisconnect = () => {
    close();
    disconnect?.();
    wallet?.disconnect();
  };

  const chipDescription = shortAddress;
  const isEmbeddedWallet = Boolean(
    wallet && (wallet.id === 'inApp' || wallet.id === 'embedded'),
  );
  const canSend = Boolean(
    isEmbeddedWallet &&
      account &&
      displayAddress &&
      paymentNetwork &&
      classifyNetwork(paymentNetwork).family !== 'tempo',
  );
  useEffect(() => {
    if (view === 'send' && !canSend) {
      setView('status');
    }
  }, [view, canSend]);
  const sheetTitle = showTerms
    ? 'GENERATION TERMS'
    : view === 'send' && canSend
      ? 'SEND'
      : 'ACCOUNT';

  return (
    <>
      {autoConnectBridge}
      <Tooltip title={displayName} description={chipDescription} position="bottom">
        <button
          type="button"
          aria-label={`Account ${displayName}`}
          data-guide="account"
          data-reconnecting={isReconnecting || undefined}
          className={cn('btn btn-ghost connect', isReconnecting && 'connect-dim', className)}
          onClick={() => setUserOpen(true)}
        >
          {avatar ? (
            <img src={avatar} alt="" className="connect-avatar" crossOrigin="anonymous" />
          ) : (
            <Wallet className="icon" aria-hidden="true" />
          )}
          <span className="connect-address">{displayName}</span>
          {forceTerms ? <span className="account-chip-flag" /> : null}
        </button>
      </Tooltip>

      <ProfileModal
        isOpen={showProfileModal}
        onClose={() => {
          setShowProfileModal(false);
          setProfileModalAddress(undefined);
        }}
        address={profileModalAddress ?? displayAddress}
      />

      <Modal
        isOpen={sheetOpen}
        onClose={close}
        title={sheetTitle}
        size="md"
        dismissible={!forceTerms}
        className="session-modal account-modal"
        guideOwner="account"
      >
        {showTerms ? (
          <div data-guide="account.terms" tabIndex={-1} aria-label="Generation terms">
            <DisclaimerBody
              readOnly={hasConsented && !forceTerms && gateStep !== 'terms'}
              compulsory={forceTerms}
              onSigned={
                gateStep === 'terms'
                  ? () => {}
                  : () => {
                    setUserOpen(false);
                    setView('status');
                  }
              }
              onCancel={
                forceTerms
                  ? handleDisconnect
                  : gateStep === 'terms'
                    ? close
                    : () => setView('status')
              }
            />
          </div>
        ) : view === 'send' && canSend ? (
          <SendPanel onBack={() => setView('status')} onDone={close} />
        ) : (
          <AccountPanel
            displayAddress={displayAddress}
            shortAddress={shortAddress}
            nickname={nickname}
            avatar={avatar}
            bio={bio}
            banner={banner}
            socials={socials}
            selectedExplorerUrl={selectedExplorerUrl}
            copied={copied}
            hasConsented={hasConsented}
            onCopy={() => void handleCopy()}
            onSend={canSend ? () => setView('send') : undefined}
            onEditProfile={() => {
              close();
              setProfileModalAddress(displayAddress);
              setShowProfileModal(true);
            }}
            onOpenTerms={() => setView('terms')}
            onClose={close}
            onDisconnect={handleDisconnect}
          />
        )}
      </Modal>
    </>
  );
};
