import type * as vscode from 'vscode';
import {
  CaseOption,
  CaseStyleOption,
  CommaStyleOption,
  FormatterOptions,
  KeywordCaseOption,
  formatTsqlAsync,
} from './formatter';

let _vscodeMod: typeof import('vscode') | null = null;
function getVsCode(): typeof import('vscode') {
  if (!_vscodeMod) {
    _vscodeMod = require('vscode');
  }
  return _vscodeMod!;
}

let _outputChannel: vscode.OutputChannel | null = null;
export function getOutputChannel(): vscode.OutputChannel {
  if (!_outputChannel) {
    _outputChannel = getVsCode().window.createOutputChannel('TSQL Formatter');
  }
  return _outputChannel;
}

function hasExplicitSetting<T>(config: vscode.WorkspaceConfiguration, key: string): boolean {
  if (typeof config.inspect !== 'function') {
    return false;
  }
  const inspected = config.inspect<T>(key);
  if (!inspected) {
    return false;
  }
  return (
    inspected.globalValue !== undefined ||
    inspected.workspaceValue !== undefined ||
    inspected.workspaceFolderValue !== undefined ||
    inspected.globalLanguageValue !== undefined ||
    inspected.workspaceLanguageValue !== undefined ||
    inspected.workspaceFolderLanguageValue !== undefined
  );
}

function getSelectionBaseIndent(source: string): string {
  const lines = source.split(/\r?\n/);
  for (const line of lines) {
    if (line.trim().length > 0) {
      const match = line.match(/^[ \t]*/);
      return match ? match[0] : '';
    }
  }
  return '';
}

function applySelectionFormatting(
  formatted: string,
  source: string,
  document: vscode.TextDocument,
  range: vscode.Range,
): string {
  let result = formatted;
  const hadTrailingNewline = source.endsWith('\n') || source.endsWith('\r');
  if (!hadTrailingNewline && result.endsWith('\n')) {
    result = result.slice(0, -1);
  }

  if (range.start.character === 0) {
    const baseIndent = getSelectionBaseIndent(source);
    if (baseIndent.length > 0) {
      result = result
        .split('\n')
        .map((line) => (line.length > 0 ? baseIndent + line : line))
        .join('\n');
    }
  } else {
    const linePrefix = document.lineAt(range.start.line).text.slice(0, range.start.character);
    if (/^[ \t]+$/.test(linePrefix)) {
      result = result
        .split('\n')
        .map((line, idx) => (idx > 0 && line.length > 0 ? linePrefix + line : line))
        .join('\n');
    }
  }

  return result;
}

export class TsqlFormattingProvider
  implements vscode.DocumentFormattingEditProvider, vscode.DocumentRangeFormattingEditProvider
{
  async provideDocumentFormattingEdits(
    document: vscode.TextDocument,
    formattingOptions?: vscode.FormattingOptions,
    token?: vscode.CancellationToken,
  ): Promise<vscode.TextEdit[]> {
    const vscodeMod = getVsCode();
    const lastLineIndex = Math.max(0, document.lineCount - 1);
    const lastLine = document.lineAt(lastLineIndex);
    const fullRange = new vscodeMod.Range(new vscodeMod.Position(0, 0), lastLine.range.end);
    return this.provideFormattingEdits(document, fullRange, false, formattingOptions, token);
  }

  async provideDocumentRangeFormattingEdits(
    document: vscode.TextDocument,
    range: vscode.Range,
    formattingOptions?: vscode.FormattingOptions,
    token?: vscode.CancellationToken,
  ): Promise<vscode.TextEdit[]> {
    if (range.isEmpty) {
      return [];
    }
    return this.provideFormattingEdits(document, range, true, formattingOptions, token);
  }

  private async provideFormattingEdits(
    document: vscode.TextDocument,
    range: vscode.Range,
    isRangeFormatting: boolean,
    formattingOptions?: vscode.FormattingOptions,
    token?: vscode.CancellationToken,
  ): Promise<vscode.TextEdit[]> {
    const vscodeMod = getVsCode();
    const config = vscodeMod.workspace.getConfiguration('tsqlFormatter');

    const indentSize = hasExplicitSetting<number>(config, 'indentSize')
      ? config.get<number>('indentSize', 4)
      : (formattingOptions?.tabSize ?? config.get<number>('indentSize', 4));

    const useTabs = hasExplicitSetting<boolean>(config, 'useTabs')
      ? config.get<boolean>('useTabs', false)
      : formattingOptions?.insertSpaces !== undefined
        ? !formattingOptions.insertSpaces
        : config.get<boolean>('useTabs', false);

    const options: FormatterOptions = {
      breakOnKeywords: config.get<boolean>('breakOnKeywords', true),
      caseStyle: config.get<CaseStyleOption>('caseStyle', 'inline'),
      commaStyle: config.get<CommaStyleOption>('commaStyle', 'trailing'),
      identifierCase: config.get<CaseOption>('identifierCase', 'preserve'),
      indentSize,
      keywordCase: config.get<KeywordCaseOption>('keywordCase', 'preserve'),
      linesBetweenQueries: Math.max(0, config.get<number>('linesBetweenQueries', 2)),
      linesBetweenVariables: Math.max(0, config.get<number>('linesBetweenVariables', 0)),
      maxLineLength: Math.max(20, config.get<number>('maxLineLength', 100)),
      useBrackets: config.get<boolean>('useBrackets', false),
      useMaxLineLength: config.get<boolean>('useMaxLineLength', true),
      useTabs,
    };

    const source = document.getText(range);

    try {
      let formatted = await formatTsqlAsync(source, options, token);

      if (token?.isCancellationRequested) {
        return [];
      }

      if (isRangeFormatting) {
        formatted = applySelectionFormatting(formatted, source, document, range);
      }

      const useCrlf =
        document.eol === vscodeMod.EndOfLine?.CRLF ||
        (document.eol === undefined && source.includes('\r\n'));
      const output = useCrlf ? formatted.replace(/\n/g, '\r\n') : formatted;

      if (output === source) {
        return [];
      }

      return [vscodeMod.TextEdit.replace(range, output)];
    } catch (err) {
      if (token?.isCancellationRequested) {
        return [];
      }
      const error = err instanceof Error ? err : new Error(String(err));
      getOutputChannel().appendLine(`[tsql-formatter] Formatting failed: ${error.message}`);
      getOutputChannel().appendLine(error.stack ?? 'no stack');
      getOutputChannel().show(true);
      void vscodeMod.window.showErrorMessage(
        'tsql-formatter: failed to format document. See "TSQL Formatter" output for details.',
      );
      return [];
    }
  }
}
