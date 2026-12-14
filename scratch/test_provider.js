const assert = require('assert');
const Module = require('module');

console.log('--- Testing VS Code Provider Integration ---\n');

const mockState = {
  values: {},
  inspected: {},
  errorMessages: [],
  outputLines: [],
};

const vscodeMock = {
  EndOfLine: { LF: 1, CRLF: 2 },
  Position: class Position {
    constructor(line, character) {
      this.line = line;
      this.character = character;
    }
  },
  Range: class Range {
    constructor(start, end) {
      this.start = start;
      this.end = end;
      this.isEmpty = start.line === end.line && start.character === end.character;
    }
  },
  TextEdit: {
    replace(range, newText) {
      return { range, newText };
    },
  },
  window: {
    createOutputChannel() {
      return {
        appendLine(line) {
          mockState.outputLines.push(line);
        },
        show() {},
        dispose() {},
      };
    },
    showErrorMessage(msg) {
      mockState.errorMessages.push(msg);
    },
  },
  workspace: {
    getConfiguration() {
      return {
        get(key, defaultValue) {
          return key in mockState.values ? mockState.values[key] : defaultValue;
        },
        inspect(key) {
          return mockState.inspected[key];
        },
      };
    },
  },
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') {
    return vscodeMock;
  }
  return originalLoad.apply(this, arguments);
};

const { TsqlFormattingProvider } = require('../out/provider');

function makeDoc(text, eol = vscodeMock.EndOfLine.LF) {
  const lines = text.split(/\r\n|\n/);
  return {
    eol,
    lineCount: lines.length,
    lineAt(idx) {
      const lineText = lines[idx] ?? '';
      return {
        text: lineText,
        range: new vscodeMock.Range(
          new vscodeMock.Position(idx, 0),
          new vscodeMock.Position(idx, lineText.length),
        ),
      };
    },
    getText(range) {
      if (!range) return text;
      const startOffset = offsetAt(lines, text, range.start);
      const endOffset = offsetAt(lines, text, range.end);
      return text.slice(startOffset, endOffset);
    },
  };
}

function offsetAt(lines, fullText, pos) {
  const usesCrlf = fullText.includes('\r\n');
  const sepLen = usesCrlf ? 2 : 1;
  let offset = 0;
  for (let i = 0; i < pos.line; i++) {
    offset += (lines[i] ? lines[i].length : 0) + sepLen;
  }
  return offset + pos.character;
}

function resetConfig(values = {}, inspected = {}) {
  mockState.values = { ...values };
  mockState.inspected = { ...inspected };
  mockState.errorMessages = [];
  mockState.outputLines = [];
}

(async () => {
  try {
    const provider = new TsqlFormattingProvider();

    // 1. CRLF already formatted -> empty edits (no-op)
    {
      resetConfig({ keywordCase: 'upper' });
      const formattedCrlf = 'SELECT\r\n    id,\r\n    name\r\nFROM dbo.Users;\r\n';
      const doc = makeDoc(formattedCrlf, vscodeMock.EndOfLine.CRLF);
      const edits = await provider.provideDocumentFormattingEdits(doc, {
        tabSize: 4,
        insertSpaces: true,
      });
      assert.strictEqual(edits.length, 0, 'Already-formatted CRLF file should return no edits');
      console.log('✓ CRLF already-formatted document returns no edits (no-op)');
    }

    // 2. CRLF unformatted -> returns CRLF output
    {
      resetConfig({ keywordCase: 'upper' });
      const doc = makeDoc('select id, name from dbo.Users;\r\n', vscodeMock.EndOfLine.CRLF);
      const edits = await provider.provideDocumentFormattingEdits(doc, {
        tabSize: 4,
        insertSpaces: true,
      });
      assert.strictEqual(edits.length, 1);
      assert.strictEqual(edits[0].newText, 'SELECT\r\n    id,\r\n    name\r\nFROM dbo.Users;\r\n');
      console.log('✓ CRLF unformatted document preserves CRLF line endings');
    }

    // 3. Format Selection starting at column 0 preserves base indentation and avoids trailing newline
    {
      resetConfig({ keywordCase: 'upper' });
      const full = 'BEGIN\n    select id, name from dbo.Users where active = 1;\nEND\n';
      const doc = makeDoc(full, vscodeMock.EndOfLine.LF);
      const range = new vscodeMock.Range(
        new vscodeMock.Position(1, 0),
        new vscodeMock.Position(1, 52),
      );
      const edits = await provider.provideDocumentRangeFormattingEdits(doc, range, {
        tabSize: 4,
        insertSpaces: true,
      });
      assert.strictEqual(edits.length, 1);
      assert.strictEqual(
        edits[0].newText,
        '    SELECT\n        id,\n        name\n    FROM dbo.Users\n    WHERE active = 1;',
      );
      console.log(
        '✓ Format Selection (col 0) preserves base indent and omits extra trailing newline',
      );
    }

    // 4. Format Selection starting after leading whitespace keeps line 0 unprefixed and indents continuation lines
    {
      resetConfig({ keywordCase: 'upper' });
      const full = 'BEGIN\n    select id, name from dbo.Users;\nEND\n';
      const doc = makeDoc(full, vscodeMock.EndOfLine.LF);
      const range = new vscodeMock.Range(new vscodeMock.Position(1, 4), doc.lineAt(1).range.end);
      const edits = await provider.provideDocumentRangeFormattingEdits(doc, range, {
        tabSize: 4,
        insertSpaces: true,
      });
      assert.strictEqual(edits.length, 1);
      assert.strictEqual(
        edits[0].newText,
        'SELECT\n        id,\n        name\n    FROM dbo.Users;',
      );
      console.log('✓ Format Selection (mid-line after indent) indents continuation lines cleanly');
    }

    // 5. Inherits formattingOptions.tabSize and insertSpaces when not explicitly configured
    {
      resetConfig({ keywordCase: 'upper' }, {});
      const doc = makeDoc('select id from dbo.Users;', vscodeMock.EndOfLine.LF);
      const edits = await provider.provideDocumentFormattingEdits(doc, {
        tabSize: 2,
        insertSpaces: false,
      });
      assert.strictEqual(edits.length, 1);
      assert.strictEqual(edits[0].newText, 'SELECT\n\tid\nFROM dbo.Users;\n');
      console.log('✓ Inherits editor tabSize and insertSpaces when tsqlFormatter settings unset');
    }

    // 6. Explicit tsqlFormatter.indentSize / useTabs overrides formattingOptions
    {
      resetConfig(
        { keywordCase: 'upper', indentSize: 2, useTabs: false },
        {
          indentSize: { globalValue: 2 },
          useTabs: { workspaceValue: false },
        },
      );
      const doc = makeDoc('select id from dbo.Users;', vscodeMock.EndOfLine.LF);
      const edits = await provider.provideDocumentFormattingEdits(doc, {
        tabSize: 8,
        insertSpaces: false,
      });
      assert.strictEqual(edits.length, 1);
      assert.strictEqual(edits[0].newText, 'SELECT\n  id\nFROM dbo.Users;\n');
      console.log('✓ Explicit tsqlFormatter.indentSize/useTabs overrides editor formattingOptions');
    }

    // 7. Cancellation token returns empty edits
    {
      resetConfig({ keywordCase: 'upper' });
      const doc = makeDoc('select id from dbo.Users;', vscodeMock.EndOfLine.LF);
      const edits = await provider.provideDocumentFormattingEdits(
        doc,
        { tabSize: 4, insertSpaces: true },
        { isCancellationRequested: true },
      );
      assert.strictEqual(edits.length, 0);
      console.log('✓ Provider returns empty edits when cancellation is requested');
    }

    console.log('\nAll provider tests passed successfully!');
  } finally {
    Module._load = originalLoad;
  }
})();
