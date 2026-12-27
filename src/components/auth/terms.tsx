import React, { useCallback, useState } from 'react';
import { useActiveAccount } from 'thirdweb/react';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Check,
  Cpu,
  FileText,
  Lock,
  LogOut,
  ShieldCheck,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Modal } from '@/components/ui/modal';
import { useSelectedUserAddress } from '@/hooks/use-address';
import { canonical } from '@/lib/address';
import { api } from '@/lib/api/client';
import { keys } from '@/lib/api/keys';
import { address as formatAddress } from '@/lib/format';
import { buildTermsMessage, POINTS, POLICY_TYPE, POLICY_VERSION, type PointIcon } from '@/lib/terms';

const POINT_ICONS: Record<PointIcon, typeof Cpu> = {
  cpu: Cpu,
  file: FileText,
  lock: Lock,
  alert: AlertTriangle,
  shield: ShieldCheck,
};

export interface DisclaimerBodyProps {
  onSigned: () => void;
  onCancel: () => void;
  readOnly?: boolean;
  compulsory?: boolean;
}

export const DisclaimerBody: React.FC<DisclaimerBodyProps> = ({
  onSigned,
  onCancel,
  readOnly = false,
  compulsory = false,
}) => {
  const account = useActiveAccount();
  const { userAddress, readAddress, evmAddress, svmAddress } = useSelectedUserAddress();
  const queryClient = useQueryClient();

  const [relayAgreed, setRelayAgreed] = useState(false);
  const [termsAgreed, setTermsAgreed] = useState(false);
  const [isSigning, setIsSigning] = useState(false);

  const signingAddress = account?.address?.trim() || null;
  const activeAddress = signingAddress ?? userAddress ?? readAddress;
  const shortAddr = formatAddress(activeAddress);

  const signAndAccept = useCallback(async () => {
    if (!account || !signingAddress) {
      toast.error('Connect your account before signing');
      return;
    }
    setIsSigning(true);
    try {
      const timestamp = new Date().toISOString();
      const message = buildTermsMessage(signingAddress, timestamp);
      const signature = await account.signMessage({ message });

      const signingIsEvm = signingAddress.startsWith('0x');
      const pairEvm = signingIsEvm ? signingAddress : (evmAddress?.trim() || null);
      const pairSvm = !signingIsEvm ? signingAddress : (svmAddress?.trim() || null);
      const sessionPayload = api.getSignedSessionPayload(signingAddress);
      const sessionProvesPair = Boolean(
        pairEvm &&
          pairSvm &&
          sessionPayload?.evm?.toLowerCase() === pairEvm.toLowerCase() &&
          sessionPayload?.svm === pairSvm,
      );

      const metadata: Record<string, unknown> = {
        signedAt: timestamp,
        ...(signingIsEvm ? { evmAddress: signingAddress } : { svmAddress: signingAddress }),
        ...(sessionProvesPair && signingIsEvm && pairSvm ? { svmAddress: pairSvm } : {}),
        ...(sessionProvesPair && !signingIsEvm && pairEvm ? { evmAddress: pairEvm } : {}),
      };

      const res = await api.fetch('/api/user/consent', {
        method: 'POST',
        userAddress: signingAddress,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          address: signingAddress,
          ...(sessionProvesPair && signingIsEvm && pairSvm ? { svmAddress: pairSvm } : {}),
          ...(sessionProvesPair && !signingIsEvm && pairEvm ? { evmAddress: pairEvm } : {}),
          signature,
          message,
          disclaimerType: POLICY_TYPE,
          policyVersion: POLICY_VERSION,
          metadata,
        }),
      });

      if (!res.ok) {
        let errorMessage = `Could not record consent (HTTP ${res.status}).`;
        try {
          const result = await res.json();
          if (typeof result?.error === 'string' && result.error) {
            errorMessage = result.error;
          }
        } catch (parseErr) {
          console.warn('[terms] Failed to parse consent error payload:', parseErr);
        }
        throw new Error(errorMessage);
      }

      const savedRecord = await res.json().catch(() => null);
      queryClient.setQueriesData(
        { queryKey: ['user-consent'] },
        { consented: true, record: savedRecord },
      );
      await queryClient.invalidateQueries({ queryKey: ['user-consent'] });
      const canon = canonical(signingAddress);
      if (canon) {
        void queryClient.invalidateQueries({ queryKey: ['songs', 'creator', canon] });
      }
      void queryClient.invalidateQueries({ queryKey: keys.songs.all });

      toast.success('Disclaimer signed and recorded', {
        description: `Recorded for ${shortAddr}.`,
      });
      setRelayAgreed(false);
      setTermsAgreed(false);
      onSigned();
    } catch (cause) {
      toast.error('Could not complete disclaimer', {
        description: cause instanceof Error ? cause.message : 'An unexpected error occurred.',
      });
    } finally {
      setIsSigning(false);
    }
  }, [account, signingAddress, evmAddress, svmAddress, onSigned, queryClient, shortAddr]);

  const canSign = relayAgreed && termsAgreed && !isSigning && Boolean(signingAddress);

  return (
    <div className="dialog-body">
      <p className="dialog-description">
        {readOnly
          ? 'Generation pass-through terms signed and recorded on Rawchunks.'
          : 'Review and sign the generation pass-through terms before you create, edit, or publish on Rawchunks.'}
      </p>

      <div className="terms">
        {POINTS.map((point, index) => {
          const Icon = POINT_ICONS[point.icon];
          return (
            <div key={point.term} className="spec">
              <span className="spec-num">{String(index + 1).padStart(2, '0')}</span>
              <div>
                <h4 className="spec-term">
                  <Icon className="icon icon-gold" aria-hidden="true" />
                  {point.term}
                </h4>
                <p className="spec-text">{point.text}</p>
              </div>
            </div>
          );
        })}
      </div>

      {!readOnly ? (
        <div className="checks">
          <label className="check">
            <Checkbox
              checked={relayAgreed}
              onCheckedChange={(checked: boolean) => setRelayAgreed(Boolean(checked))}
            />
            <span>
              I understand Rawchunks is a <strong>technical relay</strong> to independent generation providers and I agree to the pass-through terms and liability waiver.
            </span>
          </label>

          <label className="check">
            <Checkbox
              checked={termsAgreed}
              onCheckedChange={(checked: boolean) => setTermsAgreed(Boolean(checked))}
            />
            <span>
              I have read and agree to the Rawchunks terms of service and privacy policy.
            </span>
          </label>
        </div>
      ) : null}

      {shortAddr ? (
        <p className="signing">
          {readOnly ? 'Signed by account' : 'Signing account'}
          <b>{shortAddr}</b>
        </p>
      ) : null}

      <div className="modal-footer-row dialog-actions">
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={isSigning}>
          {compulsory ? (
            <>
              <LogOut className="icon" />
              Disconnect
            </>
          ) : (
            '← Back'
          )}
        </Button>

        {!readOnly ? (
          <Button size="sm" disabled={!canSign} onClick={() => void signAndAccept()}>
            {isSigning ? (
              <>
                <span className="spinner" aria-hidden="true" />
                Signing
              </>
            ) : (
              <>
                <Check className="icon" />
                Sign &amp; accept
              </>
            )}
          </Button>
        ) : null}
      </div>
    </div>
  );
};

export interface DisclaimerModalProps extends DisclaimerBodyProps {
  isOpen: boolean;
  onClose: () => void;
}

export const DisclaimerModal: React.FC<DisclaimerModalProps> = ({
  isOpen,
  onClose,
  compulsory = false,
  ...bodyProps
}) => (
  <Modal
    isOpen={isOpen}
    onClose={onClose}
    title="GENERATION TERMS"
    size="md"
    dismissible={!compulsory}
    className="session-modal account-modal"
  >
    <DisclaimerBody {...bodyProps} compulsory={compulsory} />
  </Modal>
);
