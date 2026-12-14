import { MULTI_WORD_BY_FIRST_WORD } from './keywords';

// --- Token definition ---
export interface Token {
  type:
    | 'word'
    | 'string'
    | 'number'
    | 'operator'
    | 'comma'
    | 'oparen'
    | 'cparen'
    | 'dot'
    | 'semicolon'
    | 'star'
    | 'comment';
  value: string;
  // Precomputed upper-case value for 'word' tokens (empty string otherwise).
  upper: string;
  hasPrecedingNewline: boolean;
  start?: number;
  end?: number;
  isTombstone?: boolean;
}

export interface CancellationTokenLike {
  readonly isCancellationRequested: boolean;
}

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof setImmediate === 'function') {
      setImmediate(resolve);
    } else {
      setTimeout(resolve, 0);
    }
  });
}

export function makeToken(
  type: Token['type'],
  value: string,
  hasPrecedingNewline = false,
  start?: number,
  end?: number,
): Token {
  let upper = '';
  if (type === 'word') {
    const firstChar = value.charCodeAt(0);
    // Skip uppercase computation for bracketed [...] and quoted "..." identifiers
    if (firstChar !== 91 && firstChar !== 34) {
      upper = value.toUpperCase();
    }
  }
  const token: Token = {
    type,
    value,
    upper,
    hasPrecedingNewline,
  };
  if (start !== undefined) token.start = start;
  if (end !== undefined) token.end = end;
  return token;
}

// Character classification by char code
function isWhitespaceCode(c: number): boolean {
  return c === 32 || (c >= 9 && c <= 13) || c === 160; // space, \t \n \v \f \r, nbsp
}

function isDigitCode(c: number): boolean {
  return c >= 48 && c <= 57; // 0-9
}

function isWordStartCode(c: number): boolean {
  return (
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    c === 95 || // _
    c === 64 || // @
    c === 35 || // #
    c === 36 || // $
    (c >= 128 && !isWhitespaceCode(c)) // Non-ASCII / Unicode letters
  );
}

function isWordCharCode(c: number): boolean {
  return (
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    (c >= 48 && c <= 57) || // 0-9
    c === 95 || // _
    c === 36 || // $
    c === 64 || // @
    c === 35 || // #
    (c >= 128 && !isWhitespaceCode(c)) // Non-ASCII / Unicode characters
  );
}

interface TokenizeState {
  i: number;
  hasNewline: boolean;
}

function tokenizeChunk(
  input: string,
  len: number,
  state: TokenizeState,
  tokens: Token[],
  maxIndex: number,
): void {
  const push = (type: Token['type'], value: string, start: number, end: number) => {
    tokens.push(makeToken(type, value, state.hasNewline, start, end));
    state.hasNewline = false;
  };

  while (state.i < maxIndex) {
    const i = state.i;
    const code = input.charCodeAt(i);

    // Skip whitespace
    if (isWhitespaceCode(code)) {
      if (code === 10 || code === 13) {
        state.hasNewline = true;
      }
      state.i = i + 1;
      continue;
    }

    // N-prefixed string literal (N'...')
    if ((code === 78 || code === 110) && input.charCodeAt(i + 1) === 39) {
      let end = i + 2;
      while (end < len) {
        if (input.charCodeAt(end) === 39) {
          if (input.charCodeAt(end + 1) === 39) {
            end += 2;
          } else {
            end++;
            break;
          }
        } else {
          end++;
        }
      }
      push('string', input.slice(i, end), i, end);
      state.i = end;
      continue;
    }

    // String literal ('...')
    if (code === 39) {
      let end = i + 1;
      while (end < len) {
        if (input.charCodeAt(end) === 39) {
          if (input.charCodeAt(end + 1) === 39) {
            end += 2;
          } else {
            end++;
            break;
          }
        } else {
          end++;
        }
      }
      push('string', input.slice(i, end), i, end);
      state.i = end;
      continue;
    }

    // Single-line comment (-- ...)
    if (code === 45 && input.charCodeAt(i + 1) === 45) {
      let end = i + 2;
      while (end < len && input.charCodeAt(end) !== 10 && input.charCodeAt(end) !== 13) end++;
      push('comment', input.slice(i, end).trim(), i, end);
      state.i = end;
      continue;
    }

    // Block comment (/* ... */) with nesting support
    if (code === 47 && input.charCodeAt(i + 1) === 42) {
      let depth = 1;
      let end = i + 2;
      while (end < len && depth > 0) {
        const cur = input.charCodeAt(end);
        const nxt = input.charCodeAt(end + 1);
        if (cur === 47 && nxt === 42) {
          depth++;
          end += 2;
        } else if (cur === 42 && nxt === 47) {
          depth--;
          end += 2;
        } else {
          end++;
        }
      }
      push('comment', input.slice(i, end), i, end);
      state.i = end;
      continue;
    }

    // Bracketed identifier [...] (supporting escaped ]] inside)
    if (code === 91) {
      let end = i + 1;
      while (end < len) {
        if (input.charCodeAt(end) === 93) {
          if (input.charCodeAt(end + 1) === 93) {
            end += 2; // skip escaped ]]
          } else {
            end++;
            break;
          }
        } else {
          end++;
        }
      }
      push('word', input.slice(i, end), i, end);
      state.i = end;
      continue;
    }

    // Double-quoted identifier "..." (supporting escaped "" inside)
    if (code === 34) {
      let end = i + 1;
      while (end < len) {
        if (input.charCodeAt(end) === 34) {
          if (input.charCodeAt(end + 1) === 34) {
            end += 2; // skip escaped ""
          } else {
            end++;
            break;
          }
        } else {
          end++;
        }
      }
      push('word', input.slice(i, end), i, end);
      state.i = end;
      continue;
    }

    // Word (identifier, keyword, variable, system variable)
    if (isWordStartCode(code)) {
      let end = i;
      if (code === 64 && input.charCodeAt(i + 1) === 64)
        end = i + 2; // @@
      else if (code === 35 && input.charCodeAt(i + 1) === 35)
        end = i + 2; // ##
      else if (code === 64 || code === 35) end = i + 1; // @ or #

      while (end < len && isWordCharCode(input.charCodeAt(end))) end++;
      push('word', input.slice(i, end), i, end);
      state.i = end;
      continue;
    }

    // Number (including hex 0x..., decimals, and scientific notation 1e5, 1.5e-3)
    if (isDigitCode(code) || (code === 46 && isDigitCode(input.charCodeAt(i + 1)))) {
      let end = i;
      // Hexadecimal literal (0x... or 0X...)
      if (code === 48 && (input.charCodeAt(i + 1) === 120 || input.charCodeAt(i + 1) === 88)) {
        end = i + 2;
        while (
          end < len &&
          (isDigitCode(input.charCodeAt(end)) ||
            (input.charCodeAt(end) >= 65 && input.charCodeAt(end) <= 70) ||
            (input.charCodeAt(end) >= 97 && input.charCodeAt(end) <= 102))
        ) {
          end++;
        }
      } else {
        let hasDot = code === 46;
        if (hasDot) {
          end = i + 1;
        }
        while (end < len) {
          const ch = input.charCodeAt(end);
          if (isDigitCode(ch)) {
            end++;
          } else if (ch === 46 && !hasDot && input.charCodeAt(end + 1) !== 46) {
            hasDot = true;
            end++;
          } else {
            break;
          }
        }
        // Scientific notation (e.g. 1e5, 2.5e-3, 1E+10)
        if (end < len && (input.charCodeAt(end) === 101 || input.charCodeAt(end) === 69)) {
          const nextC = input.charCodeAt(end + 1);
          if (
            isDigitCode(nextC) ||
            ((nextC === 43 || nextC === 45) && isDigitCode(input.charCodeAt(end + 2)))
          ) {
            end += nextC === 43 || nextC === 45 ? 2 : 1;
            while (end < len && isDigitCode(input.charCodeAt(end))) end++;
          }
        }
      }
      push('number', input.slice(i, end), i, end);
      state.i = end;
      continue;
    }

    // Punctuation and operators
    if (code === 40) {
      // (
      push('oparen', '(', i, i + 1);
      state.i = i + 1;
      continue;
    }
    if (code === 41) {
      // )
      push('cparen', ')', i, i + 1);
      state.i = i + 1;
      continue;
    }
    if (code === 44) {
      // ,
      push('comma', ',', i, i + 1);
      state.i = i + 1;
      continue;
    }
    if (code === 46) {
      // .
      push('dot', '.', i, i + 1);
      state.i = i + 1;
      continue;
    }
    if (code === 59) {
      // ;
      push('semicolon', ';', i, i + 1);
      state.i = i + 1;
      continue;
    }

    // Scope resolution operator ::
    if (code === 58 && input.charCodeAt(i + 1) === 58) {
      push('operator', '::', i, i + 2);
      state.i = i + 2;
      continue;
    }

    // Star or compound assign *=
    if (code === 42) {
      if (input.charCodeAt(i + 1) === 61) {
        push('operator', '*=', i, i + 2);
        state.i = i + 2;
        continue;
      }
      push('star', '*', i, i + 1);
      state.i = i + 1;
      continue;
    }

    // SQL Server 2025 string concatenation operators || and ||=
    if (code === 124 && input.charCodeAt(i + 1) === 124) {
      if (input.charCodeAt(i + 2) === 61) {
        push('operator', '||=', i, i + 3);
        state.i = i + 3;
      } else {
        push('operator', '||', i, i + 2);
        state.i = i + 2;
      }
      continue;
    }

    // Multi-char comparison and compound assignment operators
    const nextCode = input.charCodeAt(i + 1);
    if (nextCode === 61) {
      // =, so check +=, -=, /=, %=, &=, ^=, |=, !=, >=, <=
      if (
        code === 43 || // +=
        code === 45 || // -=
        code === 47 || // /=
        code === 37 || // %=
        code === 38 || // &=
        code === 94 || // ^=
        code === 124 || // |=
        code === 33 || // !=
        code === 62 || // >=
        code === 60 // <=
      ) {
        push('operator', input.slice(i, i + 2), i, i + 2);
        state.i = i + 2;
        continue;
      }
    }
    if (code === 60 && nextCode === 62) {
      // <>
      push('operator', '<>', i, i + 2);
      state.i = i + 2;
      continue;
    }
    if (code === 33 && (nextCode === 62 || nextCode === 60)) {
      // !> or !<
      push('operator', input.slice(i, i + 2), i, i + 2);
      state.i = i + 2;
      continue;
    }

    // Single char operators (=, <, >, +, -, /, %, &, |, ^, ~, :) and any other symbol
    push('operator', input[i], i, i + 1);
    state.i = i + 1;
  }
}

// --- Tokenizer ---
export function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  const len = input.length;
  const state: TokenizeState = { i: 0, hasNewline: true };
  tokenizeChunk(input, len, state, tokens, len);
  return tokens;
}

export async function tokenizeAsync(
  input: string,
  cancellationToken?: CancellationTokenLike,
): Promise<Token[]> {
  if (cancellationToken?.isCancellationRequested) {
    return [];
  }

  const len = input.length;
  if (len <= 65536) {
    return tokenize(input);
  }

  const tokens: Token[] = [];
  const state: TokenizeState = { i: 0, hasNewline: true };
  let lastYieldTime = performance.now();

  while (state.i < len) {
    if (cancellationToken?.isCancellationRequested) {
      return [];
    }
    const chunkEnd = Math.min(len, state.i + 20000);
    tokenizeChunk(input, len, state, tokens, chunkEnd);

    if (state.i < len && performance.now() - lastYieldTime >= 8) {
      await yieldToEventLoop();
      lastYieldTime = performance.now();
      if (cancellationToken?.isCancellationRequested) {
        return [];
      }
    }
  }

  return tokens;
}

function mergeMultiWordKeywordsChunk(
  tokens: Token[],
  len: number,
  state: { i: number },
  result: Token[],
  maxIndex: number,
): void {
  while (state.i < maxIndex) {
    const i = state.i;
    const tok = tokens[i];
    if (tok.type === 'word') {
      const candidates = MULTI_WORD_BY_FIRST_WORD.get(tok.upper);
      let matched = false;
      if (candidates) {
        for (let c = 0; c < candidates.length; c++) {
          const cand = candidates[c];
          const patLen = cand.length;
          if (i + patLen > len) continue;
          const pattern = cand.pattern;
          let allMatch = true;
          for (let j = 1; j < patLen; j++) {
            const t = tokens[i + j];
            if (t.type !== 'word' || t.upper !== pattern[j]) {
              allMatch = false;
              break;
            }
          }
          if (allMatch) {
            let combinedValue = tok.value;
            for (let j = 1; j < patLen; j++) {
              combinedValue += ' ' + tokens[i + j].value;
            }
            const merged: Token = {
              type: 'word',
              value: combinedValue,
              upper: cand.joinedUpper,
              hasPrecedingNewline: tok.hasPrecedingNewline,
            };
            if (tok.start !== undefined) merged.start = tok.start;
            const lastEnd = tokens[i + patLen - 1].end;
            if (lastEnd !== undefined) merged.end = lastEnd;
            result.push(merged);
            state.i = i + patLen;
            matched = true;
            break;
          }
        }
      }
      if (!matched) {
        result.push(tok);
        state.i = i + 1;
      }
    } else {
      result.push(tok);
      state.i = i + 1;
    }
  }
}

// Merge consecutive word tokens that form multi-word keywords
export function mergeMultiWordKeywords(tokens: Token[]): Token[] {
  const result: Token[] = [];
  const len = tokens.length;
  const state = { i: 0 };
  mergeMultiWordKeywordsChunk(tokens, len, state, result, len);
  return result;
}

export async function mergeMultiWordKeywordsAsync(
  tokens: Token[],
  cancellationToken?: CancellationTokenLike,
): Promise<Token[]> {
  if (cancellationToken?.isCancellationRequested) {
    return [];
  }
  const len = tokens.length;
  if (len <= 5000) {
    return mergeMultiWordKeywords(tokens);
  }

  const result: Token[] = [];
  const state = { i: 0 };
  let lastYieldTime = performance.now();

  while (state.i < len) {
    if (cancellationToken?.isCancellationRequested) {
      return [];
    }
    const chunkEnd = Math.min(len, state.i + 5000);
    mergeMultiWordKeywordsChunk(tokens, len, state, result, chunkEnd);

    if (state.i < len && performance.now() - lastYieldTime >= 8) {
      await yieldToEventLoop();
      lastYieldTime = performance.now();
      if (cancellationToken?.isCancellationRequested) {
        return [];
      }
    }
  }

  return result;
}
