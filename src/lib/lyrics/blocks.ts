import { ensureTagBrackets } from './tags';

export interface LyricBlock {
  id: string;
  tags: string[];
  text: string;
}

export function collapseWhitespace(raw: string): string {
  let out = '';
  let prevSpace = true;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (!prevSpace) {
        out += ' ';
        prevSpace = true;
      }
    } else {
      out += ch;
      prevSpace = false;
    }
  }
  return out.endsWith(' ') ? out.slice(0, -1) : out;
}

export function isBracketOnlyLine(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return false;
  let depth = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      if (depth === 0) return false;
      depth -= 1;
    } else if (depth === 0 && ch !== ' ' && ch !== '\t') {
      return false;
    }
  }
  return depth === 0;
}

/**
 * Deterministic bracket tag scanner for a single line.
 * Returns the bracketed tag tokens when the line consists solely of `[...]` tags
 * separated by spaces/tabs, or `null` when any non-bracket text is present.
 */
export function extractBracketTags(line: string): string[] | null {
  const tags: string[] = [];
  let i = 0;
  const len = line.length;
  while (i < len) {
    const ch = line[i];
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch !== '[') return null;
    const close = line.indexOf(']', i + 1);
    if (close === -1) return null;
    const inner = line.slice(i + 1, close);
    if (!inner.length) return null;
    const token = ensureTagBrackets(inner);
    if (token) tags.push(token);
    i = close + 1;
  }
  return tags.length > 0 ? tags : null;
}

export function createBlock(tags: string[] = [], text = ''): LyricBlock {
  return {
    id: `block-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    tags: tags.map(ensureTagBrackets).filter(Boolean),
    text,
  };
}

/**
 * Parses structured text or JSON lyric payloads into ordered blocks with tags and lyrics.
 */
export function parseLyricsToBlocks(input: string): LyricBlock[] {
  const trimmed = input.trim();
  if (!trimmed) {
    return [createBlock(['[Intro]'], '')];
  }

  if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === 'object') {
        return parsed.map((item, idx) => ({
          id: `block-${Date.now()}-${idx}`,
          tags: Array.isArray(item.tags)
            ? item.tags.map((t: string) => ensureTagBrackets(String(t))).filter(Boolean)
            : item.tag
              ? [ensureTagBrackets(String(item.tag))]
              : [],
          text: typeof item.text === 'string' ? item.text : typeof item.lyrics === 'string' ? item.lyrics : '',
        }));
      }
    } catch {
      // Not JSON, continue with bracketed text parsing
    }
  }

  const lines = input.replaceAll('\r\n', '\n').split('\n');
  const blocks: LyricBlock[] = [];
  let currentTags: string[] = [];
  let currentTextLines: string[] = [];

  const flushBlock = () => {
    if (currentTags.length > 0 || currentTextLines.length > 0) {
      blocks.push(createBlock(currentTags, currentTextLines.join('\n').trim()));
      currentTags = [];
      currentTextLines = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineTags = extractBracketTags(line);

    if (lineTags) {
      if (currentTextLines.length > 0) {
        flushBlock();
      }
      for (const token of lineTags) {
        currentTags.push(token);
      }
    } else {
      currentTextLines.push(line);
    }
  }

  flushBlock();

  if (blocks.length === 0) {
    return [createBlock(['[Intro]'], '')];
  }

  return blocks;
}

/**
 * Serializes lyric blocks back to canonical bracketed section format.
 */
export function serializeBlocksToLyrics(blocks: LyricBlock[], original?: string): string {
  if (original !== undefined) {
    const parsed = parseLyricsToBlocks(original);
    if (
      parsed.length === blocks.length &&
      parsed.every(
        (block, index) =>
          block.text === blocks[index].text &&
          JSON.stringify(block.tags) === JSON.stringify(blocks[index].tags),
      )
    ) {
      return original;
    }
  }
  return blocks
    .map((block) => {
      const tagsPart = block.tags
        .map((t) => ensureTagBrackets(t))
        .filter(Boolean)
        .join('\n');
      const textPart = block.text.trim();

      if (tagsPart && textPart) {
        return `${tagsPart}\n${textPart}`;
      }
      return tagsPart || textPart;
    })
    .filter(Boolean)
    .join('\n\n');
}
