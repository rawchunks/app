import { getChains, getChainByNetwork, getExplorerUrl, isMainnet } from '@/lib/chain/registry';

export interface CreatorWalletEntry {
  address: string;
  networkName: string;
  chainTag: 'EVM' | 'SVM';
  explorerUrl?: string | null;
}

export function resolveCreatorWallets(params: {
  primaryAddress?: string | null;
  addresses?: Iterable<string> | null;
  songs?: Array<{ creator?: string | null; network?: string | null }> | null;
  explicitExplorerUrl?: string | null;
}): CreatorWalletEntry[] {
  const { primaryAddress, addresses, songs, explicitExplorerUrl } = params;
  const chains = getChains();
  const mainnet = isMainnet();
  const modeChains = chains.filter((c) => Boolean(c.isTestnet) !== mainnet);
  const pool = modeChains.length > 0 ? modeChains : chains;
  const defaultEvmChain = pool.find(
    (c) => c.namespace === 'eip155' || (c.network ?? '').startsWith('eip155:'),
  );
  const defaultSolChain = pool.find(
    (c) => c.namespace === 'solana' || (c.network ?? '').startsWith('solana:'),
  );

  let evmAddr: string | null = null;
  let evmNet: string | null = null;
  let solAddr: string | null = null;
  let solNet: string | null = null;

  if (Array.isArray(songs)) {
    for (const s of songs) {
      const c = (s.creator || '').trim();
      const n = (s.network || '').trim();
      if (c.startsWith('0x') || n.startsWith('eip155:')) {
        if (!evmAddr && c.startsWith('0x')) evmAddr = c;
        if (!evmNet && n.startsWith('eip155:')) evmNet = n;
      } else if ((c && !c.startsWith('0x')) || n.startsWith('solana:')) {
        if (!solAddr && c && !c.startsWith('0x')) solAddr = c;
        if (!solNet && n.startsWith('solana:')) solNet = n;
      }
    }
  }

  if (addresses) {
    for (const raw of addresses) {
      const a = (raw || '').trim();
      if (!a) continue;
      if (a.startsWith('0x')) {
        if (!evmAddr) evmAddr = a;
      } else if (a.length >= 32) {
        if (!solAddr) solAddr = a;
      }
    }
  }

  const cleanPrimary = (primaryAddress || '').trim();
  if (cleanPrimary) {
    if (cleanPrimary.startsWith('0x')) {
      if (!evmAddr) evmAddr = cleanPrimary;
    } else {
      if (!solAddr) solAddr = cleanPrimary;
    }
  }

  const buildEntry = (addr: string, netId: string | null, isEvm: boolean): CreatorWalletEntry => {
    const chain =
      (netId ? getChainByNetwork(netId) : undefined) ||
      (isEvm ? defaultEvmChain : defaultSolChain);
    const networkName = chain?.name || (isEvm ? 'EVM' : 'Solana');
    let explorerUrl = explicitExplorerUrl || null;
    if (!explorerUrl && chain?.network) {
      const url = getExplorerUrl(chain.network, 'address', addr);
      if (url && url !== '#') explorerUrl = url;
    }
    return {
      address: addr,
      networkName,
      chainTag: isEvm ? 'EVM' : 'SVM',
      explorerUrl,
    };
  };

  const result: CreatorWalletEntry[] = [];
  const primaryIsSol = cleanPrimary && !cleanPrimary.startsWith('0x');

  if (primaryIsSol) {
    if (solAddr) result.push(buildEntry(solAddr, solNet, false));
    if (evmAddr) result.push(buildEntry(evmAddr, evmNet, true));
  } else {
    if (evmAddr) result.push(buildEntry(evmAddr, evmNet, true));
    if (solAddr) result.push(buildEntry(solAddr, solNet, false));
  }

  return result;
}
