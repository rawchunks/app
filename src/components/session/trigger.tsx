import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Sparkles, Zap } from 'lucide-react';
import { prepareViews, useGuideOwner } from '@/components/guide/owners';
import { Modal } from '@/components/ui/modal';
import { Tooltip } from '@/components/ui/tooltip';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { useSession } from '@/hooks/use-session';
import { warmCheckout, warmTopupSession } from '@/lib/checkout';
import { creditLabel, isPromoEligible } from '@/lib/credits';
import { credits as formatCredits } from '@/lib/format';
import { useGate } from '@/lib/gate';
import { cn } from '@/lib/utils';
import { FundingPanel } from './panel';

export const Session: React.FC = () => {
  const { session, credit, creditOwner, credits, creditsEnabled } = useSession();
  const { userAddress, readAddress } = useSelectedUserAddress();
  const gate = useGate();

  const [manualOpen, setManualOpen] = useState(false);
  const [warmMounted, setWarmMounted] = useState(false);
  const [fundingStep, setFundingStep] = useState<'overview' | 'card' | 'crypto'>('overview');

  const displayAddress = userAddress ?? readAddress;
  const owner = creditOwner ?? displayAddress ?? null;

  // Idle background checkout config + SDK + warm session pre-mount after login
  useEffect(() => {
    if (!displayAddress) {
      setWarmMounted(false);
      return;
    }
    const run = () => {
      warmCheckout();
      if (owner) void warmTopupSession(owner);
      setWarmMounted(true);
    };
    const win =
      typeof window !== 'undefined'
        ? (window as Window & {
            requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
            cancelIdleCallback?: (id: number) => void;
          })
        : null;
    if (win?.requestIdleCallback) {
      const id = win.requestIdleCallback(run, { timeout: 1_500 });
      return () => {
        win.cancelIdleCallback?.(id);
      };
    }
    const timer = setTimeout(run, 250);
    return () => {
      clearTimeout(timer);
    };
  }, [displayAddress, owner]);

  const warmOnHover = useCallback(() => {
    warmCheckout();
    if (owner) {
      void warmTopupSession(owner);
    }
    if (displayAddress && !warmMounted) {
      setWarmMounted(true);
    }
  }, [displayAddress, owner, warmMounted]);

  const promo = credits.promo;
  const promoAmountAtomics = promo?.amountAtomics ?? '0';
  const promoEligible = isPromoEligible(promo, Boolean(displayAddress && creditsEnabled));
  const promoAvailableAtomics = promo?.availableAtomics ?? '0';
  const hasActiveCredit = Boolean(credit.active && BigInt(credit.budgetRemaining || '0') > 0n);
  const hasActiveSession = Boolean(session.active && BigInt(session.budgetRemaining || '0') > 0n);

  const combinedAtomics =
    (hasActiveCredit ? BigInt(credit.budgetRemaining || '0') : 0n) +
    (hasActiveSession ? BigInt(session.budgetRemaining || '0') : 0n) +
    BigInt(promoAvailableAtomics);
  const hasCombinedCredits = combinedAtomics > 0n;

  const [guideFunding, setGuideFunding] = useState<'campaign' | 'usdc' | 'card' | null>(null);
  const guideView = { manualOpen, guideFunding };
  const guideViewRef = useRef(guideView);
  guideViewRef.current = guideView;

  useGuideOwner({
    id: 'funding',
    scope: userAddress ?? 'guest',
    handles: (step) => step.owner === 'funding' || step.id === 'A2',
    prepare: ({ step }) => {
      if (gate.request) {
        return { unavailable: 'Finish or cancel the current checkout before opening this guide.' };
      }
      const funding =
        step.id === 'F3' ? 'card' : ['F4', 'F5'].includes(step.id) ? 'usdc' : 'campaign';
      return prepareViews(
        guideView,
        () => guideViewRef.current,
        { manualOpen: setManualOpen, guideFunding: setGuideFunding },
        { manualOpen: true, guideFunding: funding },
      );
    },
  });

  const isFundingGate = gate.step === 'funding';
  const modalOpen = manualOpen || isFundingGate;

  const handleCloseModal = () => {
    setManualOpen(false);
    setGuideFunding(null);
    if (isFundingGate) {
      gate.cancel();
    }
  };

  const handleDone = () => {
    setManualOpen(false);
    setGuideFunding(null);
    if (isFundingGate) {
      gate.complete();
    }
  };

  return (
    <>
      <Tooltip
        title={
          hasCombinedCredits
            ? `${creditLabel(combinedAtomics.toString())} available`
            : promoEligible
              ? `Claim ${formatCredits(promoAmountAtomics)} Free Credits`
              : 'Credits'
        }
        position="bottom"
      >
        <button
          type="button"
          className={cn(
            'session-trigger-btn',
            hasCombinedCredits && 'active',
            !hasCombinedCredits && promoEligible && 'promo',
          )}
          onMouseEnter={warmOnHover}
          onFocus={warmOnHover}
          onClick={() => setManualOpen(true)}
          aria-label={
            hasCombinedCredits
              ? `${formatCredits(combinedAtomics.toString())} CR — Credits`
              : promoEligible
                ? `Claim ${formatCredits(promoAmountAtomics)} free credits`
                : 'Credits'
          }
        >
          {hasCombinedCredits ? (
            <>
              <span className="session-active-indicator" />
              <span className="session-trigger-val">
                {formatCredits(combinedAtomics.toString())} CR
              </span>
            </>
          ) : promoEligible ? (
            <>
              <Sparkles size={12} className="session-trigger-icon" />
              <span className="session-trigger-val">CLAIM</span>
            </>
          ) : (
            <>
              <Zap size={12} className="session-trigger-icon" />
              <span className="session-trigger-val">CREDITS</span>
            </>
          )}
        </button>
      </Tooltip>

      <Modal
        isOpen={modalOpen}
        onClose={handleCloseModal}
        title={fundingStep === 'card' ? 'ADD CREDITS' : 'CREDITS'}
        size="md"
        className={cn('session-modal', fundingStep === 'card' && 'studio-checkout-modal')}
        keepMounted={Boolean(displayAddress && warmMounted)}
        guideOwner="funding"
      >
        <FundingPanel
          isOpen={modalOpen}
          onDone={handleDone}
          onCancel={handleCloseModal}
          onStepChange={setFundingStep}
          action={isFundingGate ? (gate.request?.action ?? null) : null}
          reason={isFundingGate ? (gate.request?.reason ?? null) : null}
          funding={guideFunding ?? (isFundingGate ? (gate.request?.funding ?? null) : null)}
        />
      </Modal>
    </>
  );
};
