import {
  CLAUSE_KEYWORDS,
  CREATE_DROP_OBJECT_KEYWORDS,
  FUNCTIONS,
  JOIN_START_KEYWORDS,
  KEYWORDS,
  STATEMENT_START_KEYWORDS,
  TYPES_WITH_PARAMS,
  VALUE_KEYWORDS,
  WITH_OPTION_KEYWORDS,
  XML_METHODS,
} from './keywords';
import {
  CancellationTokenLike,
  Token,
  makeToken,
  mergeMultiWordKeywords,
  mergeMultiWordKeywordsAsync,
  tokenize,
  tokenizeAsync,
  yieldToEventLoop,
} from './tokenizer';

export type CaseOption = 'upper' | 'lower' | 'preserve';
export type KeywordCaseOption = 'upper' | 'lower' | 'preserve';
export type CommaStyleOption = 'trailing' | 'leading';
export type CaseStyleOption = 'inline' | 'multiline';

export interface FormatterOptions {
  breakOnKeywords: boolean;
  caseStyle?: CaseStyleOption;
  commaStyle?: CommaStyleOption;
  identifierCase: CaseOption;
  indentSize?: number;
  keywordCase: KeywordCaseOption;
  linesBetweenQueries: number;
  linesBetweenVariables?: number;
  maxLineLength: number;
  useBrackets: boolean;
  useMaxLineLength: boolean;
  useTabs?: boolean;
}

// Re-exports for backwards compatibility
export { CancellationTokenLike };

// --- Casing helpers ---
function applyCase(value: string, option: string): string {
  if (option === 'upper') return value.toUpperCase();
  if (option === 'lower') return value.toLowerCase();
  return value;
}

function isKeywordLike(token: Token): boolean {
  const v = token.value;
  if (v.charCodeAt(0) === 91 || v.charCodeAt(0) === 34) return false; // [ or "
  return (
    KEYWORDS.has(token.upper) ||
    FUNCTIONS.has(token.upper) ||
    (v.charCodeAt(0) === 64 && v.charCodeAt(1) === 64) // @@
  );
}

const NON_WRAPPING_TYPES = new Set(['comma', 'cparen', 'semicolon', 'dot']);

const SPACES: string[] = [];
for (let i = 0; i <= 128; i++) {
  SPACES[i] = ' '.repeat(i);
}
function getIndentSpaces(count: number): string {
  if (count <= 128) return SPACES[count] ?? (SPACES[count] = ' '.repeat(count));
  return ' '.repeat(count);
}

class AsyncYieldController {
  private lastYieldTime: number = performance.now();
  private ops: number = 0;
  private readonly opsBetweenChecks: number = 64;
  private readonly budgetMs: number = 8;

  constructor(private readonly token?: CancellationTokenLike) {}

  get isCancellationRequested(): boolean {
    return Boolean(this.token?.isCancellationRequested);
  }

  async maybeYield(): Promise<boolean> {
    if (this.token?.isCancellationRequested) {
      return true;
    }
    if (++this.ops < this.opsBetweenChecks) {
      return false;
    }
    this.ops = 0;
    const now = performance.now();
    if (now - this.lastYieldTime >= this.budgetMs) {
      await yieldToEventLoop();
      this.lastYieldTime = performance.now();
      return Boolean(this.token?.isCancellationRequested);
    }
    return false;
  }
}

// --- Formatter class ---
class SqlFormatter {
  private tokens: Token[];
  private pos: number = 0;
  private lines: string[] = [];
  private currentLine: string = '';
  private currentLineTouched: boolean = false;
  private currentLineBaseIndent: number = 0;
  private indent: number = 0;
  private indentSize: number;
  private options: FormatterOptions;
  private cancellationToken?: CancellationTokenLike;
  private yieldController?: AsyncYieldController;

  constructor(
    tokens: Token[],
    options: FormatterOptions,
    cancellationToken?: CancellationTokenLike,
    isAsync: boolean = false,
  ) {
    this.tokens = tokens;
    this.options = options;
    this.indentSize = Math.max(1, Math.min(8, options.indentSize ?? 4));
    this.cancellationToken = cancellationToken;
    if (isAsync) {
      this.yieldController = new AsyncYieldController(cancellationToken);
    }
  }

  format(): string {
    this.formatStatementList(false);
    this.finishLine();
    return this.lines.join('\n').trim() + '\n';
  }

  async formatAsync(): Promise<string> {
    await this.formatStatementListAsync(false);
    if (this.cancellationToken?.isCancellationRequested) {
      return '';
    }
    this.finishLine();
    return this.lines.join('\n').trim() + '\n';
  }

  // --- Token navigation ---
  private peek(offset: number = 0): Token | null {
    while (this.pos < this.tokens.length && this.tokens[this.pos].isTombstone) {
      this.pos++;
    }
    if (offset === 0) {
      return this.tokens[this.pos] ?? null;
    }
    if (offset > 0) {
      let p = this.pos;
      let count = 0;
      while (p < this.tokens.length) {
        if (!this.tokens[p].isTombstone) {
          if (count === offset) return this.tokens[p];
          count++;
        }
        p++;
      }
      return null;
    }
    // offset < 0
    let p = this.pos - 1;
    let count = -1;
    while (p >= 0) {
      if (!this.tokens[p].isTombstone) {
        if (count === offset) return this.tokens[p];
        count--;
      }
      p--;
    }
    return null;
  }

  private advance(): Token {
    while (this.pos < this.tokens.length && this.tokens[this.pos].isTombstone) {
      this.pos++;
    }
    return this.tokens[this.pos++];
  }

  private atEnd(): boolean {
    while (this.pos < this.tokens.length && this.tokens[this.pos].isTombstone) {
      this.pos++;
    }
    return this.pos >= this.tokens.length;
  }

  private upper(offset: number = 0): string {
    const t = this.peek(offset);
    return t?.type === 'word' ? t.upper : '';
  }

  private isWordAt(offset: number, w1: string, w2?: string, w3?: string, w4?: string): boolean {
    const u = this.upper(offset);
    if (u === w1) return true;
    if (w2 !== undefined && u === w2) return true;
    if (w3 !== undefined && u === w3) return true;
    if (w4 !== undefined && u === w4) return true;
    return false;
  }

  private isType(offset: number, type: string): boolean {
    return this.peek(offset)?.type === type;
  }

  // --- Output helpers ---
  private emit(text: string): void {
    this.currentLine += text;
    this.currentLineTouched = true;
  }

  private finishLine(): void {
    if (!this.currentLineTouched) {
      this.currentLine = '';
      return;
    }
    const line = this.currentLine.trimEnd();
    const isBlank = line.length === 0;
    if (isBlank && this.lines.length > 0 && this.lines[this.lines.length - 1] === '') {
      this.currentLine = '';
      this.currentLineTouched = false;
      return;
    }
    this.lines.push(isBlank ? '' : line);
    this.currentLine = '';
    this.currentLineTouched = false;
  }

  private getIndentString(spaces: number): string {
    if (!this.options.useTabs) {
      return getIndentSpaces(spaces);
    }
    const tabs = Math.floor(spaces / this.indentSize);
    const rem = spaces % this.indentSize;
    return '\t'.repeat(tabs) + getIndentSpaces(rem);
  }

  private newLine(indentSpaces?: number): void {
    this.finishLine();
    const targetIndent = indentSpaces ?? this.indent;
    this.currentLineBaseIndent = targetIndent;
    this.currentLine = this.getIndentString(targetIndent);
    this.currentLineTouched = false;
  }

  private blankLines(count: number): void {
    this.finishLine();
    let existingBlanks = 0;
    while (
      existingBlanks < this.lines.length &&
      this.lines[this.lines.length - 1 - existingBlanks] === ''
    ) {
      existingBlanks++;
    }
    for (let i = existingBlanks; i < count; i++) this.lines.push('');
  }

  private pushBlankLineIfNeeded(): void {
    if (this.lines.length === 0) return;
    if (this.lines[this.lines.length - 1] === '') return;
    this.lines.push('');
  }

  private lineAt(col: number): void {
    this.finishLine();
    this.currentLineBaseIndent = col;
    this.currentLine = this.getIndentString(col);
    this.currentLineTouched = false;
  }

  private wrapBeforeTokenIfNeeded(token: Token, tokenText: string): void {
    if (!this.options.useMaxLineLength) return;
    if (this.options.maxLineLength <= 0) return;
    if (!this.currentLineTouched) return;
    if (NON_WRAPPING_TYPES.has(token.type)) return;
    if (this.currentLine.length + tokenText.length <= this.options.maxLineLength) return;

    if (this.currentLine.endsWith(' ')) {
      this.currentLine = this.currentLine.slice(0, -1);
    }
    const baseIndent = this.currentLineBaseIndent;
    this.newLine(baseIndent + this.indentSize);
    this.currentLineBaseIndent = baseIndent;
  }

  // --- Casing ---
  private caseWord(token: Token): string {
    if (token.type !== 'word') return token.value;
    if (token.value.charCodeAt(0) === 91 || token.value.charCodeAt(0) === 34) return token.value;
    const prev = this.peek(-2);
    const next = this.peek(0);
    if (prev?.value === '::') {
      return token.value;
    }
    if (prev?.type === 'dot' && next?.type === 'oparen') {
      if (XML_METHODS.has(token.upper)) {
        return token.value;
      }
      return this.applyIdentifierCasing(token);
    }
    if ((prev?.type === 'dot' && next?.type !== 'oparen') || next?.type === 'dot') {
      return this.applyIdentifierCasing(token);
    }
    if (!KEYWORDS.has(token.upper) && FUNCTIONS.has(token.upper) && next?.type !== 'oparen') {
      return this.applyIdentifierCasing(token);
    }
    if (isKeywordLike(token)) {
      return applyCase(token.value, this.options.keywordCase);
    }
    return this.applyIdentifierCasing(token);
  }

  private applyIdentifierCasing(token: Token): string {
    if (token.value.charCodeAt(0) === 91 || token.value.charCodeAt(0) === 34) return token.value;
    const opt = this.options.identifierCase;
    let value = token.value;
    if (opt === 'upper' || opt === 'lower') value = applyCase(value, opt);
    if (this.options.useBrackets && !token.value.startsWith('@') && !token.value.startsWith('#')) {
      value = `[${value}]`;
    }
    return value;
  }

  // --- Comment emission ---
  private emitCommentText(text: string): void {
    if (!text.includes('\n')) {
      this.emit(text);
      return;
    }
    const parts = text.split('\n');
    this.emit(parts[0].trimEnd());
    for (let i = 1; i < parts.length; i++) {
      this.finishLine();
      this.currentLine = parts[i].trimEnd();
      this.currentLineTouched = true;
    }
  }

  private emitCommentRun(indent: number): void {
    let prevWasSingleLine = false;
    while (!this.atEnd() && this.peek()?.type === 'comment') {
      const token = this.advance();
      const isBlockComment = token.value.startsWith('/*');

      if (!prevWasSingleLine || isBlockComment) {
        this.finishLine();
        this.pushBlankLineIfNeeded();
      }
      this.currentLineBaseIndent = indent;
      this.currentLine = this.getIndentString(indent);
      this.currentLineTouched = false;
      this.emitCommentText(token.value);

      this.finishLine();
      this.currentLineBaseIndent = indent;
      this.currentLine = this.getIndentString(indent);
      this.currentLineTouched = false;

      prevWasSingleLine = !isBlockComment;
    }
  }

  private emitToken(token: Token): void {
    if (token.type === 'comment') {
      this.emitCommentText(token.value);
      return;
    }
    const tokenText = this.caseWord(token);
    this.wrapBeforeTokenIfNeeded(token, tokenText);
    this.emit(tokenText);
  }

  // --- Spacing logic ---
  private needsSpaceBefore(
    token: Token,
    prev: Token | null,
    prevPrev: Token | null = null,
    spaceBeforeIdentifierParens: boolean = false,
  ): boolean {
    if (!prev) return false;
    if (prev.type === 'oparen') return false;
    if (token.type === 'cparen') return false;
    if (token.type === 'comma') return false;
    if (prev.type === 'dot' || token.type === 'dot') return false;
    if (token.type === 'semicolon') return false;

    // GOTO label colon (e.g., Done:)
    if (token.type === 'operator' && token.value === ':' && prev.type === 'word') return false;

    // Scope resolution operator :: (no space before or after)
    if (token.value === '::' || prev.value === '::') return false;

    // Bitwise NOT ~ (no space between ~ and operand)
    if (prev.value === '~') return false;

    // Unary + / - (no space between unary sign and operand)
    if (prev.type === 'operator' && (prev.value === '-' || prev.value === '+')) {
      const isUnary =
        !prevPrev ||
        prevPrev.type === 'oparen' ||
        prevPrev.type === 'comma' ||
        prevPrev.type === 'operator' ||
        prevPrev.type === 'star' ||
        (prevPrev.type === 'word' &&
          KEYWORDS.has(prevPrev.upper) &&
          !VALUE_KEYWORDS.has(prevPrev.upper));
      if (
        isUnary &&
        (token.type === 'number' ||
          token.type === 'word' ||
          token.type === 'oparen' ||
          (token.type === 'operator' && (token.value === '-' || token.value === '+')))
      ) {
        return false;
      }
    }

    // No space between function/type/method name and (
    if (token.type === 'oparen' && prev.type === 'word') {
      const upper = prev.upper;
      if (
        FUNCTIONS.has(upper) ||
        TYPES_WITH_PARAMS.has(upper) ||
        upper === 'OVER' ||
        upper.endsWith('PATH') ||
        upper.endsWith('ROOT')
      ) {
        return false;
      }
      if (prevPrev?.value === '::') {
        return false;
      }
      if (prevPrev?.type === 'dot' && XML_METHODS.has(upper)) {
        return false;
      }
      if (!spaceBeforeIdentifierParens && !KEYWORDS.has(upper)) {
        return false;
      }
    }

    return true;
  }

  // --- Statement boundary detection ---
  private isEndKeywordAt(offset: number = 0): boolean {
    const u = this.upper(offset);
    return u === 'END' || u === 'END TRY' || u === 'END CATCH';
  }

  private isEndKeyword(): boolean {
    return this.isEndKeywordAt(0);
  }

  private isStatementStartAt(offset: number = 0): boolean {
    const u = this.upper(offset);
    if (u === 'ELSE') return true;
    if (u === 'ALTER COLUMN') return false;
    if (u === 'ALTER' && this.upper(offset + 1) === 'COLUMN') return false;
    if (u === 'WITH') {
      if (this.isType(offset + 1, 'oparen')) return false; // WITH (...) table/index hint, not a CTE
      return !WITH_OPTION_KEYWORDS.has(this.upper(offset + 1));
    }
    if (STATEMENT_START_KEYWORDS.has(u)) return true;
    if (u === 'CREATE' && CREATE_DROP_OBJECT_KEYWORDS.has(this.upper(offset + 1))) return true;
    if (u === 'DROP' && CREATE_DROP_OBJECT_KEYWORDS.has(this.upper(offset + 1))) return true;
    if (u === 'BEGIN') return true;
    if (this.isEndKeywordAt(offset)) return true;
    return false;
  }

  private isStatementStart(): boolean {
    return this.isStatementStartAt(0);
  }

  private isVariableStatement(offset: number = 0): boolean {
    const u = this.upper(offset);
    if (u === 'DECLARE') return true;
    if (u === 'SET' && Boolean(this.peek(offset + 1)?.value.startsWith('@'))) return true;
    return false;
  }

  private consumeCommaIfPresent(): boolean {
    if (this.peek()?.type === 'comma') {
      this.advance();
      return true;
    }
    if (this.peek()?.type === 'comment') {
      let offset = 1;
      while (this.peek(offset)?.type === 'comment') offset++;
      const tok = this.peek(offset);
      if (tok?.type === 'comma') {
        tok.isTombstone = true;
        return true;
      }
    }
    return false;
  }

  private emitCommaIfPresent(): boolean {
    if (this.peek()?.type === 'comma') {
      this.emit(',');
      this.advance();
      return true;
    }
    if (this.peek()?.type === 'comment') {
      let offset = 1;
      while (this.peek(offset)?.type === 'comment') offset++;
      const tok = this.peek(offset);
      if (tok?.type === 'comma') {
        this.emit(',');
        tok.isTombstone = true;
        return true;
      }
    }
    return false;
  }

  private emitSemicolonIfPresent(): void {
    if (this.peek()?.type === 'semicolon') {
      this.emit(this.advance().value);
      return;
    }
    if (this.peek()?.type === 'comment') {
      let offset = 1;
      while (this.peek(offset)?.type === 'comment') offset++;
      const tok = this.peek(offset);
      if (tok?.type === 'semicolon') {
        this.emit(tok.value);
        tok.isTombstone = true;
      }
    }
  }

  private formatInlineStatementToTerminator(): void {
    if (this.atEnd()) return;
    this.emitToken(this.advance());
    const atTerminator = () =>
      this.peek()?.type === 'semicolon' || this.upper() === 'GO' || this.isStatementStart();
    if (!this.atEnd() && !atTerminator()) {
      this.emit(' ');
      this.writeInlineUntil(atTerminator, true);
    }
    this.emitSemicolonIfPresent();
  }

  private isClauseKeywordAt(offset: number = 0): boolean {
    const u = this.upper(offset);
    if (CLAUSE_KEYWORDS.has(u)) return true;
    if (this.isJoinStartAt(offset)) return true;
    if (u === 'ON') return true;
    return false;
  }

  private isClauseKeyword(): boolean {
    return this.isClauseKeywordAt(0);
  }

  private isJoinStartAt(offset: number = 0): boolean {
    return JOIN_START_KEYWORDS.has(this.upper(offset));
  }

  private isJoinStart(): boolean {
    return this.isJoinStartAt(0);
  }

  private isAndOr(): boolean {
    const u = this.upper();
    return u === 'AND' || u === 'OR';
  }

  private isSubqueryStart(): boolean {
    if (this.peek()?.type !== 'oparen') return false;
    let offset = 1;
    while (this.peek(offset)?.type === 'comment') offset++;
    const inner = this.peek(offset);
    if (!inner || inner.type !== 'word') return false;
    return inner.upper === 'SELECT' || inner.upper === 'VALUES';
  }

  private prepareStatementSpacing(
    first: boolean,
    prevWasVariable: boolean,
    hasLeadingComments: boolean,
  ): void {
    if (first) {
      this.finishLine();
    } else if (!hasLeadingComments) {
      const nextToken = this.peek();
      const nextWord = nextToken?.type === 'word' ? nextToken.upper : '';
      if (nextWord === 'GO') {
        this.finishLine();
      } else if (prevWasVariable && this.isVariableStatement(0)) {
        this.blankLines(Math.max(0, this.options.linesBetweenVariables ?? 0));
      } else {
        this.blankLines(this.options.linesBetweenQueries);
      }
    }
    this.finishLine();
    this.currentLineBaseIndent = this.indent;
    this.currentLine = this.getIndentString(this.indent);
    this.currentLineTouched = false;
  }

  private consumeSemicolonsBeforeStatement(): boolean {
    let sawSemicolon = false;
    while (this.peek()?.type === 'semicolon') {
      this.advance();
      sawSemicolon = true;
    }
    return sawSemicolon;
  }

  // --- Statement list formatter (synchronous) ---
  private formatStatementList(insideBlock: boolean): void {
    let first = true;
    let prevWasVariable = false;

    while (!this.atEnd()) {
      if (insideBlock) {
        const u = this.upper();
        if (this.isEndKeyword() || u === 'ELSE') break;
      }

      const sawSemiBeforeComments = this.consumeSemicolonsBeforeStatement();
      if (this.atEnd()) break;
      if (insideBlock && (this.isEndKeyword() || this.upper() === 'ELSE')) break;

      const hasLeadingComments = this.peek()?.type === 'comment';
      this.prepareStatementSpacing(first, prevWasVariable, hasLeadingComments);

      this.emitCommentRun(this.indent);
      const sawSemiAfterComments = this.consumeSemicolonsBeforeStatement();
      if (this.atEnd()) break;
      if (insideBlock && (this.isEndKeyword() || this.upper() === 'ELSE')) break;

      const isStmtVar = this.isVariableStatement(0);
      if (
        (sawSemiBeforeComments || sawSemiAfterComments) &&
        this.upper() === 'WITH' &&
        this.isStatementStart()
      ) {
        this.emit(';');
      }
      const posBefore = this.pos;
      this.formatStatement();
      if (this.pos === posBefore && !this.atEnd()) {
        this.emitToken(this.advance());
      }
      prevWasVariable = isStmtVar;
      first = false;
    }
  }

  // --- Statement list formatter (asynchronous, non-blocking) ---
  private async formatStatementListAsync(insideBlock: boolean): Promise<void> {
    let first = true;
    let prevWasVariable = false;

    while (!this.atEnd()) {
      if (this.yieldController) {
        await this.yieldController.maybeYield();
      }
      if (this.cancellationToken?.isCancellationRequested) {
        return;
      }

      if (insideBlock) {
        const u = this.upper();
        if (this.isEndKeyword() || u === 'ELSE') break;
      }

      const sawSemiBeforeComments = this.consumeSemicolonsBeforeStatement();
      if (this.atEnd()) break;
      if (insideBlock && (this.isEndKeyword() || this.upper() === 'ELSE')) break;

      const hasLeadingComments = this.peek()?.type === 'comment';
      this.prepareStatementSpacing(first, prevWasVariable, hasLeadingComments);

      this.emitCommentRun(this.indent);
      const sawSemiAfterComments = this.consumeSemicolonsBeforeStatement();
      if (this.atEnd()) break;
      if (insideBlock && (this.isEndKeyword() || this.upper() === 'ELSE')) break;

      const isStmtVar = this.isVariableStatement(0);
      if (
        (sawSemiBeforeComments || sawSemiAfterComments) &&
        this.upper() === 'WITH' &&
        this.isStatementStart()
      ) {
        this.emit(';');
      }
      const posBefore = this.pos;
      await this.formatStatementAsync();
      if (this.pos === posBefore && !this.atEnd()) {
        this.emitToken(this.advance());
      }
      prevWasVariable = isStmtVar;
      first = false;
    }
  }

  // --- Statement dispatcher (asynchronous) ---
  private async formatStatementAsync(): Promise<void> {
    const u = this.upper();
    switch (u) {
      case 'BEGIN':
        return this.formatBeginEndBlockAsync();
      case 'BEGIN TRY':
      case 'BEGIN CATCH':
        return this.formatBeginTryCatchAsync();
      case 'IF':
        return this.formatIfAsync();
      case 'WHILE':
        return this.formatWhileAsync();
      default:
        this.formatStatement();
        return;
    }
  }

  // --- Statement dispatcher ---
  private formatStatement(): void {
    const u = this.upper();
    switch (u) {
      case 'DECLARE':
        return this.formatDeclare();
      case 'CREATE':
      case 'CREATE OR ALTER':
        return this.formatCreate();
      case 'DROP':
      case 'DROP TABLE IF EXISTS':
      case 'DROP PROCEDURE IF EXISTS':
      case 'DROP PROC IF EXISTS':
      case 'DROP FUNCTION IF EXISTS':
      case 'DROP VIEW IF EXISTS':
      case 'DROP TRIGGER IF EXISTS':
      case 'DROP SCHEMA IF EXISTS':
      case 'DROP DATABASE IF EXISTS':
      case 'DROP TYPE IF EXISTS':
      case 'DROP SEQUENCE IF EXISTS':
      case 'DROP SYNONYM IF EXISTS':
      case 'DROP INDEX IF EXISTS':
      case 'DROP USER IF EXISTS':
      case 'DROP ROLE IF EXISTS':
      case 'DROP RULE IF EXISTS':
      case 'DROP DEFAULT IF EXISTS':
        return this.formatDrop();
      case 'INSERT':
      case 'INSERT INTO':
        return this.formatInsert();
      case 'UPDATE':
        return this.formatUpdate();
      case 'DELETE':
      case 'DELETE FROM':
        return this.formatDelete();
      case 'SELECT':
        return this.formatSelectStatement();
      case 'MERGE':
      case 'MERGE INTO':
        return this.formatMerge();
      case 'BULK':
      case 'BULK INSERT':
      case 'REVERT':
      case 'GRANT':
      case 'REVOKE':
      case 'DENY':
      case 'KILL':
      case 'RECONFIGURE':
      case 'SHUTDOWN':
      case 'SECURITYAUDIT':
      case 'ENABLE TRIGGER':
      case 'DISABLE TRIGGER':
        return this.formatInlineStatementToTerminator();
      case 'WITH':
        return this.formatWith();
      case 'IF':
        return this.formatIf();
      case 'WHILE':
        return this.formatWhile();
      case 'BEGIN':
        return this.formatBegin();
      case 'BEGIN TRY':
      case 'BEGIN CATCH':
        return this.formatBeginTryCatch();
      case 'BEGIN TRAN':
      case 'BEGIN TRANSACTION':
      case 'BEGIN DISTRIBUTED TRAN':
      case 'BEGIN DISTRIBUTED TRANSACTION':
        return this.formatBeginTran();
      case 'COMMIT':
      case 'ROLLBACK':
      case 'SAVE':
      case 'SAVE TRAN':
      case 'SAVE TRANSACTION':
      case 'COMMIT TRAN':
      case 'COMMIT TRANSACTION':
      case 'COMMIT WORK':
      case 'ROLLBACK TRAN':
      case 'ROLLBACK TRANSACTION':
      case 'ROLLBACK WORK':
        return this.formatTransactionCmd();
      case 'THROW':
      case 'RAISERROR':
      case 'RETURN':
        return this.formatSimpleCmd();
      case 'EXEC':
      case 'EXECUTE':
      case 'EXECUTE AS':
        return this.formatExec();
      case 'PRINT':
        return this.formatPrint();
      case 'SET':
      case 'SET NOCOUNT':
      case 'SET IDENTITY_INSERT':
        return this.formatSetStatement();
      case 'TRUNCATE':
      case 'TRUNCATE TABLE':
      case 'CHECKPOINT':
        return this.formatGenericLine();
      case 'USE':
        return this.formatUse();
      case 'GO':
        return this.formatGo();
      case 'ALTER':
      case 'ALTER TABLE':
        return this.formatAlter();
      case 'OPEN':
      case 'CLOSE':
      case 'FETCH':
      case 'DEALLOCATE':
      case 'WAITFOR':
      case 'WAITFOR DELAY':
      case 'WAITFOR TIME':
      case 'BACKUP':
      case 'RESTORE':
      case 'DBCC':
        return this.formatGenericLine();
      case 'END':
      case 'END TRY':
      case 'END CATCH':
        this.emitToken(this.advance());
        return;
      default:
        return this.formatGenericLine();
    }
  }

  // --- Table column definitions helper (for CREATE TABLE and DECLARE @tbl TABLE) ---
  private formatTableColumns(stmtIndent: number): void {
    if (this.peek()?.type !== 'oparen') return;

    this.emit(' ');
    this.emit(this.advance().value); // (

    const colIndent = stmtIndent + this.indentSize;
    const isLeading = this.options.commaStyle === 'leading';
    let pendingLeadingComma = false;

    while (!this.atEnd() && this.peek()?.type !== 'cparen') {
      if (this.peek()?.type === 'comment') {
        this.emitCommentRun(colIndent);
        if (this.peek()?.type === 'comma') {
          this.advance();
          if (isLeading) pendingLeadingComma = true;
        }
        continue;
      }
      if (isLeading && !pendingLeadingComma && this.peek()?.type === 'comma') {
        this.advance();
        pendingLeadingComma = true;
      }
      this.newLine(colIndent);
      if (pendingLeadingComma) {
        this.emit(', ');
        pendingLeadingComma = false;
      }
      this.writeInlineUntil(
        () => this.peek()?.type === 'comma' || this.peek()?.type === 'cparen',
        true,
      );
      if (isLeading) {
        if (this.consumeCommaIfPresent()) pendingLeadingComma = true;
      } else {
        this.emitCommaIfPresent();
      }
    }

    this.newLine(stmtIndent);
    if (this.peek()?.type === 'cparen') {
      this.emit(this.advance().value); // )
    }
    this.emitSemicolonIfPresent();
  }

  // --- DECLARE ---
  private formatDeclare(): void {
    const stmtIndent = this.indent;

    // Check table variable: DECLARE @tbl TABLE (...) or DECLARE [@tbl] TABLE (...)
    const nameVal = this.peek(1)?.value ?? '';
    const isVarName =
      nameVal.startsWith('@') || (nameVal.startsWith('[@') && nameVal.endsWith(']'));
    if (isVarName && this.upper(2) === 'TABLE') {
      this.emitToken(this.advance()); // DECLARE
      this.emit(' ');
      this.emitToken(this.advance()); // @tbl or [@tbl]
      this.emit(' ');
      this.emitToken(this.advance()); // TABLE
      this.formatTableColumns(stmtIndent);
      return;
    }

    // Check cursor: DECLARE <name> CURSOR ... FOR <SELECT>
    let isCursor = false;
    let offset = 1;
    while (
      this.peek(offset) &&
      this.peek(offset)?.type !== 'semicolon' &&
      !this.isStatementStartAt(offset)
    ) {
      if (this.upper(offset) === 'CURSOR') {
        isCursor = true;
        break;
      }
      offset++;
    }

    if (isCursor) {
      this.emitToken(this.advance()); // DECLARE
      this.emit(' ');
      this.writeInlineUntil(
        () =>
          this.upper() === 'FOR' || this.peek()?.type === 'semicolon' || this.isStatementStart(),
      );
      if (this.upper() === 'FOR') {
        this.emit(' ');
        this.emitToken(this.advance()); // FOR
      }
      if (this.upper() === 'SELECT') {
        this.newLine(stmtIndent);
        this.formatSelectQuery(stmtIndent);
      }
      this.emitSemicolonIfPresent();
      return;
    }

    this.emitToken(this.advance()); // DECLARE
    if (!this.atEnd() && !this.isStatementStart() && this.peek()?.type !== 'semicolon') {
      this.emit(' ');
      this.writeInlineUntil(() => this.isStatementStart() || this.peek()?.type === 'semicolon');
    }
    this.emitSemicolonIfPresent();
  }

  // --- CREATE TABLE ---
  private formatCreate(): void {
    if (this.upper() === 'CREATE OR ALTER') {
      this.emitToken(this.advance());
      this.emit(' ');
      if (this.upper() === 'TABLE') {
        this.formatCreateTableBody();
      } else {
        this.writeInlineUntil(
          () => this.isStatementStart() || this.peek()?.type === 'semicolon',
          true,
        );
        this.emitSemicolonIfPresent();
      }
      return;
    }
    const u1 = this.upper(1);
    if (u1 === 'TABLE') {
      this.formatCreateTable();
    } else {
      this.formatGenericLine();
    }
  }

  private formatCreateTableBody(): void {
    this.emitToken(this.advance()); // TABLE
    this.emit(' ');
    this.writeTableRef();
    this.formatTableColumns(this.indent);
  }

  private formatCreateTable(): void {
    const stmtIndent = this.indent;
    this.emitToken(this.advance()); // CREATE
    this.emit(' ');
    this.emitToken(this.advance()); // TABLE
    this.emit(' ');

    this.writeTableRef();
    this.formatTableColumns(stmtIndent);
  }

  // --- DROP ---
  private formatDrop(): void {
    this.emitToken(this.advance()); // DROP or DROP TABLE IF EXISTS (merged)
    if (!this.atEnd() && !this.isStatementStart() && this.peek()?.type !== 'semicolon') {
      this.emit(' ');
      this.writeInlineUntil(
        () => this.isStatementStart() || this.peek()?.type === 'semicolon',
        true,
      );
    }
    this.emitSemicolonIfPresent();
  }

  // --- TOP clause helper ---
  private formatTopClause(): void {
    this.emit(' ');
    this.emitToken(this.advance()); // TOP
    this.emit(' ');
    if (this.peek()?.type === 'oparen') {
      this.writeInlineParens();
    } else if (this.peek()?.type === 'number' || this.peek()?.type === 'word') {
      this.emitToken(this.advance());
    }
    if (this.upper() === 'PERCENT') {
      this.emit(' ');
      this.emitToken(this.advance());
    }
    if (this.upper() === 'WITH TIES') {
      this.emit(' ');
      this.emitToken(this.advance());
    } else if (this.upper() === 'WITH' && this.upper(1) === 'TIES') {
      this.emit(' ');
      this.emitToken(this.advance()); // WITH
      this.emit(' ');
      this.emitToken(this.advance()); // TIES
    }
  }

  // --- OUTPUT clause helper ---
  private formatOutputClause(stmtIndent: number): void {
    this.newLine(stmtIndent);
    this.emitToken(this.advance()); // OUTPUT
    this.emit(' ');
    const stopCondition = () => {
      const u = this.upper();
      if (u === 'INTO') return false;
      return (
        this.isClauseKeyword() ||
        this.isStatementStart() ||
        this.peek()?.type === 'cparen' ||
        this.peek()?.type === 'semicolon'
      );
    };
    this.writeInlineUntil(stopCondition);
  }

  // --- INSERT ---
  private formatInsert(): void {
    const stmtIndent = this.indent;
    this.emitToken(this.advance()); // INSERT or INSERT INTO (merged)

    if (this.upper() === 'TOP') {
      this.formatTopClause();
    }

    if (this.upper() === 'INTO') {
      this.emit(' ');
      this.emitToken(this.advance());
    }

    this.emit(' ');
    this.writeInlineUntil(
      () =>
        this.upper() === 'OUTPUT' ||
        (this.upper() === 'VALUES' && this.peek(-1)?.upper !== 'DEFAULT') ||
        this.isWordAt(0, 'SELECT', 'EXEC', 'EXECUTE') ||
        this.isStatementStart() ||
        this.peek()?.type === 'semicolon',
      true,
    );

    if (this.peek()?.type === 'comment') {
      let offset = 1;
      while (this.peek(offset)?.type === 'comment') offset++;
      if (this.upper(offset) === 'OUTPUT') {
        this.emitCommentRun(stmtIndent);
      }
    }

    if (this.upper() === 'OUTPUT') {
      this.formatOutputClause(stmtIndent);
    }

    if (this.peek()?.type === 'comment') {
      this.emitCommentRun(stmtIndent);
    }

    if (this.upper() === 'VALUES') {
      this.newLine(stmtIndent);
      this.emitToken(this.advance()); // VALUES
      this.formatValuesRows(stmtIndent);
    } else if (this.upper() === 'SELECT') {
      this.newLine(stmtIndent);
      this.formatSelectQuery(stmtIndent);
    } else if (this.isWordAt(0, 'EXEC', 'EXECUTE')) {
      this.newLine(stmtIndent);
      this.formatExec();
    } else {
      this.formatOptionalClauses(stmtIndent);
    }
  }

  private formatValuesRows(stmtIndent: number): void {
    const rowIndent = stmtIndent + this.indentSize;
    const isLeading = this.options.commaStyle === 'leading';
    let pendingLeadingComma = false;

    while (!this.atEnd()) {
      if (this.isStatementStart() || this.isEndKeyword() || this.isClauseKeyword()) break;
      if (this.peek()?.type === 'semicolon' || this.peek()?.type === 'cparen') break;

      if (this.peek()?.type === 'comment') {
        let offset = 1;
        while (this.peek(offset)?.type === 'comment') offset++;
        const tok = this.peek(offset);
        const endsList =
          !tok ||
          tok.type === 'semicolon' ||
          tok.type === 'cparen' ||
          this.isClauseKeywordAt(offset) ||
          this.isStatementStartAt(offset) ||
          this.isEndKeywordAt(offset);
        if (endsList) {
          break;
        }
        this.emitCommentRun(rowIndent);
        if (this.peek()?.type === 'comma') {
          this.advance();
          if (isLeading) pendingLeadingComma = true;
        }
        continue;
      }

      if (isLeading && !pendingLeadingComma && this.peek()?.type === 'comma') {
        this.advance();
        pendingLeadingComma = true;
      }

      if (this.isStatementStart() || this.isEndKeyword() || this.isClauseKeyword()) break;
      if (this.peek()?.type === 'semicolon' || this.peek()?.type === 'cparen') break;

      this.newLine(rowIndent);
      if (pendingLeadingComma) {
        this.emit(', ');
        pendingLeadingComma = false;
      }
      this.writeInlineUntil(() => {
        if (this.peek()?.type === 'comma') return true;
        if (this.peek()?.type === 'semicolon') return true;
        if (this.peek()?.type === 'cparen') return true;
        if (this.isClauseKeyword()) return true;
        if (this.isStatementStart()) return true;
        if (this.isEndKeyword()) return true;
        return false;
      });

      if (isLeading) {
        if (this.consumeCommaIfPresent()) {
          pendingLeadingComma = true;
          continue;
        }
      } else if (this.emitCommaIfPresent()) {
        continue;
      }

      if (this.peek()?.type === 'semicolon') {
        this.emit(';');
        this.advance();
        break;
      }
      if (this.peek()?.type === 'comment') {
        let offset = 1;
        while (this.peek(offset)?.type === 'comment') offset++;
        const tok = this.peek(offset);
        if (tok?.type === 'semicolon') {
          this.emit(';');
          tok.isTombstone = true;
          break;
        }
      }
    }

    this.formatOptionalClauses(stmtIndent);
  }

  // --- UPDATE ---
  private hasTopLevelCommaInSet(): boolean {
    let offset = 0;
    let parenDepth = 0;
    let caseDepth = 0;
    while (true) {
      const tok = this.peek(offset);
      if (!tok) break;
      if (tok.type === 'comment') {
        offset++;
        continue;
      }
      if (parenDepth === 0 && caseDepth === 0) {
        if (
          tok.type === 'semicolon' ||
          this.isClauseKeywordAt(offset) ||
          this.isStatementStartAt(offset) ||
          this.isEndKeywordAt(offset)
        ) {
          break;
        }
        if (tok.type === 'comma') {
          return true;
        }
      }
      if (tok.type === 'oparen') {
        parenDepth++;
      } else if (tok.type === 'cparen') {
        if (parenDepth > 0) parenDepth--;
        else break;
      } else if (tok.type === 'word') {
        if (tok.upper === 'CASE') caseDepth++;
        else if (tok.upper === 'END' && caseDepth > 0) caseDepth--;
      }
      offset++;
    }
    return false;
  }

  private formatUpdate(): void {
    const stmtIndent = this.indent;
    this.emitToken(this.advance()); // UPDATE

    if (this.upper() === 'TOP') {
      this.formatTopClause();
    }

    this.emit(' ');
    this.writeTableRef();

    if (this.peek()?.type === 'comment') {
      let offset = 1;
      while (this.peek(offset)?.type === 'comment') offset++;
      if (this.upper(offset) === 'SET') {
        this.emitCommentRun(stmtIndent);
      }
    }

    if (this.upper() === 'SET') {
      this.newLine(stmtIndent);
      this.emitToken(this.advance()); // SET
      if (this.hasTopLevelCommaInSet()) {
        this.writeMultiSetClause(stmtIndent);
      } else {
        this.emit(' ');
        this.writeSetClause(stmtIndent);
      }
    }

    this.formatOptionalClauses(stmtIndent);
  }

  private writeMultiSetClause(stmtIndent: number): void {
    const assignIndent = stmtIndent + this.indentSize;
    const isLeading = this.options.commaStyle === 'leading';
    let pendingLeadingComma = false;

    while (!this.atEnd()) {
      if (this.isClauseKeyword() || this.isStatementStart() || this.isEndKeyword()) break;
      if (this.peek()?.type === 'semicolon' || this.peek()?.type === 'cparen') break;

      if (this.peek()?.type === 'comment') {
        let offset = 1;
        while (this.peek(offset)?.type === 'comment') offset++;
        const tok = this.peek(offset);
        const endsSet =
          !tok ||
          tok.type === 'semicolon' ||
          tok.type === 'cparen' ||
          this.isClauseKeywordAt(offset) ||
          this.isStatementStartAt(offset) ||
          this.isEndKeywordAt(offset);
        if (endsSet) break;
        this.emitCommentRun(assignIndent);
        if (this.peek()?.type === 'comma') {
          this.advance();
          if (isLeading) pendingLeadingComma = true;
        }
        continue;
      }

      if (isLeading && !pendingLeadingComma && this.peek()?.type === 'comma') {
        this.advance();
        pendingLeadingComma = true;
      }

      this.newLine(assignIndent);
      if (pendingLeadingComma) {
        this.emit(', ');
        pendingLeadingComma = false;
      }

      this.writeInlineUntil(
        () =>
          this.peek()?.type === 'comma' ||
          this.isClauseKeyword() ||
          this.isStatementStart() ||
          this.isEndKeyword() ||
          this.peek()?.type === 'cparen' ||
          this.peek()?.type === 'semicolon',
      );

      if (isLeading) {
        if (this.consumeCommaIfPresent()) {
          pendingLeadingComma = true;
          continue;
        }
      } else if (this.emitCommaIfPresent()) {
        continue;
      }
      break;
    }
  }

  private writeSetClause(stmtIndent: number): void {
    let prevToken: Token | null = null;
    let prevPrevToken: Token | null = null;
    while (!this.atEnd()) {
      if (this.isClauseKeyword() || this.isStatementStart() || this.peek()?.type === 'semicolon') {
        break;
      }

      const token = this.peek()!;

      if (token.type === 'comment') {
        let offset = 1;
        while (this.peek(offset)?.type === 'comment') offset++;
        const tok = this.peek(offset);
        const atStop =
          !tok ||
          tok.type === 'semicolon' ||
          this.isClauseKeywordAt(offset) ||
          this.isStatementStartAt(offset);
        if (atStop) {
          break;
        }
        this.emitCommentRun(stmtIndent);
        prevPrevToken = null;
        prevToken = null;
        continue;
      }

      if (token.type === 'word' && token.upper === 'CASE') {
        if (this.needsSpaceBefore(token, prevToken, prevPrevToken)) this.emit(' ');
        if (this.options.caseStyle === 'multiline') {
          this.formatMultilineCase();
        } else {
          this.writeInlineCase();
        }
        prevPrevToken = null;
        prevToken = makeToken('word', 'END');
        continue;
      }

      if (token.type === 'oparen') {
        if (this.needsSpaceBefore(token, prevToken, prevPrevToken)) this.emit(' ');
        if (this.isSubqueryStart()) {
          this.writeSubquery();
        } else {
          this.writeInlineParens();
        }
        prevPrevToken = prevToken;
        prevToken = makeToken('cparen', ')');
        continue;
      }

      this.advance();
      if (this.needsSpaceBefore(token, prevToken, prevPrevToken)) this.emit(' ');
      this.emitToken(token);
      prevPrevToken = prevToken;
      prevToken = token;
    }
  }

  // --- DELETE ---
  private formatDelete(): void {
    const stmtIndent = this.indent;
    this.emitToken(this.advance()); // DELETE or DELETE FROM (merged)

    if (this.upper() === 'TOP') {
      this.formatTopClause();
    }

    if (this.upper() === 'FROM') {
      this.emit(' ');
      this.emitToken(this.advance()); // FROM
    }

    this.emit(' ');
    this.writeTableRef();

    this.formatOptionalClauses(stmtIndent);
  }

  // --- MERGE ---
  private formatMerge(): void {
    const stmtIndent = this.indent;
    this.emitToken(this.advance()); // MERGE or MERGE INTO (merged)
    this.emit(' ');

    if (this.upper() === 'INTO') {
      this.emitToken(this.advance());
      this.emit(' ');
    }

    this.writeTableRef();

    if (this.peek()?.type === 'comment') {
      let offset = 1;
      while (this.peek(offset)?.type === 'comment') offset++;
      if (this.upper(offset) === 'USING') {
        this.emitCommentRun(stmtIndent);
      }
    }

    // USING <source>
    if (this.upper() === 'USING') {
      this.newLine(stmtIndent);
      this.emitToken(this.advance()); // USING
      this.emit(' ');
      this.writeTableRef();
    }

    if (this.peek()?.type === 'comment') {
      let offset = 1;
      while (this.peek(offset)?.type === 'comment') offset++;
      if (this.upper(offset) === 'ON') {
        this.emitCommentRun(stmtIndent + this.indentSize);
      }
    }

    // ON <condition>
    if (this.upper() === 'ON') {
      const onIndent = stmtIndent + this.indentSize;
      this.newLine(onIndent);
      this.emitToken(this.advance()); // ON
      this.emit(' ');
      const stopCondition = (inBetween: boolean = false) =>
        (this.options.breakOnKeywords && !inBetween && this.isAndOr()) ||
        this.upper().startsWith('WHEN') ||
        this.isStatementStart() ||
        this.peek()?.type === 'semicolon';

      this.writeInlineUntil(stopCondition);

      if (this.options.breakOnKeywords) {
        while (!this.atEnd()) {
          if (this.peek()?.type === 'comment') {
            let offset = 1;
            while (this.peek(offset)?.type === 'comment') offset++;
            const nextUpper = this.upper(offset);
            if (nextUpper === 'AND' || nextUpper === 'OR') {
              this.emitCommentRun(onIndent);
            } else {
              break;
            }
          }
          if (!this.isAndOr()) break;
          this.newLine(onIndent);
          this.emitToken(this.advance()); // AND or OR
          this.emit(' ');
          this.writeInlineUntil(stopCondition);
        }
      }
    }

    // WHEN clauses
    while (!this.atEnd()) {
      if (this.peek()?.type === 'semicolon' || this.isStatementStart()) break;

      if (this.peek()?.type === 'comment') {
        let offset = 1;
        while (this.peek(offset)?.type === 'comment') offset++;
        const nextUpper = this.upper(offset);
        if (nextUpper.startsWith('WHEN') || nextUpper === 'OUTPUT' || nextUpper === 'OPTION') {
          this.emitCommentRun(stmtIndent);
          continue;
        }
        break;
      }

      const u = this.upper();
      if (u.startsWith('WHEN')) {
        this.newLine(stmtIndent);
        this.emitToken(this.advance()); // WHEN MATCHED THEN, etc.

        if (!u.endsWith('THEN')) {
          this.emit(' ');
          this.writeInlineUntil(
            () =>
              this.upper() === 'THEN' ||
              this.isStatementStart() ||
              this.peek()?.type === 'semicolon',
          );
          if (this.upper() === 'THEN') {
            this.emit(' ');
            this.emitToken(this.advance());
          }
        }

        const actionIndent = stmtIndent + this.indentSize;
        this.newLine(actionIndent);
        const actionUpper = this.upper();

        if (actionUpper === 'UPDATE') {
          this.emitToken(this.advance()); // UPDATE
          if (this.upper() === 'SET') {
            this.emit(' ');
            this.emitToken(this.advance()); // SET
            this.emit(' ');
            this.writeInlineUntil(
              () =>
                this.upper().startsWith('WHEN') ||
                this.upper() === 'OUTPUT' ||
                this.upper() === 'OPTION' ||
                this.peek()?.type === 'semicolon' ||
                this.isStatementStart(),
            );
          }
        } else if (actionUpper === 'DELETE') {
          this.emitToken(this.advance()); // DELETE
        } else if (actionUpper === 'INSERT') {
          this.emitToken(this.advance()); // INSERT
          this.emit(' ');
          this.writeInlineUntil(
            () =>
              this.upper() === 'VALUES' ||
              this.upper().startsWith('WHEN') ||
              this.upper() === 'OUTPUT' ||
              this.peek()?.type === 'semicolon' ||
              this.isStatementStart(),
            true,
          );
          if (this.upper() === 'VALUES') {
            this.newLine(actionIndent);
            this.emitToken(this.advance()); // VALUES
            this.emit(' ');
            this.writeInlineUntil(
              () =>
                this.upper().startsWith('WHEN') ||
                this.upper() === 'OUTPUT' ||
                this.upper() === 'OPTION' ||
                this.peek()?.type === 'semicolon' ||
                this.isStatementStart(),
            );
          }
        } else {
          this.writeInlineUntil(
            () =>
              this.upper().startsWith('WHEN') ||
              this.upper() === 'OUTPUT' ||
              this.upper() === 'OPTION' ||
              this.peek()?.type === 'semicolon' ||
              this.isStatementStart(),
          );
        }
        continue;
      }

      if (u === 'OUTPUT') {
        this.formatOutputClause(stmtIndent);
        continue;
      }

      if (u === 'OPTION') {
        this.newLine(stmtIndent);
        this.emitToken(this.advance()); // OPTION
        this.emit(' ');
        if (this.peek()?.type === 'oparen') {
          this.writeInlineParens();
        } else {
          this.writeInlineUntil(() => this.peek()?.type === 'semicolon' || this.isStatementStart());
        }
        continue;
      }

      break;
    }

    this.emitSemicolonIfPresent();
  }

  // --- SELECT (standalone) ---
  private formatSelectStatement(): void {
    this.formatSelectQuery(this.indent);
  }

  private formatSelectQuery(stmtIndent: number): void {
    if (this.peek()?.type === 'comment') {
      this.emitCommentRun(stmtIndent);
    }
    this.emitToken(this.advance()); // SELECT

    if (this.upper() === 'DISTINCT') {
      this.emit(' ');
      this.emitToken(this.advance());
    }
    if (this.upper() === 'TOP') {
      this.formatTopClause();
    }
    if (this.upper() === 'DISTINCT') {
      this.emit(' ');
      this.emitToken(this.advance());
    }

    this.formatSelectColumns(stmtIndent);

    if (this.peek()?.type === 'comment') {
      let offset = 1;
      while (this.peek(offset)?.type === 'comment') offset++;
      if (this.upper(offset) === 'INTO') {
        this.emitCommentRun(stmtIndent);
      }
    }

    if (this.upper() === 'INTO') {
      this.newLine(stmtIndent);
      this.emitToken(this.advance()); // INTO
      this.emit(' ');
      this.writeTableRef();
    }

    this.formatOptionalClauses(stmtIndent);
  }

  private formatSelectColumns(stmtIndent: number): void {
    const colIndent = stmtIndent + this.indentSize;
    const isLeading = this.options.commaStyle === 'leading';
    let firstCol = true;
    let pendingLeadingComma = false;

    while (!this.atEnd()) {
      if (this.isClauseKeyword() || this.isStatementStart()) break;
      if (this.isEndKeyword()) break;
      if (this.upper() === 'INTO') break;
      if (this.peek()?.type === 'cparen' || this.peek()?.type === 'semicolon') break;

      if (!firstCol && this.peek()?.type === 'comma') {
        this.advance();
        if (isLeading) pendingLeadingComma = true;
      }

      if (this.peek()?.type === 'comment') {
        let offset = 1;
        while (this.peek(offset)?.type === 'comment') offset++;
        const tok = this.peek(offset);
        const endsList =
          !tok ||
          tok.type === 'semicolon' ||
          tok.type === 'cparen' ||
          this.isClauseKeywordAt(offset) ||
          this.isStatementStartAt(offset) ||
          this.isEndKeywordAt(offset) ||
          this.upper(offset) === 'INTO';
        if (endsList) {
          break;
        }
        this.emitCommentRun(colIndent);
        if (this.peek()?.type === 'comma') {
          this.advance();
          if (isLeading) pendingLeadingComma = true;
        }
        firstCol = false;
        continue;
      }

      this.newLine(colIndent);
      if (pendingLeadingComma) {
        this.emit(', ');
        pendingLeadingComma = false;
      }
      this.writeInlineUntil(() => {
        if (this.peek()?.type === 'comma') return true;
        if (this.peek()?.type === 'cparen') return true;
        if (this.peek()?.type === 'semicolon') return true;
        if (this.upper() === 'INTO') return true;
        if (this.isClauseKeyword()) return true;
        if (this.isStatementStart()) return true;
        if (this.isEndKeyword()) return true;
        return false;
      });

      if (isLeading) {
        if (this.consumeCommaIfPresent()) {
          pendingLeadingComma = true;
          firstCol = false;
          continue;
        }
      } else if (this.emitCommaIfPresent()) {
        firstCol = false;
        continue;
      }
      if (this.peek()?.type === 'semicolon') {
        this.emit(';');
        this.advance();
        break;
      }
      if (this.peek()?.type === 'comment') {
        let offset = 1;
        while (this.peek(offset)?.type === 'comment') offset++;
        const tok = this.peek(offset);
        if (tok?.type === 'semicolon') {
          this.emit(';');
          tok.isTombstone = true;
          break;
        }
      }

      firstCol = false;
    }
  }

  // --- WITH (CTE) ---
  private formatWith(): void {
    const stmtIndent = this.indent;
    this.emitToken(this.advance()); // WITH
    this.emit(' ');

    let firstCte = true;
    while (!this.atEnd()) {
      if (this.peek()?.type === 'comment') {
        this.emitCommentRun(stmtIndent);
      }
      if (!firstCte) {
        this.emit(',');
        this.newLine(stmtIndent);
      }

      this.emitToken(this.advance()); // CTE name

      // Optional explicit column projections: cte (col1, col2)
      if (this.peek()?.type === 'oparen') {
        this.emit(' ');
        this.writeInlineParens();
      }

      this.emit(' ');

      if (this.upper() === 'AS') {
        this.emitToken(this.advance());
        this.emit(' ');
      }

      if (this.peek()?.type === 'comment') {
        this.emitCommentRun(stmtIndent);
      }

      if (this.peek()?.type === 'oparen') {
        this.emit(this.advance().value); // (

        const bodyIndent = stmtIndent + this.indentSize;
        this.newLine(bodyIndent);
        this.indent = bodyIndent;
        if (this.peek()?.type === 'comment') {
          this.emitCommentRun(bodyIndent);
        }
        if (this.upper() === 'SELECT') {
          this.formatSelectQuery(bodyIndent);
        }
        if (this.peek()?.type === 'comment') {
          this.emitCommentRun(bodyIndent);
        }
        this.indent = stmtIndent;

        this.newLine(stmtIndent);
        if (this.peek()?.type === 'cparen') {
          this.emit(this.advance().value); // )
        }
      }

      firstCte = false;

      if (this.peek()?.type === 'comment') {
        this.emitCommentRun(stmtIndent);
      }

      if (this.peek()?.type !== 'comma') break;
      this.advance(); // consume comma
    }

    if (this.peek()?.type === 'comment') {
      this.emitCommentRun(stmtIndent);
    }

    this.newLine(stmtIndent);
    this.formatDmlAfterCte();
  }

  private formatDmlAfterCte(): void {
    if (this.peek()?.type === 'comment') {
      this.emitCommentRun(this.indent);
    }
    switch (this.upper()) {
      case 'UPDATE':
        return this.formatUpdate();
      case 'INSERT':
      case 'INSERT INTO':
        return this.formatInsert();
      case 'DELETE':
      case 'DELETE FROM':
        return this.formatDelete();
      case 'SELECT':
        return this.formatSelectStatement();
      case 'MERGE':
      case 'MERGE INTO':
        return this.formatMerge();
      default:
        return this.formatGenericLine();
    }
  }

  // --- Optional clauses (FROM, WHERE, JOIN, GROUP BY, ORDER BY, WINDOW, OPTION, etc.) ---
  private formatOptionalClauses(stmtIndent: number): void {
    const clauseStop = () =>
      this.isClauseKeyword() ||
      this.isStatementStart() ||
      this.peek()?.type === 'cparen' ||
      this.peek()?.type === 'semicolon';

    while (!this.atEnd()) {
      const u = this.upper();

      if (this.isStatementStart()) break;
      if (this.peek()?.type === 'cparen') break;

      if (this.peek()?.type === 'semicolon') {
        this.emit(this.advance().value);
        break;
      }

      if (this.peek()?.type === 'comment') {
        let offset = 1;
        while (this.peek(offset)?.type === 'comment') offset++;
        const nextTok = this.peek(offset);
        if (nextTok?.type === 'semicolon') {
          this.emit(nextTok.value);
          nextTok.isTombstone = true;
          break;
        }
        const nextUpper = nextTok?.type === 'word' ? nextTok.upper : '';
        const isClauseNext =
          CLAUSE_KEYWORDS.has(nextUpper) ||
          JOIN_START_KEYWORDS.has(nextUpper) ||
          nextUpper === 'ON';

        if (isClauseNext) {
          this.emitCommentRun(nextUpper === 'ON' ? stmtIndent + this.indentSize : stmtIndent);
          continue;
        } else {
          break;
        }
      }

      if (u === 'INTO') {
        this.newLine(stmtIndent);
        this.emitToken(this.advance()); // INTO
        this.emit(' ');
        this.writeTableRef();
        continue;
      }

      if (u === 'FROM') {
        const isLeading = this.options.commaStyle === 'leading';
        this.newLine(stmtIndent);
        this.emitToken(this.advance()); // FROM
        this.emit(' ');
        this.writeTableRef(true);
        while (isLeading ? this.consumeCommaIfPresent() : this.emitCommaIfPresent()) {
          if (this.peek()?.type === 'comment') {
            this.emitCommentRun(stmtIndent + this.indentSize);
          }
          this.newLine(stmtIndent + this.indentSize);
          if (isLeading) {
            this.emit(', ');
          }
          this.writeTableRef(true);
        }
        continue;
      }

      if (this.isJoinStart()) {
        this.formatJoinClause(stmtIndent);
        continue;
      }

      if (u === 'ON') {
        const onIndent = stmtIndent + this.indentSize;
        this.newLine(onIndent);
        this.emitToken(this.advance()); // ON
        this.emit(' ');
        const stopCondition = (inBetween: boolean = false) =>
          (this.options.breakOnKeywords && !inBetween && this.isAndOr()) || clauseStop();

        this.writeInlineUntil(stopCondition);

        if (this.options.breakOnKeywords) {
          while (!this.atEnd()) {
            if (this.peek()?.type === 'comment') {
              let offset = 1;
              while (this.peek(offset)?.type === 'comment') offset++;
              const nextUpper = this.upper(offset);
              if (nextUpper === 'AND' || nextUpper === 'OR') {
                this.emitCommentRun(onIndent);
              } else {
                break;
              }
            }
            if (!this.isAndOr()) break;
            this.newLine(onIndent);
            this.emitToken(this.advance()); // AND or OR
            this.emit(' ');
            this.writeInlineUntil(stopCondition);
          }
        }
        continue;
      }

      if (u === 'WHERE') {
        this.formatWhereClause(stmtIndent);
        continue;
      }

      if (u === 'GROUP BY') {
        this.newLine(stmtIndent);
        this.emitToken(this.advance()); // GROUP BY
        this.emit(' ');
        this.writeInlineUntil(clauseStop);
        continue;
      }

      if (u === 'ORDER BY') {
        this.newLine(stmtIndent);
        this.emitToken(this.advance()); // ORDER BY
        this.emit(' ');
        this.writeInlineUntil(clauseStop);
        continue;
      }

      if (u === 'HAVING') {
        this.formatHavingClause(stmtIndent);
        continue;
      }

      if (u === 'OUTPUT') {
        this.formatOutputClause(stmtIndent);
        continue;
      }

      if (u === 'WINDOW') {
        this.newLine(stmtIndent);
        this.emitToken(this.advance()); // WINDOW
        this.emit(' ');
        this.writeInlineUntil(clauseStop);
        continue;
      }

      if (u === 'PIVOT' || u === 'UNPIVOT') {
        this.newLine(stmtIndent);
        this.emitToken(this.advance()); // PIVOT or UNPIVOT
        this.emit(' ');
        if (this.peek()?.type === 'oparen') {
          this.writeInlineParens();
        }
        if (this.peek()?.type === 'word' && !this.isClauseKeyword() && !this.isStatementStart()) {
          const w = this.upper();
          if (w === 'AS') {
            this.emit(' ');
            this.emitToken(this.advance());
            this.emit(' ');
            if (this.peek()?.type === 'word') {
              this.emitToken(this.advance());
            }
          } else if (!isKeywordLike(this.peek()!)) {
            this.emit(' ');
            this.emitToken(this.advance());
          }
        }
        continue;
      }

      if (
        u === 'UNION' ||
        u === 'UNION ALL' ||
        u === 'EXCEPT' ||
        u === 'EXCEPT ALL' ||
        u === 'INTERSECT' ||
        u === 'INTERSECT ALL'
      ) {
        this.newLine(stmtIndent);
        this.emitToken(this.advance());
        if (this.peek()?.type === 'comment') {
          this.emitCommentRun(stmtIndent);
        }
        this.newLine(stmtIndent);
        if (this.upper() === 'SELECT') {
          this.formatSelectQuery(stmtIndent);
        }
        continue;
      }

      // OFFSET-FETCH pagination: OFFSET <n> ROWS [FETCH NEXT|FIRST <n> ROWS ONLY]
      if (u === 'OFFSET') {
        this.newLine(stmtIndent);
        this.emitToken(this.advance()); // OFFSET
        this.emit(' ');
        this.writeInlineUntil(() => this.upper() === 'FETCH' || clauseStop());
        if (this.upper() === 'FETCH') {
          this.emit(' ');
          this.emitToken(this.advance()); // FETCH
          this.emit(' ');
          this.writeInlineUntil(clauseStop);
        }
        continue;
      }

      if (u === 'OPTION') {
        this.newLine(stmtIndent);
        this.emitToken(this.advance()); // OPTION
        this.emit(' ');
        if (this.peek()?.type === 'oparen') {
          this.writeInlineParens();
        } else {
          this.writeInlineUntil(clauseStop);
        }
        continue;
      }

      if (
        u === 'FOR XML' ||
        u === 'FOR JSON' ||
        u === 'FOR BROWSE' ||
        u === 'FOR XML PATH' ||
        u === 'FOR XML RAW' ||
        u === 'FOR XML AUTO' ||
        u === 'FOR XML EXPLICIT' ||
        u === 'FOR JSON PATH' ||
        u === 'FOR JSON AUTO'
      ) {
        this.newLine(stmtIndent);
        this.emitToken(this.advance());
        if (
          !this.atEnd() &&
          !this.isClauseKeyword() &&
          !this.isStatementStart() &&
          this.peek()?.type !== 'semicolon'
        ) {
          if (this.peek()?.type !== 'oparen') {
            this.emit(' ');
          }
          this.writeInlineUntil(clauseStop);
        }
        continue;
      }

      break;
    }
  }

  // --- JOIN clause ---
  private formatJoinClause(stmtIndent: number): void {
    this.newLine(stmtIndent);
    this.emitToken(this.advance());
    this.emit(' ');

    this.writeTableRef(true);

    if (this.peek()?.type === 'comment') {
      let offset = 1;
      while (this.peek(offset)?.type === 'comment') offset++;
      if (this.upper(offset) === 'ON') {
        this.emitCommentRun(stmtIndent + this.indentSize);
      }
    }

    const onIndent = stmtIndent + this.indentSize;
    if (this.upper() === 'ON') {
      this.newLine(onIndent);
      this.emitToken(this.advance()); // ON
      this.emit(' ');

      const stopCondition = (inBetween: boolean = false) =>
        (this.options.breakOnKeywords && !inBetween && this.isAndOr()) ||
        this.isClauseKeyword() ||
        this.isStatementStart() ||
        this.peek()?.type === 'cparen' ||
        this.peek()?.type === 'semicolon';

      this.writeInlineUntil(stopCondition);

      if (this.options.breakOnKeywords) {
        while (!this.atEnd()) {
          if (this.peek()?.type === 'comment') {
            let offset = 1;
            while (this.peek(offset)?.type === 'comment') offset++;
            const nextUpper = this.upper(offset);
            if (nextUpper === 'AND' || nextUpper === 'OR') {
              this.emitCommentRun(onIndent);
            } else {
              break;
            }
          }
          if (!this.isAndOr()) break;
          this.newLine(onIndent);
          this.emitToken(this.advance()); // AND or OR
          this.emit(' ');
          this.writeInlineUntil(stopCondition);
        }
      }
    }
  }

  // --- WHERE clause ---
  private formatWhereClause(stmtIndent: number): void {
    this.newLine(stmtIndent);
    this.emitToken(this.advance()); // WHERE
    this.emit(' ');

    const stopCondition = (inBetween: boolean = false) =>
      (this.options.breakOnKeywords && !inBetween && this.isAndOr()) ||
      this.isClauseKeyword() ||
      this.isStatementStart() ||
      this.peek()?.type === 'cparen' ||
      this.peek()?.type === 'semicolon';

    this.writeInlineUntil(stopCondition);

    while (!this.atEnd() && this.options.breakOnKeywords) {
      if (this.peek()?.type === 'comment') {
        let offset = 1;
        while (this.peek(offset)?.type === 'comment') offset++;
        const nextUpper = this.upper(offset);
        if (nextUpper === 'AND' || nextUpper === 'OR') {
          const alignIndent = nextUpper === 'AND' ? stmtIndent + 2 : stmtIndent + 3;
          this.emitCommentRun(alignIndent);
        } else {
          break;
        }
      }
      if (!this.isAndOr()) break;
      const kw = this.upper();
      const alignIndent = kw === 'AND' ? stmtIndent + 2 : stmtIndent + 3;
      this.newLine(alignIndent);
      this.emitToken(this.advance()); // AND or OR
      this.emit(' ');
      this.writeInlineUntil(stopCondition);
    }
  }

  // --- HAVING clause ---
  private formatHavingClause(stmtIndent: number): void {
    this.newLine(stmtIndent);
    this.emitToken(this.advance()); // HAVING
    this.emit(' ');

    const stopCondition = (inBetween: boolean = false) =>
      (this.options.breakOnKeywords && !inBetween && this.isAndOr()) ||
      this.isClauseKeyword() ||
      this.isStatementStart() ||
      this.peek()?.type === 'cparen' ||
      this.peek()?.type === 'semicolon';

    this.writeInlineUntil(stopCondition);

    while (!this.atEnd() && this.options.breakOnKeywords) {
      if (this.peek()?.type === 'comment') {
        let offset = 1;
        while (this.peek(offset)?.type === 'comment') offset++;
        const nextUpper = this.upper(offset);
        if (nextUpper === 'AND' || nextUpper === 'OR') {
          const alignIndent = nextUpper === 'AND' ? stmtIndent + 3 : stmtIndent + 4;
          this.emitCommentRun(alignIndent);
        } else {
          break;
        }
      }
      if (!this.isAndOr()) break;
      const kw = this.upper();
      const alignIndent = kw === 'AND' ? stmtIndent + 3 : stmtIndent + 4;
      this.newLine(alignIndent);
      this.emitToken(this.advance()); // AND or OR
      this.emit(' ');
      this.writeInlineUntil(stopCondition);
    }
  }

  // --- CASE expression (multiline) ---
  private formatMultilineCase(): void {
    const baseIndent = this.currentLineBaseIndent;
    const whenIndent = baseIndent + this.indentSize;
    this.emitToken(this.advance()); // CASE

    if (!this.isWordAt(0, 'WHEN', 'ELSE', 'END')) {
      if (this.peek()?.type !== 'comment') {
        this.emit(' ');
      }
      this.writeInlineUntil(() => this.isWordAt(0, 'WHEN', 'ELSE', 'END'));
    }

    while (!this.atEnd()) {
      if (this.peek()?.type === 'comment') {
        let offset = 1;
        while (this.peek(offset)?.type === 'comment') offset++;
        const nextU = this.upper(offset);
        this.emitCommentRun(nextU === 'END' ? baseIndent : whenIndent);
        continue;
      }

      const u = this.upper();
      if (u === 'WHEN' || u === 'ELSE') {
        this.newLine(whenIndent);
        this.emitToken(this.advance()); // WHEN or ELSE
        if (!this.isWordAt(0, 'WHEN', 'ELSE', 'END')) {
          this.emit(' ');
          this.writeInlineUntil(() => this.isWordAt(0, 'WHEN', 'ELSE', 'END'));
        }
        continue;
      }

      if (u === 'END') {
        this.newLine(baseIndent);
        this.emitToken(this.advance()); // END
        break;
      }

      break;
    }
  }

  // --- IF statement ---
  private formatIf(): void {
    const stmtIndent = this.indent;
    this.emitToken(this.advance()); // IF
    this.emit(' ');

    this.writeInlineUntil(
      () =>
        this.upper() === 'BEGIN' ||
        this.upper() === 'BEGIN TRY' ||
        this.isStatementStart() ||
        this.atEnd(),
    );

    if (this.peek()?.type === 'comment') {
      this.emitCommentRun(stmtIndent);
    }

    if (this.upper() === 'BEGIN') {
      this.newLine(stmtIndent);
      this.formatBeginEndBlock();
    } else if (this.upper() === 'BEGIN TRY') {
      this.newLine(stmtIndent);
      this.formatBeginTryCatch();
    } else {
      this.indent = stmtIndent + this.indentSize;
      this.newLine();
      this.formatStatement();
      this.indent = stmtIndent;
    }

    // ELSE
    if (this.peek()?.type === 'comment') {
      let offset = 1;
      while (this.peek(offset)?.type === 'comment') offset++;
      if (this.peek(offset)?.upper === 'ELSE') {
        this.emitCommentRun(stmtIndent);
      }
    }

    if (this.upper() === 'ELSE') {
      this.newLine(stmtIndent);
      this.emitToken(this.advance()); // ELSE

      if (this.peek()?.type === 'comment') {
        this.emitCommentRun(stmtIndent);
      }

      if (this.upper() === 'IF') {
        this.emit(' ');
        this.formatIf();
      } else if (this.upper() === 'BEGIN') {
        this.newLine(stmtIndent);
        this.formatBeginEndBlock();
      } else if (this.upper() === 'BEGIN TRY') {
        this.newLine(stmtIndent);
        this.formatBeginTryCatch();
      } else {
        this.indent = stmtIndent + this.indentSize;
        this.newLine();
        this.formatStatement();
        this.indent = stmtIndent;
      }
    }
  }

  // --- IF statement (async) ---
  private async formatIfAsync(): Promise<void> {
    const stmtIndent = this.indent;
    this.emitToken(this.advance()); // IF
    this.emit(' ');

    this.writeInlineUntil(
      () =>
        this.upper() === 'BEGIN' ||
        this.upper() === 'BEGIN TRY' ||
        this.isStatementStart() ||
        this.atEnd(),
    );

    if (this.peek()?.type === 'comment') {
      this.emitCommentRun(stmtIndent);
    }

    if (this.upper() === 'BEGIN') {
      this.newLine(stmtIndent);
      await this.formatBeginEndBlockAsync();
    } else if (this.upper() === 'BEGIN TRY') {
      this.newLine(stmtIndent);
      await this.formatBeginTryCatchAsync();
    } else {
      this.indent = stmtIndent + this.indentSize;
      this.newLine();
      await this.formatStatementAsync();
      this.indent = stmtIndent;
    }

    // ELSE
    if (this.peek()?.type === 'comment') {
      let offset = 1;
      while (this.peek(offset)?.type === 'comment') offset++;
      if (this.peek(offset)?.upper === 'ELSE') {
        this.emitCommentRun(stmtIndent);
      }
    }

    if (this.upper() === 'ELSE') {
      this.newLine(stmtIndent);
      this.emitToken(this.advance()); // ELSE

      if (this.peek()?.type === 'comment') {
        this.emitCommentRun(stmtIndent);
      }

      if (this.upper() === 'IF') {
        this.emit(' ');
        await this.formatIfAsync();
      } else if (this.upper() === 'BEGIN') {
        this.newLine(stmtIndent);
        await this.formatBeginEndBlockAsync();
      } else if (this.upper() === 'BEGIN TRY') {
        this.newLine(stmtIndent);
        await this.formatBeginTryCatchAsync();
      } else {
        this.indent = stmtIndent + this.indentSize;
        this.newLine();
        await this.formatStatementAsync();
        this.indent = stmtIndent;
      }
    }
  }

  // --- BEGIN...END block (plain) ---
  private formatBegin(): void {
    this.formatBeginEndBlock();
  }

  private formatBeginEndBlock(): void {
    const blockIndent = this.indent;
    this.emitToken(this.advance()); // BEGIN

    this.indent = blockIndent + this.indentSize;
    this.formatStatementList(true);
    this.indent = blockIndent;

    if (this.upper() === 'END') {
      this.newLine(blockIndent);
      this.emitToken(this.advance()); // END
    }
    this.emitSemicolonIfPresent();
  }

  // --- BEGIN...END block (plain, async) ---
  private async formatBeginEndBlockAsync(): Promise<void> {
    const blockIndent = this.indent;
    this.emitToken(this.advance()); // BEGIN

    this.indent = blockIndent + this.indentSize;
    await this.formatStatementListAsync(true);
    this.indent = blockIndent;

    if (this.upper() === 'END') {
      this.newLine(blockIndent);
      this.emitToken(this.advance()); // END
    }
    this.emitSemicolonIfPresent();
  }

  // --- BEGIN TRY...END TRY / BEGIN CATCH...END CATCH ---
  private formatBeginTryCatch(): void {
    const blockIndent = this.indent;

    this.emitToken(this.advance());

    this.indent = blockIndent + this.indentSize;
    this.formatStatementList(true);
    this.indent = blockIndent;

    if (this.upper() === 'END TRY' || this.upper() === 'END CATCH') {
      this.newLine(blockIndent);
      this.emitToken(this.advance());
    } else if (this.upper() === 'END') {
      this.newLine(blockIndent);
      this.emitToken(this.advance());
    }
    this.emitSemicolonIfPresent();

    if (this.upper() === 'BEGIN CATCH') {
      this.newLine(blockIndent);
      this.formatBeginTryCatch();
    }
  }

  // --- BEGIN TRY...END TRY / BEGIN CATCH...END CATCH (async) ---
  private async formatBeginTryCatchAsync(): Promise<void> {
    const blockIndent = this.indent;

    this.emitToken(this.advance());

    this.indent = blockIndent + this.indentSize;
    await this.formatStatementListAsync(true);
    this.indent = blockIndent;

    if (this.upper() === 'END TRY' || this.upper() === 'END CATCH') {
      this.newLine(blockIndent);
      this.emitToken(this.advance());
    } else if (this.upper() === 'END') {
      this.newLine(blockIndent);
      this.emitToken(this.advance());
    }
    this.emitSemicolonIfPresent();

    if (this.upper() === 'BEGIN CATCH') {
      this.newLine(blockIndent);
      await this.formatBeginTryCatchAsync();
    }
  }

  // --- BEGIN TRAN/TRANSACTION ---
  private formatBeginTran(): void {
    this.formatTransactionCmd();
  }

  // --- Transaction commands ---
  private formatTransactionCmd(): void {
    this.emitToken(this.advance());
    if (this.isWordAt(0, 'TRAN', 'TRANSACTION', 'WORK')) {
      this.emit(' ');
      this.emitToken(this.advance());
    }
    if (!this.atEnd() && !this.isStatementStart() && this.peek()?.type !== 'semicolon') {
      this.emit(' ');
      this.writeInlineUntil(() => this.isStatementStart() || this.peek()?.type === 'semicolon');
    }
    this.emitSemicolonIfPresent();
  }

  // --- Simple commands (THROW, RAISERROR, RETURN, etc.) ---
  private formatSimpleCmd(): void {
    this.emitToken(this.advance());
    if (!this.atEnd() && !this.isStatementStart() && this.peek()?.type !== 'semicolon') {
      this.emit(' ');
      this.writeInlineUntil(() => this.isStatementStart() || this.peek()?.type === 'semicolon');
    }
    this.emitSemicolonIfPresent();
  }

  // --- EXEC/EXECUTE ---
  private formatExec(): void {
    this.emitToken(this.advance());
    if (!this.atEnd() && !this.isStatementStart() && this.peek()?.type !== 'semicolon') {
      this.emit(' ');
      this.writeInlineUntil(() => this.isStatementStart() || this.peek()?.type === 'semicolon');
    }
    this.emitSemicolonIfPresent();
  }

  // --- WHILE ---
  private formatWhile(): void {
    const stmtIndent = this.indent;
    this.emitToken(this.advance()); // WHILE
    this.emit(' ');

    this.writeInlineUntil(
      () => this.upper() === 'BEGIN' || this.isStatementStart() || this.atEnd(),
    );

    if (this.peek()?.type === 'comment') {
      this.emitCommentRun(stmtIndent);
    }

    if (this.upper() === 'BEGIN') {
      this.newLine(stmtIndent);
      this.formatBeginEndBlock();
    } else {
      this.indent = stmtIndent + this.indentSize;
      this.newLine();
      this.formatStatement();
      this.indent = stmtIndent;
    }
  }

  // --- WHILE (async) ---
  private async formatWhileAsync(): Promise<void> {
    const stmtIndent = this.indent;
    this.emitToken(this.advance()); // WHILE
    this.emit(' ');

    this.writeInlineUntil(
      () => this.upper() === 'BEGIN' || this.isStatementStart() || this.atEnd(),
    );

    if (this.peek()?.type === 'comment') {
      this.emitCommentRun(stmtIndent);
    }

    if (this.upper() === 'BEGIN') {
      this.newLine(stmtIndent);
      await this.formatBeginEndBlockAsync();
    } else {
      this.indent = stmtIndent + this.indentSize;
      this.newLine();
      await this.formatStatementAsync();
      this.indent = stmtIndent;
    }
  }

  // --- SET (standalone statement, e.g., SET NOCOUNT ON) ---
  private formatSetStatement(): void {
    this.emitToken(this.advance()); // SET
    if (!this.atEnd() && !this.isStatementStart() && this.peek()?.type !== 'semicolon') {
      this.emit(' ');
      this.writeInlineUntil(() => this.isStatementStart() || this.peek()?.type === 'semicolon');
    }
    this.emitSemicolonIfPresent();
  }

  // --- PRINT ---
  private formatPrint(): void {
    this.emitToken(this.advance()); // PRINT
    if (!this.atEnd() && !this.isStatementStart() && this.peek()?.type !== 'semicolon') {
      this.emit(' ');
      this.writeInlineUntil(() => this.isStatementStart() || this.peek()?.type === 'semicolon');
    }
    this.emitSemicolonIfPresent();
  }

  // --- USE statement ---
  private formatUse(): void {
    this.emitToken(this.advance()); // USE
    if (!this.atEnd() && !this.isStatementStart() && this.peek()?.type !== 'semicolon') {
      this.emit(' ');
      this.writeInlineUntil(() => this.isStatementStart() || this.peek()?.type === 'semicolon');
    }
    this.emitSemicolonIfPresent();
  }

  // --- GO batch separator ---
  private formatGo(): void {
    this.emitToken(this.advance()); // GO
    if (this.peek()?.type === 'number') {
      this.emit(' ');
      this.emitToken(this.advance());
    }
    this.emitSemicolonIfPresent();
  }

  // --- ALTER TABLE / ALTER statement ---
  private formatAlter(): void {
    this.emitToken(this.advance()); // ALTER or ALTER TABLE (merged)
    if (!this.atEnd() && !this.isStatementStart() && this.peek()?.type !== 'semicolon') {
      this.emit(' ');
      this.writeInlineUntil(() => {
        if (this.peek()?.type === 'semicolon') return true;
        if (this.isStatementStart()) {
          const u = this.upper();
          if (u === 'ALTER COLUMN' || (u === 'ALTER' && this.upper(1) === 'COLUMN')) return false;
          return true;
        }
        return false;
      }, true);
    }
    this.emitSemicolonIfPresent();
  }

  // --- Generic line ---
  private formatGenericLine(): void {
    if (this.atEnd()) return;
    this.emitToken(this.advance());
    if (this.peek()?.type === 'operator' && this.peek()?.value === ':') {
      this.emit(this.advance().value);
    }
    if (!this.atEnd() && !this.isStatementStart() && this.peek()?.type !== 'semicolon') {
      this.emit(' ');
      this.writeInlineUntil(
        () => this.isStatementStart() || this.peek()?.type === 'semicolon',
        true,
      );
    }
    this.emitSemicolonIfPresent();
  }

  // --- Table reference ---
  private writeTableRef(consumeParens: boolean = false): void {
    if (this.isSubqueryStart()) {
      this.writeSubquery();
      if (this.peek()?.type === 'word' && !this.isClauseKeyword() && !this.isStatementStart()) {
        const u = this.upper();
        if (u === 'AS') {
          this.emit(' ');
          this.emitToken(this.advance()); // AS
          this.emit(' ');
          if (this.peek()?.type === 'word') {
            this.emitToken(this.advance()); // alias
          }
        } else if (!isKeywordLike(this.peek()!)) {
          this.emit(' ');
          this.emitToken(this.advance()); // alias
        }
        if (this.peek()?.type === 'oparen' && !this.isSubqueryStart()) {
          this.writeInlineParens();
        }
      }
      return;
    }

    if (this.atEnd() || this.peek()?.type !== 'word') return;
    this.emitToken(this.advance());

    while (this.peek()?.type === 'dot') {
      this.emit(this.advance().value); // .
      if (this.peek()?.type === 'word') {
        this.emitToken(this.advance());
      }
    }

    if (consumeParens && this.peek()?.type === 'oparen' && !this.isSubqueryStart()) {
      this.writeInlineParens();
    }

    if (this.upper() === 'TABLESAMPLE') {
      this.emit(' ');
      this.emitToken(this.advance()); // TABLESAMPLE
      this.emit(' ');
      if (this.peek()?.type === 'oparen') {
        this.writeInlineParens();
      }
    }

    if (this.peek()?.type === 'word' && !this.isClauseKeyword() && !this.isStatementStart()) {
      const u = this.upper();
      if (u === 'AS') {
        this.emit(' ');
        this.emitToken(this.advance()); // AS
        this.emit(' ');
        if (this.peek()?.type === 'word') {
          this.emitToken(this.advance()); // alias
        }
      } else if (!isKeywordLike(this.peek()!)) {
        this.emit(' ');
        this.emitToken(this.advance()); // alias
      }
    }

    if (this.upper() === 'TABLESAMPLE') {
      this.emit(' ');
      this.emitToken(this.advance()); // TABLESAMPLE
      this.emit(' ');
      if (this.peek()?.type === 'oparen') {
        this.writeInlineParens();
      }
    }

    if (this.upper() === 'WITH' && this.isType(1, 'oparen')) {
      this.emit(' ');
      this.emitToken(this.advance()); // WITH
      this.emit(' ');
      this.writeInlineParens();
    }
  }

  // --- Inline expression writing ---
  private writeInlineUntil(
    stop: (inBetween: boolean) => boolean,
    spaceBeforeIdentifierParens: boolean = false,
  ): void {
    let prevToken: Token | null = null;
    let prevPrevToken: Token | null = null;
    let inBetween = false;

    while (!this.atEnd() && !stop(inBetween)) {
      const token = this.peek()!;

      if (token.type === 'comment') {
        let offset = 1;
        while (this.peek(offset)?.type === 'comment') offset++;
        const tok = this.peek(offset);
        const atStop =
          !tok ||
          tok.type === 'semicolon' ||
          tok.type === 'comma' ||
          tok.type === 'cparen' ||
          this.isClauseKeywordAt(offset) ||
          this.isStatementStartAt(offset);
        if (atStop) {
          break;
        }
        this.emitCommentRun(this.currentLineBaseIndent);
        prevPrevToken = null;
        prevToken = null;
        continue;
      }

      if (token.type === 'oparen') {
        if (this.needsSpaceBefore(token, prevToken, prevPrevToken, spaceBeforeIdentifierParens)) {
          this.emit(' ');
        }
        if (this.isSubqueryStart()) {
          this.writeSubquery();
        } else {
          this.writeInlineParens();
        }
        prevPrevToken = prevToken;
        prevToken = makeToken('cparen', ')');
        continue;
      }

      if (token.type === 'word' && token.upper === 'CASE') {
        if (this.needsSpaceBefore(token, prevToken, prevPrevToken, spaceBeforeIdentifierParens)) {
          this.emit(' ');
        }
        if (this.options.caseStyle === 'multiline') {
          this.formatMultilineCase();
        } else {
          this.writeInlineCase();
        }
        prevPrevToken = null;
        prevToken = makeToken('word', 'END');
        continue;
      }

      this.advance();
      if (token.type === 'word') {
        if (token.upper === 'BETWEEN' || token.upper === 'NOT BETWEEN') {
          inBetween = true;
        } else if (inBetween && token.upper === 'AND') {
          inBetween = false;
        }
      }
      if (this.needsSpaceBefore(token, prevToken, prevPrevToken, spaceBeforeIdentifierParens)) {
        this.emit(' ');
      }
      this.emitToken(token);
      prevPrevToken = prevToken;
      prevToken = token;
    }
  }

  private writeInlineCase(): void {
    this.emitToken(this.advance()); // CASE
    let depth = 1;
    let prevToken: Token | null = makeToken('word', 'CASE');
    let prevPrevToken: Token | null = null;

    while (!this.atEnd() && depth > 0) {
      const token = this.peek()!;

      if (token.type === 'word') {
        const upper = token.upper;
        if (upper === 'CASE') depth++;
        if (upper === 'END' && --depth === 0) {
          this.advance();
          if (this.needsSpaceBefore(token, prevToken, prevPrevToken)) this.emit(' ');
          this.emitToken(token);
          break;
        }
      }

      if (token.type === 'oparen') {
        if (this.needsSpaceBefore(token, prevToken, prevPrevToken)) this.emit(' ');
        if (this.isSubqueryStart()) {
          this.writeSubquery();
        } else {
          this.writeInlineParens();
        }
        prevPrevToken = prevToken;
        prevToken = makeToken('cparen', ')');
        continue;
      }

      if (token.type === 'comment') {
        this.emitCommentRun(this.currentLineBaseIndent + this.indentSize);
        prevPrevToken = null;
        prevToken = null;
        continue;
      }

      this.advance();
      if (this.needsSpaceBefore(token, prevToken, prevPrevToken)) this.emit(' ');
      this.emitToken(token);
      prevPrevToken = prevToken;
      prevToken = token;
    }
  }

  private writeSubquery(): void {
    const baseIndent = this.currentLineBaseIndent;
    this.emit('(');
    this.advance(); // consume (
    const subIndent = baseIndent + this.indentSize;
    this.newLine(subIndent);
    const savedIndent = this.indent;
    this.indent = subIndent;
    this.emitCommentRun(subIndent);
    if (this.upper() === 'SELECT') {
      this.formatSelectQuery(subIndent);
    } else if (this.upper() === 'VALUES') {
      this.emitToken(this.advance()); // VALUES
      this.formatValuesRows(subIndent);
    }
    if (this.peek()?.type === 'comment') {
      this.emitCommentRun(subIndent);
    }
    this.indent = savedIndent;
    this.newLine(baseIndent);
    if (this.peek()?.type === 'cparen') {
      this.advance();
    }
    this.emit(')');
  }

  private writeInlineParens(): void {
    this.emit('(');
    this.advance(); // consume (

    let depth = 1;
    let prevToken: Token | null = makeToken('oparen', '(');
    let prevPrevToken: Token | null = null;

    while (!this.atEnd() && depth > 0) {
      const token = this.peek()!;

      if (token.type === 'comment') {
        this.emitCommentRun(this.currentLineBaseIndent + this.indentSize);
        prevPrevToken = null;
        prevToken = null;
        continue;
      }

      if (token.type === 'oparen' && this.isSubqueryStart()) {
        if (this.needsSpaceBefore(token, prevToken, prevPrevToken)) this.emit(' ');
        this.writeSubquery();
        prevPrevToken = prevToken;
        prevToken = makeToken('cparen', ')');
        continue;
      }

      if (
        token.type === 'word' &&
        token.upper === 'CASE' &&
        this.options.caseStyle === 'multiline'
      ) {
        if (this.needsSpaceBefore(token, prevToken, prevPrevToken)) this.emit(' ');
        this.formatMultilineCase();
        prevPrevToken = null;
        prevToken = makeToken('word', 'END');
        continue;
      }

      if (token.type === 'oparen') depth++;
      if (token.type === 'cparen') {
        depth--;
        if (depth === 0) {
          this.advance();
          this.emit(')');
          break;
        }
      }

      this.advance();
      if (this.needsSpaceBefore(token, prevToken, prevPrevToken)) this.emit(' ');
      this.emitToken(token);
      prevPrevToken = prevToken;
      prevToken = token;
    }
  }
}

const DISABLE_DIRECTIVE_RE = /tsql-formatter-disable(?!-)/i;
const ENABLE_DIRECTIVE_RE = /tsql-formatter-enable(?!-)/i;

interface SegmentPart {
  kind: 'format' | 'raw';
  text: string;
}

function collectDisabledSpans(
  normalized: string,
  tokens: Token[],
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let disabled = false;
  let spanStart = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== 'comment' || tok.start === undefined || tok.end === undefined) {
      continue;
    }
    if (!disabled && DISABLE_DIRECTIVE_RE.test(tok.value)) {
      spanStart = normalized.lastIndexOf('\n', tok.start - 1) + 1;
      disabled = true;
    } else if (disabled && ENABLE_DIRECTIVE_RE.test(tok.value)) {
      const lineEndIdx = normalized.indexOf('\n', tok.end);
      const lineEnd = lineEndIdx === -1 ? normalized.length : lineEndIdx;
      spans.push({ start: spanStart, end: lineEnd });
      disabled = false;
    }
  }

  if (disabled) {
    spans.push({ start: spanStart, end: normalized.length });
  }

  return spans;
}

function splitIgnoreDirectiveSegments(
  normalized: string,
  spans: Array<{ start: number; end: number }>,
): SegmentPart[] {
  const parts: SegmentPart[] = [];
  let cursor = 0;

  for (const span of spans) {
    if (span.start > cursor) {
      const seg = normalized.slice(cursor, span.start);
      if (seg.trim().length > 0) {
        parts.push({ kind: 'format', text: seg });
      }
    }
    const raw = normalized.slice(span.start, span.end).replace(/\n+$/, '');
    if (raw.length > 0) {
      parts.push({ kind: 'raw', text: raw });
    }
    cursor = span.end;
    if (cursor < normalized.length && normalized[cursor] === '\n') {
      cursor++;
    }
  }

  if (cursor < normalized.length) {
    const tail = normalized.slice(cursor);
    if (tail.trim().length > 0) {
      parts.push({ kind: 'format', text: tail });
    }
  }

  return parts;
}

function joinFormattedParts(parts: SegmentPart[]): string {
  let out = '';
  let prevWasIndentedRaw = false;

  for (const part of parts) {
    const text = part.text.replace(/\n+$/, '');
    if (!text) continue;

    const isIndentedRaw = part.kind === 'raw' && /^[ \t]/.test(text);
    if (out.length > 0) {
      out += isIndentedRaw || prevWasIndentedRaw ? '\n' : '\n\n';
    }
    out += text;
    prevWasIndentedRaw = isIndentedRaw;
  }

  return out.length > 0 ? out + '\n' : '';
}

function formatTokensSync(tokens: Token[], options: FormatterOptions): string {
  const merged = mergeMultiWordKeywords(tokens);
  const formatter = new SqlFormatter(merged, options);
  return formatter.format();
}

export function formatTsql(input: string, options: FormatterOptions): string {
  if (!input || !input.trim()) {
    return input;
  }

  const normalized = input.indexOf('\r') !== -1 ? input.replace(/\r\n?/g, '\n') : input;
  const rawTokens = tokenize(normalized);

  if (DISABLE_DIRECTIVE_RE.test(normalized)) {
    const spans = collectDisabledSpans(normalized, rawTokens);
    if (spans.length > 0) {
      const parts = splitIgnoreDirectiveSegments(normalized, spans);
      const rendered: SegmentPart[] = parts.map((part) => {
        if (part.kind === 'raw') return part;
        const partTokens = tokenize(part.text);
        return { kind: 'format', text: formatTokensSync(partTokens, options) };
      });
      return joinFormattedParts(rendered);
    }
  }

  return formatTokensSync(rawTokens, options);
}

async function formatTokensAsync(
  tokens: Token[],
  options: FormatterOptions,
  cancellationToken?: CancellationTokenLike,
): Promise<string | null> {
  const merged = await mergeMultiWordKeywordsAsync(tokens, cancellationToken);
  if (cancellationToken?.isCancellationRequested) {
    return null;
  }
  const formatter = new SqlFormatter(merged, options, cancellationToken, true);
  const result = await formatter.formatAsync();
  if (cancellationToken?.isCancellationRequested) {
    return null;
  }
  return result;
}

export async function formatTsqlAsync(
  input: string,
  options: FormatterOptions,
  cancellationToken?: CancellationTokenLike,
): Promise<string> {
  if (!input || !input.trim()) {
    return input;
  }

  if (cancellationToken?.isCancellationRequested) {
    return input;
  }

  const normalized = input.indexOf('\r') !== -1 ? input.replace(/\r\n?/g, '\n') : input;
  if (cancellationToken?.isCancellationRequested) {
    return input;
  }

  const rawTokens = await tokenizeAsync(normalized, cancellationToken);
  if (cancellationToken?.isCancellationRequested) {
    return input;
  }

  if (DISABLE_DIRECTIVE_RE.test(normalized)) {
    const spans = collectDisabledSpans(normalized, rawTokens);
    if (spans.length > 0) {
      const parts = splitIgnoreDirectiveSegments(normalized, spans);
      const rendered: SegmentPart[] = [];
      for (const part of parts) {
        if (part.kind === 'raw') {
          rendered.push(part);
          continue;
        }
        const partTokens = await tokenizeAsync(part.text, cancellationToken);
        if (cancellationToken?.isCancellationRequested) {
          return input;
        }
        const formattedPart = await formatTokensAsync(partTokens, options, cancellationToken);
        if (formattedPart === null) {
          return input;
        }
        rendered.push({ kind: 'format', text: formattedPart });
      }
      return joinFormattedParts(rendered);
    }
  }

  const result = await formatTokensAsync(rawTokens, options, cancellationToken);
  return result === null ? input : result;
}
