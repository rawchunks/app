import React from 'react';
import { ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';

const INTERNAL_ERROR_PATTERNS = [
  /thirdweb/i,
  /paypal/i,
  /entrypoint/i,
  /swig/i,
  /userop/i,
  /revert/i,
  /json-rpc/i,
  /network request failed/i,
  /failed to fetch/i,
  /0x[0-9a-f]{16,}/i,
];

export function sanitizeCheckoutError(
  error: unknown,
  fallback = 'Card payment failed. Please try again.',
): string {
  let raw = '';
  if (error instanceof Error && error.message) {
    raw = error.message.trim();
  } else if (typeof error === 'string') {
    raw = error.trim();
  } else if (
    error &&
    typeof error === 'object' &&
    'message' in error &&
    typeof (error as { message?: unknown }).message === 'string'
  ) {
    raw = (error as { message: string }).message.trim();
  }

  if (!raw || raw.length > 180) return fallback;
  if (INTERNAL_ERROR_PATTERNS.some((pattern) => pattern.test(raw))) {
    return fallback;
  }
  return raw;
}

export interface CheckoutChromeProps {
  children: React.ReactNode;
  notice?: string;
  error?: string | null;
  secondaryError?: string | null;
  cancelLabel?: string;
  submitLabel: string;
  submitVariant?: 'primary' | 'accent';
  submitting?: boolean;
  cancelDisabled?: boolean;
  submitDisabled?: boolean;
  onCancel: () => void;
  onSubmit?: () => void;
}

export const CheckoutChrome: React.FC<CheckoutChromeProps> = ({
  children,
  notice,
  error,
  secondaryError,
  cancelLabel = 'CANCEL',
  submitLabel,
  submitVariant = 'primary',
  submitting = false,
  cancelDisabled = false,
  submitDisabled = false,
  onCancel,
  onSubmit,
}) => (
  <>
    {children}
    {notice && (
      <div className="session-notice-strip">
        <ShieldCheck className="session-notice-icon" size={14} />
        <span>{notice}</span>
      </div>
    )}
    {secondaryError && !error && (
      <div className="alert alert-error" role="alert">
        {secondaryError}
      </div>
    )}
    {error && (
      <div className="alert alert-error" role="alert">
        {error}
      </div>
    )}
    <div className="session-actions-footer">
      <div className="session-actions-btns">
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={cancelDisabled}>
          {cancelLabel}
        </Button>
        <Button
          variant={submitVariant}
          size="sm"
          className={submitVariant === 'primary' ? 'btn-solid' : undefined}
          disabled={submitDisabled}
          onClick={onSubmit}
        >
          {submitting ? 'PROCESSING...' : submitLabel}
        </Button>
      </div>
    </div>
  </>
);
