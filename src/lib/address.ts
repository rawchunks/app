const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function isHexChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

export function isEvm(value?: string | null): value is `0x${string}` {
  if (!value) return false;
  const trimmed = value.trim();
  if (trimmed.length !== 42) return false;
  if (trimmed[0] !== '0' || (trimmed[1] !== 'x' && trimmed[1] !== 'X')) return false;
  for (let i = 2; i < 42; i++) {
    if (!isHexChar(trimmed.charCodeAt(i))) return false;
  }
  return true;
}

export function isSvm(value?: string | null): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (trimmed.length < 32 || trimmed.length > 44) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (!BASE58.includes(trimmed[i])) return false;
  }
  return true;
}

export function canonical(value?: string | null): string {
  if (!value) return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  return isEvm(trimmed) ? trimmed.toLowerCase() : trimmed;
}

export function same(a?: string | null, b?: string | null): boolean {
  const ca = canonical(a);
  const cb = canonical(b);
  return Boolean(ca && cb && ca === cb);
}
