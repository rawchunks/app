export const POLICY_VERSION = '1.0.0';
export const POLICY_TYPE = 'ai_passthrough';

export type PointIcon = 'cpu' | 'file' | 'lock' | 'alert' | 'shield';

export interface Point {
  readonly icon: PointIcon;
  readonly term: string;
  readonly text: string;
}

export const POINTS: readonly Point[] = [
  {
    icon: 'cpu',
    term: 'Technical conduit',
    text: 'Rawchunks acts solely as a technical relay to generation models operated by independent third-party providers. Rawchunks does not own, operate, or validate those providers.',
  },
  {
    icon: 'file',
    term: 'Third-party governance',
    text: "Your briefs, pictures, and transmitted inputs are governed by each provider's terms of service and privacy policy where they apply.",
  },
  {
    icon: 'lock',
    term: 'Zero training on your data',
    text: 'Rawchunks does not use your prompts, likeness material, or outputs to train general models, and prohibits upstream providers from doing so on its behalf.',
  },
  {
    icon: 'alert',
    term: 'Probabilistic outputs',
    text: 'Generated audio, music, and lyrics are probabilistic, may contain inaccuracies, and do not constitute professional advice. You assume the risks of publication.',
  },
  {
    icon: 'shield',
    term: 'Discharge of liability',
    text: 'Rawchunks is not liable for damages arising from third-party provider acts, service interruptions, model omissions, or data handling.',
  },
] as const;

export interface Signer {
  address: string;
  signMessage: (options: { message: string }) => Promise<string>;
}

export function resolveSigner(
  account?: Partial<Signer> | null,
  adminWallet?: { getAccount?: () => Partial<Signer> | null | undefined } | null,
): Signer | null {
  if (
    account &&
    typeof account.address === 'string' &&
    account.address.trim() &&
    typeof account.signMessage === 'function'
  ) {
    return {
      address: account.address.trim(),
      signMessage: account.signMessage.bind(account),
    };
  }
  const adminAccount = adminWallet?.getAccount?.();
  if (
    adminAccount &&
    typeof adminAccount.address === 'string' &&
    adminAccount.address.trim() &&
    typeof adminAccount.signMessage === 'function'
  ) {
    return {
      address: adminAccount.address.trim(),
      signMessage: adminAccount.signMessage.bind(adminAccount),
    };
  }
  return null;
}

export function buildTermsMessage(address: string, timestamp: string): string {
  return [
    '=== Rawchunks GENERATION DISCLAIMER & TERMS ===',
    `Policy Version: ${POLICY_VERSION} (2026-09-22)`,
    `Signer Address: ${address}`,
    `Timestamp: ${timestamp}`,
    '',
    'By signing this statement, you acknowledge and agree that:',
    '1. Technical Conduit: Rawchunks acts solely as a technical relay to generation models operated by independent third-party providers. We do not own, operate, or validate these third-party models.',
    "2. Third-Party Governance: Your prompts, inputs, and transmitted data are governed by each applicable provider's terms of service and privacy policy.",
    '3. Zero General Training: Rawchunks does not use your data to train general models, and we prohibit upstream providers from doing so on our behalf.',
    '4. Probabilistic Outputs: Generated outputs are probabilistic, may contain inaccuracies, and do not constitute professional advice. You assume all risks.',
    '5. Discharge of Liability: Rawchunks disclaims all liability for third-party provider acts, omissions, outages, data handling, and outputs.',
  ].join('\n');
}
