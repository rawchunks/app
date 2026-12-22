import { sanitizePaymentError } from './credits';
export { sanitizePaymentError };

const ACTIONABLE_PAYMENT_ERRORS: Readonly<Record<string, string>> = {
  incorrect_cvc: 'The security code (CVC) is incorrect. Check the back of your card and try again.',
  expired_card: 'This card has expired. Try another card or pay with Apple Pay / Google Pay.',
  insufficient_funds: 'Insufficient funds on this card. Try another card or pick a smaller pack.',
  authentication_required:
    'Your bank requires verification (3D Secure). Complete the bank prompt and try again.',
  card_declined: 'Your bank declined this card. Try another card or contact your bank.',
  generic_decline: 'Your bank declined this card. Try another card or contact your bank.',
  do_not_honor: 'Your bank declined this card. Try another card or contact your bank.',
  incorrect_number: 'That card number is invalid. Check the digits and try again.',
  invalid_number: 'That card number is invalid. Check the digits and try again.',
  invalid_expiry_month: 'Check your card expiration date and try again.',
  invalid_expiry_year: 'Check your card expiration date and try again.',
  processing_error: 'Temporary card network error. Wait a moment and try again.',
};

function extractPaymentErrorCode(cause: unknown): string | null {
  if (!cause) return null;
  if (typeof cause === 'string') {
    const lower = cause.trim().toLowerCase();
    if (lower in ACTIONABLE_PAYMENT_ERRORS) return lower;
    for (const code of Object.keys(ACTIONABLE_PAYMENT_ERRORS)) {
      if (lower.includes(code)) return code;
    }
    return null;
  }
  if (cause instanceof Error) {
    const tagged = cause as Error & { code?: unknown; decline_code?: unknown };
    const direct =
      (typeof tagged.decline_code === 'string' && tagged.decline_code.trim().toLowerCase()) ||
      (typeof tagged.code === 'string' && tagged.code.trim().toLowerCase()) ||
      '';
    if (direct && direct in ACTIONABLE_PAYMENT_ERRORS) return direct;
    return extractPaymentErrorCode(cause.message);
  }
  if (typeof cause === 'object') {
    const record = cause as Record<string, unknown>;
    const nested =
      record.error && typeof record.error === 'object'
        ? (record.error as Record<string, unknown>)
        : null;
    const candidates = [
      record.decline_code,
      record.declineCode,
      record.code,
      nested?.decline_code,
      nested?.declineCode,
      nested?.code,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string') {
        const lower = candidate.trim().toLowerCase();
        if (lower in ACTIONABLE_PAYMENT_ERRORS) return lower;
      }
    }
    const textCandidates = [record.message, record.error, nested?.message];
    for (const text of textCandidates) {
      if (typeof text === 'string') {
        const fromText = extractPaymentErrorCode(text);
        if (fromText) return fromText;
      }
    }
  }
  return null;
}

export function formatActionablePaymentError(
  cause: unknown,
  fallback = 'Payment could not be completed. Please try again.',
): string {
  const code = extractPaymentErrorCode(cause);
  if (code && code in ACTIONABLE_PAYMENT_ERRORS) {
    return ACTIONABLE_PAYMENT_ERRORS[code];
  }
  return sanitizePaymentError(cause, fallback);
}
