const assert = require('assert');
const { formatTsql, formatTsqlAsync } = require('../out/formatter');

console.log('--- Testing Bug Fixes, New Features, Idempotency & Sync/Async Parity ---\n');

const defaultOptions = {
  breakOnKeywords: true,
  caseStyle: 'inline',
  commaStyle: 'trailing',
  identifierCase: 'preserve',
  indentSize: 4,
  keywordCase: 'upper',
  linesBetweenQueries: 2,
  linesBetweenVariables: 0,
  maxLineLength: 100,
  useBrackets: false,
  useMaxLineLength: true,
  useTabs: false,
};

const recordedCases = [];

function checkCase(name, sql, expected, opts = defaultOptions) {
  const result = formatTsql(sql, opts);
  assert.strictEqual(result, expected, `Failed case "${name}":\n${result}`);
  recordedCases.push({ name, sql, opts, result });
  console.log(`✓ ${name}`);
}

// --- Phase 1: Critical T-SQL Correctness & Tokenizer Fixes ---

checkCase(
  'Escaped double-quoted identifier "" preserved as single token',
  'select "col""name", "dbo"."my""table" from dbo.Users;',
  'SELECT\n    "col""name",\n    "dbo"."my""table"\nFROM dbo.Users;\n',
);

checkCase(
  'SQL Server 2025 || and ||= string concatenation operators',
  "select FirstName || ' ' || LastName from Users; set @s ||= '!';",
  "SELECT\n    FirstName || ' ' || LastName\nFROM Users;\n\n\nSET @s ||= '!';\n",
);

checkCase(
  'XML methods (.value, .query, .exist, .nodes, .modify) preserve exact casing and no space before (',
  "select xmlCol.value('(/a)[1]', 'int'), xmlCol.query('/a'), xmlCol.exist('/a') from Orders;",
  "SELECT\n    xmlCol.value('(/a)[1]', 'int'),\n    xmlCol.query('/a'),\n    xmlCol.exist('/a')\nFROM Orders;\n",
);

checkCase(
  'XML methods and CLR methods never bracketed when useBrackets: true',
  "select xmlCol.value('(/a)[1]', 'int'), hierarchyid::Parse('/1/') from Orders;",
  "SELECT\n    [xmlCol].value('(/a)[1]', 'int'),\n    HIERARCHYID::Parse('/1/')\nFROM [Orders];\n",
  { ...defaultOptions, useBrackets: true },
);

checkCase(
  'Schema-qualified UDF call has no space before ( while SQL keywords keep space',
  'select dbo.CalculateTax(Amount, Rate) from Orders where id in (1, 2);',
  'SELECT\n    dbo.CalculateTax(Amount, Rate)\nFROM Orders\nWHERE id IN (1, 2);\n',
);

checkCase(
  'Unary + / - attached to operands while binary + / - remain spaced',
  'select -1, +2, a - 1, dateadd(day, -7, getdate()) from t where x = -@y and z = -(@a + 1);',
  'SELECT\n    -1,\n    +2,\n    a - 1,\n    DATEADD(day, -7, GETDATE())\nFROM t\nWHERE x = -@y\n  AND z = -(@a + 1);\n',
);

checkCase(
  'BETWEEN ... AND ... and NOT BETWEEN ... AND ... keep paired AND on same line',
  "select id from Orders where CreatedAt between '2026-01-01' and '2026-12-31' and Amount not between 10 and 20 and Status = 1;",
  "SELECT\n    id\nFROM Orders\nWHERE CreatedAt BETWEEN '2026-01-01' AND '2026-12-31'\n  AND Amount NOT BETWEEN 10 AND 20\n  AND Status = 1;\n",
);

checkCase(
  'BETWEEN ... AND ... inside JOIN ON keeps paired AND on same line',
  'select * from a inner join b on a.id = b.id and b.dt between 1 and 5 and b.active = 1;',
  'SELECT\n    *\nFROM a\nINNER JOIN b\n    ON a.id = b.id\n    AND b.dt BETWEEN 1 AND 5\n    AND b.active = 1;\n',
);

checkCase(
  'Multi-dot numeric ranges 1..10 not merged into invalid number',
  'select 1..10, 12.34;',
  'SELECT\n    1..10,\n    12.34;\n',
);

checkCase(
  'GOTO label colon stays attached to label name',
  'goto Done; Done: select 1;',
  'GOTO Done;\n\n\nDone:\n\n\nSELECT\n    1;\n',
);

// --- Phase 3: Formatting Quality & New Configurable Capabilities ---

checkCase(
  'HAVING clause breaks AND/OR when breakOnKeywords: true',
  'select DeptId, count(*) from Emp group by DeptId having count(*) > 5 and sum(Salary) > 10000 or count(*) = 0;',
  'SELECT\n    DeptId,\n    COUNT(*)\nFROM Emp\nGROUP BY DeptId\nHAVING COUNT(*) > 5\n   AND SUM(Salary) > 10000\n    OR COUNT(*) = 0;\n',
);

checkCase(
  'Multi-column UPDATE ... SET formats each assignment on its own indented line',
  "update dbo.Users set FirstName = 'A', LastName = 'B', Active = 1 where Id = 1;",
  "UPDATE dbo.Users\nSET\n    FirstName = 'A',\n    LastName = 'B',\n    Active = 1\nWHERE Id = 1;\n",
);

checkCase(
  'Defensive leading ;WITH on CTE is preserved',
  ';with cte as (select 1 as a) select * from cte;',
  ';WITH cte AS (\n    SELECT\n        1 AS a\n)\nSELECT\n    *\nFROM cte;\n',
);

checkCase(
  'useTabs: true indents with tabs instead of spaces',
  'with cte as (select id, name from users) select id from cte;',
  'WITH cte AS (\n\tSELECT\n\t\tid,\n\t\tname\n\tFROM users\n)\nSELECT\n\tid\nFROM cte;\n',
  { ...defaultOptions, useTabs: true },
);

checkCase(
  'commaStyle: leading across SELECT, FROM, CREATE TABLE, VALUES, and UPDATE SET',
  [
    'select a, b, c from t1, t2;',
    'create table dbo.T (id int not null, name varchar(50) null);',
    "insert into dbo.T (id, name) values (1, 'A'), (2, 'B');",
    'update dbo.T set a = 1, b = 2 where id = 1;',
  ].join('\n'),
  [
    'SELECT',
    '    a',
    '    , b',
    '    , c',
    'FROM t1',
    '    , t2;',
    '',
    '',
    'CREATE TABLE dbo.T (',
    '    id INT NOT NULL',
    '    , name VARCHAR(50) NULL',
    ');',
    '',
    '',
    'INSERT INTO dbo.T (id, name)',
    'VALUES',
    "    (1, 'A')",
    "    , (2, 'B');",
    '',
    '',
    'UPDATE dbo.T',
    'SET',
    '    a = 1',
    '    , b = 2',
    'WHERE id = 1;',
    '',
  ].join('\n'),
  { ...defaultOptions, commaStyle: 'leading' },
);

checkCase(
  'caseStyle: multiline formats simple, searched, nested CASE in SELECT and UPDATE',
  [
    "select case status when 1 then 'Open' else 'Closed' end as s, case when x > 0 then case when y > 0 then 1 else 2 end else 0 end as n from t;",
    "update t set flag = case when a = 1 then 'Y' else 'N' end where id = 1;",
  ].join('\n'),
  [
    'SELECT',
    '    CASE status',
    "        WHEN 1 THEN 'Open'",
    "        ELSE 'Closed'",
    '    END AS s,',
    '    CASE',
    '        WHEN x > 0 THEN CASE',
    '            WHEN y > 0 THEN 1',
    '            ELSE 2',
    '        END',
    '        ELSE 0',
    '    END AS n',
    'FROM t;',
    '',
    '',
    'UPDATE t',
    'SET flag = CASE',
    "    WHEN a = 1 THEN 'Y'",
    "    ELSE 'N'",
    'END',
    'WHERE id = 1;',
    '',
  ].join('\n'),
  { ...defaultOptions, caseStyle: 'multiline' },
);

checkCase(
  'Ignore directives preserve top-level and block-comment raw sections verbatim',
  [
    'select 1;',
    '-- tsql-formatter-disable',
    'select   2,',
    '   3   from   t;',
    '-- tsql-formatter-enable',
    'select 4;',
    '/* tsql-formatter-disable */',
    'select   5   from   u;',
    '/* tsql-formatter-enable */',
  ].join('\n'),
  [
    'SELECT',
    '    1;',
    '',
    '-- tsql-formatter-disable',
    'select   2,',
    '   3   from   t;',
    '-- tsql-formatter-enable',
    '',
    'SELECT',
    '    4;',
    '',
    '/* tsql-formatter-disable */',
    'select   5   from   u;',
    '/* tsql-formatter-enable */',
    '',
  ].join('\n'),
);

checkCase(
  'Ignore directives indented inside BEGIN...END preserve indentation',
  'if @x = 1\nbegin\n    -- tsql-formatter-disable\n    select   2,   3   from   t;\n    -- tsql-formatter-enable\nend',
  'IF @x = 1\nBEGIN\n    -- tsql-formatter-disable\n    select   2,   3   from   t;\n    -- tsql-formatter-enable\nEND\n',
);

checkCase(
  'String literal containing disable directive text is not treated as directive',
  "select '-- tsql-formatter-disable' as msg;",
  "SELECT\n    '-- tsql-formatter-disable' AS msg;\n",
);

(async () => {
  // Verify idempotency and sync/async parity across all cases
  for (const c of recordedCases) {
    const secondPass = formatTsql(c.result, c.opts);
    assert.strictEqual(secondPass, c.result, `Idempotency failed for "${c.name}"`);

    const asyncResult = await formatTsqlAsync(c.sql, c.opts);
    assert.strictEqual(asyncResult, c.result, `Sync/Async mismatch for "${c.name}"`);
  }
  console.log(
    `✓ Idempotency & sync/async parity verified across all ${recordedCases.length} cases`,
  );

  // Large > 70KB SQL document exercising chunked tokenizeAsync & mergeMultiWordKeywordsAsync
  const largeChunk =
    "SELECT id, FirstName || ' ' || LastName, dbo.Calc(x, -1) FROM dbo.Users WHERE CreatedAt BETWEEN '2026-01-01' AND '2026-12-31' AND Active = 1;\n";
  const largeSql = largeChunk.repeat(600); // ~85 KB
  assert(largeSql.length > 70000, 'Expected > 70KB SQL input');
  const syncLarge = formatTsql(largeSql, defaultOptions);
  const asyncLarge = await formatTsqlAsync(largeSql, defaultOptions);
  assert.strictEqual(asyncLarge, syncLarge, 'Large > 70KB async result must match sync result');
  assert.strictEqual(
    formatTsql(syncLarge, defaultOptions),
    syncLarge,
    'Large > 70KB formatting must be idempotent',
  );
  console.log(`✓ Large > 70KB SQL (${largeSql.length} chars) sync/async parity and idempotency`);

  console.log('\nAll improvement tests passed successfully!');
})();
