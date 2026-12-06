function compactBigInt(value: bigint, unit: bigint, places: number): string {
  const scale = 10n ** BigInt(places);
  const rounded = (value * scale + unit / 2n) / unit;
  const whole = rounded / scale;
  const frac = rounded % scale;
  if (frac === 0n) return String(whole);
  let fracStr = frac.toString().padStart(places, '0');
  while (fracStr.endsWith('0')) fracStr = fracStr.slice(0, -1);
  return `${whole}.${fracStr}`;
}

export function mmss(secs?: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(secs) ? (secs as number) : 0));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function clock(secs?: number): string {
  if (secs == null || !Number.isFinite(secs) || secs < 0) return '0:00.0';
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  const ds = Math.floor((secs % 1) * 10);
  return `${m}:${String(s).padStart(2, '0')}.${ds}`;
}

export function duration(secs?: number): string {
  if (!secs || secs <= 0 || !Number.isFinite(secs)) return '0:00';
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

export function ms(value: number): string {
  const safe = Math.max(0, Math.round(Number(value) || 0));
  if (safe < 60_000) {
    const secs = Math.floor(safe / 1000);
    const cs = Math.floor((safe % 1000) / 10);
    return `${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}s`;
  }
  if (safe < 3_600_000) {
    const totalSecs = Math.floor(safe / 1000);
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  const totalSecs = Math.floor(safe / 1000);
  const hrs = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  const secs = totalSecs % 60;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function remaining(expiresAt: number | null, now = Date.now()): string {
  if (!expiresAt) return '—';
  const diffMs = expiresAt - now;
  if (diffMs <= 0) return 'Expired';
  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  const mins = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
  if (hours > 24) {
    const days = Math.floor(hours / 24);
    return `${days}d ${hours % 24}h remaining`;
  }
  if (hours > 0) return `${hours}h ${mins}m remaining`;
  return `${mins}m remaining`;
}

export function ago(ts?: number | string | null, now = Date.now()): string {
  if (!ts) return '—';
  const parsed = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!Number.isFinite(parsed) || parsed <= 0) return '—';
  const diffSec = Math.max(1, Math.floor((now - parsed) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

export function address(value?: string | null, fallback = ''): string {
  const raw = (value || '').trim();
  if (!raw) return fallback;
  if (raw.length < 12) return raw;
  return raw.startsWith('0x') || raw.startsWith('0X')
    ? `${raw.slice(0, 6)}…${raw.slice(-4)}`
    : `${raw.slice(0, 4)}…${raw.slice(-4)}`;
}

export function tx(txHash?: string | null): string {
  if (!txHash) return '';
  if (txHash.length <= 12) return txHash;
  return `${txHash.slice(0, 6)}…${txHash.slice(-4)}`;
}

export function usd(val: number, withSymbol = true): string {
  const prefix = withSymbol ? '$' : '';
  if (!Number.isFinite(val) || val <= 0) return `${prefix}0.00`;
  if (val < 0.01) return `${prefix}${val.toFixed(4)}`;
  if (val < 1) {
    const fixed3 = val.toFixed(3);
    return fixed3.endsWith('0') ? `${prefix}${val.toFixed(2)}` : `${prefix}${fixed3}`;
  }
  return `${prefix}${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function usdc(value: string | number, decimals = 2): string {
  const raw = typeof value === 'number'
    ? (Number.isFinite(value) ? value : 0)
    : (Number.parseInt(value, 10) || 0);
  return `$${(raw / 1_000_000).toFixed(decimals)}`;
}

export function wei(value: string | number | bigint, decimals = 2): string {
  const raw = typeof value === 'bigint'
    ? Number(value)
    : typeof value === 'number'
      ? (Number.isFinite(value) ? value : 0)
      : (Number.parseInt(value, 10) || 0);
  return `$${(raw / 1_000_000).toFixed(decimals)}`;
}

export function weiToUsdc(value: string | number): number {
  const raw = typeof value === 'number' ? value : (Number.parseInt(value, 10) || 0);
  return raw / 1_000_000;
}

export function usdcToWei(value: string | number): bigint {
  const num = typeof value === 'number' ? value : (Number.parseFloat(value) || 0);
  return BigInt(Math.round(num * 1_000_000));
}

export function credits(atomics: string): string {
  const value = BigInt(atomics || '0');
  return value >= 10_000_000n ? `${compactBigInt(value, 10_000_000n, 2)}K` : compactBigInt(value, 10_000n, 2);
}

export function dollars(atomics: string): string {
  return compactBigInt(BigInt(atomics || '0'), 1_000_000n, 2);
}

export function count(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  const safe = Math.floor(value);
  if (safe < 1_000) return String(safe);
  if (safe < 1_000_000) {
    const k = (safe / 1_000).toFixed(1);
    return `${k.endsWith('.0') ? k.slice(0, -2) : k}K`;
  }
  const m = (safe / 1_000_000).toFixed(1);
  return `${m.endsWith('.0') ? m.slice(0, -2) : m}M`;
}
