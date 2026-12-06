import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PayPalScriptProvider, usePayPalScriptReducer } from '@paypal/react-paypal-js';
import { useSession } from '@/hooks/use-session';
import { CheckoutChrome, sanitizeCheckoutError } from './chrome';

const CARD_STYLE_VARS: Record<string, Record<string, string>> = {
  body: {
    padding: '--card-field-body-padding',
    background: '--card-field-bg',
  },
  input: {
    background: '--card-field-bg',
    color: '--card-field-color',
    border: '--card-field-border',
    'border-radius': '--card-field-radius',
    'box-shadow': '--card-field-shadow-none',
    outline: '--card-field-outline-none',
    'font-family': '--card-field-font-family',
    'font-size': '--card-field-font-size',
    'font-weight': '--card-field-font-weight',
    'line-height': '--card-field-line-height',
    'letter-spacing': '--card-field-letter-spacing',
    padding: '--card-field-padding',
    height: '--card-field-height',
    transition: '--card-field-transition',
  },
  'input.card-field-number.display-icon': {
    'padding-left': '--card-field-icon-padding-left',
  },
  '::placeholder': {
    color: '--card-field-placeholder-color',
    opacity: '--card-field-placeholder-opacity',
  },
  ':hover': {
    border: '--card-field-border-hover',
  },
  ':focus': {
    background: '--card-field-bg',
    color: '--card-field-color',
    border: '--card-field-border-focus',
    'box-shadow': '--card-field-shadow-focus',
    outline: '--card-field-outline-none',
  },
  '.valid': {
    color: '--card-field-color',
  },
  '.invalid': {
    color: '--card-field-color-invalid',
    border: '--card-field-border-invalid',
    'box-shadow': '--card-field-shadow-none',
  },
  ':focus.invalid': {
    color: '--card-field-color',
    border: '--card-field-border-invalid',
    'box-shadow': '--card-field-shadow-invalid',
    outline: '--card-field-outline-none',
  },
};

function readCardStyle(element: HTMLElement): Record<string, Record<string, string>> {
  const computed = window.getComputedStyle(element);
  const style: Record<string, Record<string, string>> = {};
  for (const [selector, rules] of Object.entries(CARD_STYLE_VARS)) {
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
}

type CardFieldsInstance = NonNullable<
  NonNullable<Window['paypal']>['CardFields']
> extends (...args: never[]) => infer R
  ? R
  : never;

const PayPalCardFieldsInner: React.FC<PayPalCardFieldsProps> = ({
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
}) => {
  const [{ isPending, isResolved, isRejected }] = usePayPalScriptReducer();
  const formRef = useRef<HTMLDivElement | null>(null);
  const nameSlotRef = useRef<HTMLDivElement | null>(null);
  const numberSlotRef = useRef<HTMLDivElement | null>(null);
  const expirySlotRef = useRef<HTMLDivElement | null>(null);
  const cvvSlotRef = useRef<HTMLDivElement | null>(null);
  const cardFieldsRef = useRef<CardFieldsInstance | null>(null);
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
        style: readCardStyle(formEl),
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
            callbacksRef.current.onError(sanitizeCheckoutError(cause));
          }
        },
        onError: (cause) => {
          callbacksRef.current.onError(sanitizeCheckoutError(cause));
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
          if (!cancelled) {
            callbacksRef.current.onError(
              sanitizeCheckoutError(cause, 'Failed to initialize card fields.'),
            );
          }
        });
    } catch (cause) {
      if (!cancelled) {
        callbacksRef.current.onError(
          sanitizeCheckoutError(cause, 'Failed to initialize card checkout.'),
        );
      }
    }

    return () => {
      cancelled = true;
      cardFieldsRef.current = null;
      renderPromiseRef.current = null;
      setFieldsReady(false);
      for (const field of renderedFields) {
        void field.close().catch(() => {});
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
        callbacksRef.current.onError(
          'Enter a valid card number, expiration date, and security code.',
        );
        return;
      }
      await form.submit();
    } catch (cause) {
      callbacksRef.current.onError(sanitizeCheckoutError(cause));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <CheckoutChrome
      notice={notice}
      error={error}
      secondaryError={isRejected ? 'Card checkout could not load.' : null}
      cancelLabel={cancelLabel}
      submitLabel={submitLabel}
      submitVariant={submitVariant}
      submitting={submitting}
      cancelDisabled={submitting || disabled}
      submitDisabled={submitting || disabled || isRejected}
      onCancel={onCancel}
      onSubmit={() => void handleSubmit()}
    >
      <div className="connector-card-form" ref={formRef} data-ready={fieldsReady || undefined}>
        <div className="connector-card-field-row connector-card-field-row-top">
          <div className="connector-card-field-group">
            <span className="connector-card-field-label">CARDHOLDER NAME</span>
            <div
              className="connector-card-field-slot"
              data-placeholder="CARDHOLDER NAME"
              ref={nameSlotRef}
            />
          </div>
          <div className="connector-card-field-group">
            <span className="connector-card-field-label">CARD NUMBER</span>
            <div
              className="connector-card-field-slot"
              data-placeholder="0000 0000 0000 0000"
              ref={numberSlotRef}
            />
          </div>
        </div>
        <div className="connector-card-field-row">
          <div className="connector-card-field-group">
            <span className="connector-card-field-label">EXPIRATION</span>
            <div
              className="connector-card-field-slot"
              data-placeholder="MM / YY"
              ref={expirySlotRef}
            />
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
    </CheckoutChrome>
  );
};

export const PayPalCardFields: React.FC<PayPalCardFieldsProps> = (props) => {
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
      <CheckoutChrome
        notice={props.notice}
        error={props.error}
        cancelLabel={props.cancelLabel}
        submitLabel={props.submitLabel}
        submitVariant={props.submitVariant}
        cancelDisabled={props.disabled}
        submitDisabled
        onCancel={props.onCancel}
      >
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
      </CheckoutChrome>
    );
  }

  return (
    <PayPalScriptProvider options={options}>
      <PayPalCardFieldsInner {...props} />
    </PayPalScriptProvider>
  );
};
