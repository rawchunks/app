import { describe, expect, it } from 'vitest';
import {
  address,
  ago,
  clock,
  count,
  credits,
  dollars,
  duration,
  mmss,
  ms,
  remaining,
  tx,
  usd,
  usdc,
  usdcToWei,
  wei,
  weiToUsdc,
} from '../src/lib/format';
import { canonical, isEvm, isSvm, same } from '../src/lib/address';

describe('address utilities', () => {
  const evmUpper = '0xAbCdEf0123456789AbCdEf0123456789AbCdEf01';
  const evmLower = evmUpper.toLowerCase();
  const svm = 'J62vBhiY1skwoXLmh3VG7jpgu6nrwczXh7NAfZgZn2tz';

  it('classifies EVM and SVM addresses cleanly', () => {
    expect(isEvm(evmUpper)).toBe(true);
    expect(isEvm(svm)).toBe(false);
    expect(isEvm('0x123')).toBe(false);
    expect(isSvm(svm)).toBe(true);
    expect(isSvm(evmUpper)).toBe(false);
    expect(isSvm('0OIl'.repeat(10))).toBe(false);
  });

  it('normalizes and compares addresses across EVM case and SVM case sensitivity', () => {
    expect(canonical(evmUpper)).toBe(evmLower);
    expect(canonical(`  ${svm}  `)).toBe(svm);
    expect(canonical('')).toBe('');
    expect(same(evmUpper, evmLower)).toBe(true);
    expect(same(svm, svm.toLowerCase())).toBe(false);
    expect(same(null, evmLower)).toBe(false);
  });
});

describe('format utilities', () => {
  it('formats time and duration strings identically to existing UI expectations', () => {
    expect(mmss(0)).toBe('00:00');
    expect(mmss(65)).toBe('01:05');
    expect(mmss(-5)).toBe('00:00');
    expect(clock(0)).toBe('0:00.0');
    expect(clock(72.39)).toBe('1:12.3');
    expect(clock(-1)).toBe('0:00.0');
    expect(duration(0)).toBe('0:00');
    expect(duration(65)).toBe('1:05');
    expect(duration(undefined)).toBe('0:00');
  });

  it('formats millisecond telemetry durations across seconds, minutes, and hours', () => {
    expect(ms(0)).toBe('00.00s');
    expect(ms(12_340)).toBe('12.34s');
    expect(ms(95_000)).toBe('01:35');
    expect(ms(3_661_000)).toBe('01:01:01');
  });

  it('formats remaining expiry and relative ago timestamps', () => {
    const now = 1_700_000_000_000;
    expect(remaining(null, now)).toBe('—');
    expect(remaining(now - 1000, now)).toBe('Expired');
    expect(remaining(now + 45 * 60_000, now)).toBe('45m remaining');
    expect(remaining(now + (3 * 60 + 15) * 60_000, now)).toBe('3h 15m remaining');
    expect(remaining(now + 50 * 3_600_000, now)).toBe('2d 2h remaining');

    expect(ago(null, now)).toBe('—');
    expect(ago(now - 30_000, now)).toBe('30s ago');
    expect(ago(now - 5 * 60_000, now)).toBe('5m ago');
    expect(ago(now - 4 * 3_600_000, now)).toBe('4h ago');
    expect(ago(now - 3 * 86_400_000, now)).toBe('3d ago');
  });

  it('formats addresses and transaction hashes', () => {
    expect(address('0x1234567890abcdef1234567890abcdef12345678')).toBe('0x1234…5678');
    expect(address('J62vBhiY1skwoXLmh3VG7jpgu6nrwczXh7NAfZgZn2tz')).toBe('J62v…n2tz');
    expect(address(null, 'ANON')).toBe('ANON');
    expect(tx('0x1234567890abcdef')).toBe('0x1234…cdef');
    expect(tx('short')).toBe('short');
    expect(tx(null)).toBe('');
  });

  it('formats USD, USDC, wei, credits, dollars, and compact counts', () => {
    expect(usd(0)).toBe('$0.00');
    expect(usd(0.0025)).toBe('$0.0025');
    expect(usd(0.25)).toBe('$0.25');
    expect(usd(0.255)).toBe('$0.255');
    expect(usd(1234.5)).toBe('$1,234.50');
    expect(usd(5, false)).toBe('5.00');

    expect(usdc('5000000')).toBe('$5.00');
    expect(wei(2_500_000n)).toBe('$2.50');
    expect(weiToUsdc('1250000')).toBe(1.25);
    expect(usdcToWei(1.25)).toBe(1_250_000n);

    expect(credits('5000000')).toBe('500');
    expect(credits('25000000')).toBe('2.5K');
    expect(dollars('5000000')).toBe('5');
    expect(dollars('2500000')).toBe('2.5');

    expect(count(0)).toBe('0');
    expect(count(999)).toBe('999');
    expect(count(1_500)).toBe('1.5K');
    expect(count(2_000)).toBe('2K');
    expect(count(2_400_000)).toBe('2.4M');
  });
});
