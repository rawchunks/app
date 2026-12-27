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
    term: 'Service scope',
    text: 'Rawchunks provides audio creation, editing, and publishing tools powered by hosted studio engines and external APIs.',
  },
  {
    icon: 'file',
    term: 'External API terms',
    text: "Inputs sent to external API providers are also subject to those providers' applicable terms of service and privacy policies.",
  },
  {
    icon: 'lock',
    term: 'Model training policy',
    text: 'Rawchunks does not use your prompts, voice recordings, or tracks to train general models, and configures external APIs with zero-retention or opt-out settings where supported.',
  },
  {
    icon: 'alert',
    term: 'No legal or rights warranty',
    text: 'Generated and edited outputs are probabilistic and not cleared for third-party rights. You are responsible for reviewing outputs and holding rights to anything you publish.',
  },
  {
    icon: 'shield',
    term: 'Limitation of liability',
    text: 'To the maximum extent permitted by law, Rawchunks is not liable for service interruptions, output inaccuracies, or unauthorized publication.',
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
    '1. Service Scope: Rawchunks provides audio creation, editing, and publishing tools powered by hosted studio engines and external APIs.',
    "2. External API Terms: Inputs routed to external API providers are also governed by those providers' applicable terms of service and privacy policies.",
    '3. Model Training Policy: Rawchunks does not use your prompts, voice recordings, or tracks to train general models, and configures external APIs with zero-retention or opt-out settings where supported.',
    '4. No Legal or Rights Warranty: Generated and edited outputs are probabilistic and not cleared for third-party rights. You are responsible for reviewing and holding rights to anything you publish.',
    '5. Limitation of Liability: To the maximum extent permitted by law, Rawchunks disclaims liability for service interruptions, output inaccuracies, and unauthorized publication.',
  ].join('\n');
}
