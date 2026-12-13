export type MacroMethod =
  | 'fast'
  | 'slow'
  | 'speed'
  | 'gain'
  | 'lpf'
  | 'hpf'
  | 'pan'
  | 'room'
  | 'delay'
  | 'scale'
  | 'rev'
  | 'jux'
  | 'degrade'
  | 'degradeBy';

export interface ModifierCall {
  method: string;
  start: number;
  end: number;
  argStart: number;
  argEnd: number;
  argText: string;
  numberValue: number | null;
  stringValue: string | null;
}

function isIdentChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function parseNumericLiteral(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const val = Number(trimmed);
  return Number.isFinite(val) ? val : null;
}

function parseStringLiteral(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return null;
  const quote = trimmed[0];
  if ((quote !== '"' && quote !== "'") || trimmed[trimmed.length - 1] !== quote) {
    return null;
  }
  return trimmed.slice(1, -1).trim();
}

/**
 * Structured, non-regex scanner for chained `.method(arg)` calls in Strudel code.
 * Ignores occurrences inside string literals and line/block comments.
 */
export function findModifierCalls(code: string, methodFilter?: string): ModifierCall[] {
  const calls: ModifierCall[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1];

    // Skip single-line comments
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && code[i] !== '\n') i++;
      continue;
    }

    // Skip block comments
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }

    // Skip quoted strings
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      while (i < len) {
        if (code[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (code[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === '.' && i + 1 < len && isIdentStart(code[i + 1])) {
      const dotPos = i;
      let j = i + 1;
      while (j < len && isIdentChar(code[j])) j++;
      const method = code.slice(dotPos + 1, j);

      let k = j;
      while (k < len && isWhitespace(code[k])) k++;
      if (k < len && code[k] === '(') {
        const argStart = k + 1;
        let depth = 1;
        let p = argStart;
        let inSingle = false;
        let inDouble = false;

        while (p < len && depth > 0) {
          const cur = code[p];
          if (cur === '\\' && (inSingle || inDouble) && p + 1 < len) {
            p += 2;
            continue;
          }
          if (cur === "'" && !inDouble) {
            inSingle = !inSingle;
          } else if (cur === '"' && !inSingle) {
            inDouble = !inDouble;
          } else if (!inSingle && !inDouble) {
            if (cur === '(') depth++;
            else if (cur === ')') depth--;
          }
          p++;
        }

        if (depth === 0) {
          const argEnd = p - 1;
          const argText = code.slice(argStart, argEnd);
          if (!methodFilter || method === methodFilter) {
            calls.push({
              method,
              start: dotPos,
              end: p,
              argStart,
              argEnd,
              argText,
              numberValue: parseNumericLiteral(argText),
              stringValue: parseStringLiteral(argText),
            });
          }
          i = p;
          continue;
        }
      }
    }

    i++;
  }

  return calls;
}

export function formatModifierNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  const fixed = value.toFixed(2);
  let end = fixed.length;
  while (end > 0 && fixed[end - 1] === '0') end--;
  if (end > 0 && fixed[end - 1] === '.') end--;
  return fixed.slice(0, end);
}

/**
 * Reads the numeric value of the first chained `.method(num)` call, or returns `fallback`.
 */
export function readModifier(code: string, method: MacroMethod, fallback: number): number {
  const calls = findModifierCalls(code, method);
  for (const call of calls) {
    if (call.numberValue !== null) return call.numberValue;
  }
  return fallback;
}

interface TopLevelSpan {
  start: number;
  end: number;
}

/**
 * Peeks ahead from `pos`, skipping whitespace and line/block comments, and returns the
 * next significant code character (or `''` at EOF).
 */
function peekNextCodeChar(code: string, pos: number): string {
  const len = code.length;
  let i = pos;
  while (i < len) {
    const ch = code[i];
    const next = code[i + 1];
    if (isWhitespace(ch)) {
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    return ch;
  }
  return '';
}

/**
 * Splits a Strudel program into top-level expression spans (ignoring comments, string literals,
 * balanced parentheses/brackets/braces, and newline-chained `.method(...)` continuations).
 */
function findTopLevelExpressions(code: string): TopLevelSpan[] {
  const spans: TopLevelSpan[] = [];
  const len = code.length;
  let i = 0;
  let pDepth = 0;
  let bDepth = 0;
  let cDepth = 0;
  let curStart = -1;
  let curEnd = -1;

  const flush = () => {
    if (curStart >= 0 && curEnd > curStart) {
      spans.push({ start: curStart, end: curEnd });
    }
    curStart = -1;
    curEnd = -1;
  };

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1];

    // Single-line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && code[i] !== '\n') i++;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }

    // Quoted string literal
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      if (curStart < 0) curStart = i;
      i++;
      while (i < len) {
        if (code[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (code[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      curEnd = i;
      continue;
    }

    const atTop = pDepth === 0 && bDepth === 0 && cDepth === 0;
    if (atTop && (ch === ',' || ch === ';')) {
      flush();
      i++;
      continue;
    }

    if (atTop && ch === '\n') {
      if (curStart >= 0) {
        const nextSig = peekNextCodeChar(code, i + 1);
        if (
          nextSig &&
          nextSig !== '.' &&
          nextSig !== ',' &&
          nextSig !== ';' &&
          nextSig !== ')' &&
          nextSig !== ']' &&
          nextSig !== '}'
        ) {
          flush();
        }
      }
      i++;
      continue;
    }

    if (isWhitespace(ch)) {
      i++;
      continue;
    }

    if (ch === '(') pDepth++;
    else if (ch === ')') pDepth = Math.max(0, pDepth - 1);
    else if (ch === '[') bDepth++;
    else if (ch === ']') bDepth = Math.max(0, bDepth - 1);
    else if (ch === '{') cDepth++;
    else if (ch === '}') cDepth = Math.max(0, cDepth - 1);

    if (curStart < 0) curStart = i;
    curEnd = i + 1;
    i++;
  }

  flush();
  return spans;
}

/**
 * Replaces the first chained `.method(...)` call with `.method(value)`, or appends it cleanly.
 * Safely handles multi-line patterns, trailing comments/semicolons, and multi-expression stacks.
 */
export function setModifier(
  code: string,
  method: MacroMethod,
  value: number,
  defaultCode = '',
): string {
  const baseCode = code.trim() || defaultCode;
  if (!baseCode) return '';
  const formatted = formatModifierNumber(value);
  const calls = findModifierCalls(baseCode, method);
  const target = calls.find((c) => c.numberValue !== null) ?? calls[0];
  if (target) {
    return `${baseCode.slice(0, target.start)}.${method}(${formatted})${baseCode.slice(target.end)}`;
  }

  const spans = findTopLevelExpressions(baseCode);
  if (spans.length === 0) {
    return `${baseCode}.${method}(${formatted})`;
  }
  if (spans.length === 1) {
    const end = spans[0].end;
    return `${baseCode.slice(0, end)}.${method}(${formatted})${baseCode.slice(end)}`;
  }

  const leading = baseCode.slice(0, spans[0].start);
  const trailing = baseCode.slice(spans[spans.length - 1].end);
  const body = spans.map((s) => `  ${baseCode.slice(s.start, s.end).trim()}`).join(',\n');
  return `${leading}stack(\n${body}\n).${method}(${formatted})${trailing}`;
}

/**
 * Removes all chained `.method(...)` calls from a Strudel expression.
 */
export function removeModifier(code: string, method: MacroMethod): string {
  const calls = findModifierCalls(code, method);
  if (calls.length === 0) return code;
  let result = '';
  let cursor = 0;
  for (const call of calls) {
    result += code.slice(cursor, call.start);
    cursor = call.end;
  }
  result += code.slice(cursor);
  return result;
}
