# Clean T-SQL Formatter

A fast, reliable Visual Studio Code formatter for **Microsoft T-SQL (Transact-SQL)** — designed to turn messy scripts, stored procedures, and queries into clean, consistent, readable SQL without getting in your way.

## Quick Preview

**Before:**

```sql
select u.id, u.first_name || ' ' || u.last_name as full_name, dbo.CalcTax(o.total, -1) as tax, u.profile.value('(/p/tier)[1]', 'varchar(20)') as tier from dbo.users u inner join dbo.orders o on u.id = o.user_id and o.status = 'paid' where u.is_active = 1 and o.created_at between '2026-01-01' and '2026-12-31' order by u.id desc;
```

**After (`keywordCase: "upper"`):**

```sql
SELECT
    u.id,
    u.first_name || ' ' || u.last_name AS full_name,
    dbo.CalcTax(o.total, -1) AS tax,
    u.profile.value('(/p/tier)[1]', 'varchar(20)') AS tier
FROM dbo.users u
INNER JOIN dbo.orders o
    ON u.id = o.user_id
    AND o.status = 'paid'
WHERE u.is_active = 1
  AND o.created_at BETWEEN '2026-01-01' AND '2026-12-31'
ORDER BY u.id DESC;
```

---

## Contents

- [Install & Usage](#install--usage)
  - [Format a Document](#format-a-document)
  - [Format a Selection](#format-a-selection)
- [Features](#features)
- [Examples (Before & After)](#examples-before--after)
  - [1. `SELECT ... INTO` & `TOP (n) PERCENT WITH TIES`](#1-select--into--top-n-percent-with-ties)
  - [2. Multi-Row `INSERT ... VALUES` & Table Value Constructors](#2-multi-row-insert--values--table-value-constructors)
  - [3. Multi-Column `UPDATE ... SET`, `BETWEEN ... AND ...` & `HAVING`](#3-multi-column-update--set-between--and---having)
  - [4. DML Statements with `OUTPUT ... INTO`](#4-dml-statements-with-output--into)
  - [5. CTEs (`;WITH`), Subqueries & Table-Valued Functions](#5-ctes-with-subqueries--table-valued-functions)
  - [6. Table Variables & Cursors](#6-table-variables--cursors)
  - [7. `MERGE` Statements](#7-merge-statements)
  - [8. Leading Commas & Multi-Line `CASE`](#8-leading-commas--multi-line-case)
  - [9. Bracketed Identifiers](#9-bracketed-identifiers)
  - [10. Ignore Directives](#10-ignore-directives)
  - [11. Comment Formatting](#11-comment-formatting)
  - [12. DDL & Transactions](#12-ddl--transactions)
- [Settings](#settings)
- [What's New](#whats-new)
- [Troubleshooting & Feedback](#troubleshooting--feedback)
- [License](#license)

---

## Install & Usage

1. Open **Extensions** in Visual Studio Code (`Ctrl+Shift+X` on Windows/Linux, `Cmd+Shift+X` on macOS).
2. Search for **Clean T-SQL Formatter** (`JMatos1221.clean-tsql-formatter`).
3. Click **Install**.

The extension activates automatically on SQL files, untitled SQL tabs, SQL notebook cells, virtual workspaces, and diff editors.

### Format a Document

Open any `.sql` file, right-click in the editor, and choose **Format Document** (`Shift+Alt+F` on Windows/Linux, `Shift+Option+F` on macOS).

To make Clean T-SQL Formatter your default SQL formatter and format automatically on save, add this to your VS Code `settings.json`:

```json
"[sql]": {
  "editor.defaultFormatter": "JMatos1221.clean-tsql-formatter",
  "editor.formatOnSave": true
}
```

### Format a Selection

Select one or more T-SQL statements, right-click, and choose **Format Selection** (`Ctrl+K Ctrl+F` / `Cmd+K Cmd+F`). Selection formatting preserves your existing indentation level and leaves the rest of the file untouched.

---

## Features

- **Comprehensive T-SQL Coverage**:
  - **Queries & Joins**: `SELECT`, `SELECT ... INTO`, `TOP (n) [PERCENT] [WITH TIES]`, `INNER` / `LEFT` / `RIGHT` / `FULL` / `CROSS JOIN`, `CROSS APPLY` / `OUTER APPLY`, derived `(VALUES ...)` tables, `PIVOT` / `UNPIVOT`, `TABLESAMPLE`, `GROUP BY`, `HAVING`, `ORDER BY`, `OFFSET ... FETCH`, `WINDOW`, `OPTION`, and `FOR XML` / `FOR JSON` / `FOR BROWSE`.
  - **DML & CTEs**: `INSERT ... VALUES` (with clean multi-row alignment), `INSERT ... SELECT`, `INSERT ... EXEC`, single-line or multi-line `UPDATE ... SET`, `DELETE`, `OUTPUT ... INTO`, `MERGE` (`WHEN MATCHED`, `WHEN NOT MATCHED [BY TARGET|BY SOURCE]`), and CTEs (`WITH ... AS`, including defensive `;WITH` and explicit column lists).
  - **DDL & Control Flow**: `CREATE TABLE`, `CREATE OR ALTER PROCEDURE / VIEW / FUNCTION`, `DROP ... IF EXISTS`, `ALTER TABLE`, `CREATE INDEX`, `IF ... ELSE`, `WHILE`, `BEGIN ... END`, `BEGIN TRY ... END CATCH`, transactions (`BEGIN TRAN`, `SAVE TRAN`, `COMMIT WORK`), `DECLARE cur CURSOR`, `DECLARE @tbl TABLE`, `GOTO` labels, and `GO` batches.
- **SQL Server 2022 & 2025 Ready**: Supports `VECTOR(n)`, `VECTOR_DISTANCE`, `VECTOR_NORM`, `||` / `||=` concatenation operators, `APPROX_PERCENTILE_CONT`, `APPROX_PERCENTILE_DISC`, `GREATEST`, `LEAST`, `DATETRUNC`, `DATE_BUCKET`, `GENERATE_SERIES`, and `JSON_PATH_EXISTS`.
- **Safe with Real-World T-SQL Syntax**:
  - Preserves exact casing on case-sensitive XML methods (`.value()`, `.query()`, `.exist()`, `.nodes()`, `.modify()`) and `::` CLR methods (such as `HIERARCHYID::Parse()`).
  - Keeps unary signs attached (`-1`, `-@var`), `BETWEEN ... AND ...` inline, schema-qualified UDF calls compact (`dbo.CalcTax(...)`), escaped identifiers intact (`[Table]]Name]`, `"Col""Name"`), Unicode identifiers (`código`, `preço`), nested block comments (`/* ... /* ... */ ... */`), hex literals (`0x...`), and scientific notation (`1e5`).
- **Flexible Code Style**: Configure keyword and identifier casing, spaces or tabs (`useTabs`, or inherit editor settings), trailing or leading commas (`commaStyle`), inline or multi-line `CASE` (`caseStyle`), optional `[brackets]` (never applied to `@variables`, `#temp` tables, XML methods, or `::` methods), line wrapping, and statement spacing.
- **Ignore Directives**: Wrap custom-aligned SQL in `-- tsql-formatter-disable` / `-- tsql-formatter-enable` (or `/* tsql-formatter-disable */` / `/* tsql-formatter-enable */`) to keep it verbatim.
- **Clean Comment Rules**: Places `--` and `/* ... */` comments on dedicated lines directly above the code they describe, with a blank line before each comment block and no stray blank line after it.
- **Non-Blocking & Editor-Friendly**: Formats large SQL scripts asynchronously with cancellation support, skips unnecessary edits on already-formatted `CRLF` and `LF` files, and works on VS Code **1.85+**.

---

## Examples (Before & After)

All examples below use default settings with `tsqlFormatter.keywordCase: "upper"` unless noted otherwise.

### 1. `SELECT ... INTO` & `TOP (n) PERCENT WITH TIES`

**Before:**

```sql
select top (10) percent with ties id, name, score into #TopStudents from dbo.Students where active = 1 order by score desc;
```

**After:**

```sql
SELECT TOP (10) PERCENT WITH TIES
    id,
    name,
    score
INTO #TopStudents
FROM dbo.Students
WHERE active = 1
ORDER BY score DESC;
```

---

### 2. Multi-Row `INSERT ... VALUES` & Table Value Constructors

**Before:**

```sql
insert into dbo.Users (id, username, email) values (1, 'alice', 'alice@example.com'), (2, 'bob', 'bob@example.com'), (3, 'charlie', 'charlie@example.com');
```

**After:**

```sql
INSERT INTO dbo.Users (id, username, email)
VALUES
    (1, 'alice', 'alice@example.com'),
    (2, 'bob', 'bob@example.com'),
    (3, 'charlie', 'charlie@example.com');
```

**Before (derived table constructor):**

```sql
select * from (values (1, 'A'), (2, 'B')) as t(id, code);
```

**After:**

```sql
SELECT
    *
FROM (
    VALUES
        (1, 'A'),
        (2, 'B')
) AS t(id, code);
```

---

### 3. Multi-Column `UPDATE ... SET`, `BETWEEN ... AND ...` & `HAVING`

**Before:**

```sql
update dbo.Orders set Status = 'Archived', UpdatedAt = sysutcdatetime() where CreatedAt between '2025-01-01' and '2025-12-31' and TotalAmount > 0;
select CustomerId, count(*) as OrderCount from dbo.Orders group by CustomerId having count(*) > 5 and sum(TotalAmount) > 1000;
```

**After:**

```sql
UPDATE dbo.Orders
SET
    Status = 'Archived',
    UpdatedAt = SYSUTCDATETIME()
WHERE CreatedAt BETWEEN '2025-01-01' AND '2025-12-31'
  AND TotalAmount > 0;


SELECT
    CustomerId,
    COUNT(*) AS OrderCount
FROM dbo.Orders
GROUP BY CustomerId
HAVING COUNT(*) > 5
   AND SUM(TotalAmount) > 1000;
```

---

### 4. DML Statements with `OUTPUT ... INTO`

**Before:**

```sql
update top (5) dbo.Users set status = 'inactive' output inserted.id, deleted.status, inserted.status into @StatusAudit where last_login < dateadd(year, -1, getdate());
```

**After:**

```sql
UPDATE TOP (5) dbo.Users
SET status = 'inactive'
OUTPUT inserted.id, deleted.status, inserted.status INTO @StatusAudit
WHERE last_login < DATEADD(year, -1, GETDATE());
```

---

### 5. CTEs (`;WITH`), Subqueries & Table-Valued Functions

**Before:**

```sql
;with ActiveUsers (user_id, email, tags) as (select user_id, email, tags from dbo.users where status = 'ACTIVE') select u.user_id, u.email, s.value as tag from ActiveUsers as u cross apply string_split(u.tags, ',') as s where u.user_id in (select user_id from dbo.orders where total_amount > 100);
```

**After:**

```sql
;WITH ActiveUsers (user_id, email, tags) AS (
    SELECT
        user_id,
        email,
        tags
    FROM dbo.users
    WHERE status = 'ACTIVE'
)
SELECT
    u.user_id,
    u.email,
    s.value AS tag
FROM ActiveUsers AS u
CROSS APPLY STRING_SPLIT(u.tags, ',') AS s
WHERE u.user_id IN (
    SELECT
        user_id
    FROM dbo.orders
    WHERE total_amount > 100
);
```

---

### 6. Table Variables & Cursors

**Before:**

```sql
declare @TempUsers table (id int not null, name varchar(50) null, created_at datetime2(7) not null);
declare user_cursor cursor for select id, name from dbo.Users;
```

**After:**

```sql
DECLARE @TempUsers TABLE (
    id INT NOT NULL,
    name VARCHAR(50) NULL,
    created_at DATETIME2(7) NOT NULL
);
DECLARE user_cursor CURSOR FOR
SELECT
    id,
    name
FROM dbo.Users;
```

---

### 7. `MERGE` Statements

**Before:**

```sql
merge into dbo.TargetTable as target using dbo.SourceTable as source on target.ID = source.ID when matched and source.Val <> target.Val then update set target.Val = source.Val, target.Updated = getdate() when not matched by target then insert (ID, Val) values (source.ID, source.Val) when not matched by source then delete output $action, inserted.*, deleted.*;
```

**After:**

```sql
MERGE INTO dbo.TargetTable AS target
USING dbo.SourceTable AS source
    ON target.ID = source.ID
WHEN MATCHED AND source.Val <> target.Val THEN
    UPDATE SET target.Val = source.Val, target.Updated = GETDATE()
WHEN NOT MATCHED BY TARGET THEN
    INSERT (ID, Val)
    VALUES (source.ID, source.Val)
WHEN NOT MATCHED BY SOURCE THEN
    DELETE
OUTPUT $action, inserted.*, deleted.*;
```

---

### 8. Leading Commas & Multi-Line `CASE`

**Before:**

```sql
select id, case status when 1 then 'Active' when 2 then 'Pending' else 'Inactive' end as status_label, email from dbo.Users where is_deleted = 0;
```

**After (`commaStyle: "leading"`, `caseStyle: "multiline"`):**

```sql
SELECT
    id
    , CASE status
        WHEN 1 THEN 'Active'
        WHEN 2 THEN 'Pending'
        ELSE 'Inactive'
    END AS status_label
    , email
FROM dbo.Users
WHERE is_deleted = 0;
```

---

### 9. Bracketed Identifiers

**Before:**

```sql
select id, @var, #temp from dbo.Users where active = 1;
```

**After (`useBrackets: true`):**

```sql
SELECT
    [id],
    @var,
    #temp
FROM [dbo].[Users]
WHERE [active] = 1;
```

---

### 10. Ignore Directives

**Before:**

```sql
select id, name from dbo.Users where active = 1;
-- tsql-formatter-disable
SELECT   id,    name,    email
FROM     dbo.CustomAlignedMatrix;
-- tsql-formatter-enable
select count(*) from dbo.Orders;
```

**After:**

```sql
SELECT
    id,
    name
FROM dbo.Users
WHERE active = 1;

-- tsql-formatter-disable
SELECT   id,    name,    email
FROM     dbo.CustomAlignedMatrix;
-- tsql-formatter-enable

SELECT
    COUNT(*)
FROM dbo.Orders;
```

---

### 11. Comment Formatting

Single-line (`--`) and block (`/* ... */`) comments are placed on their own lines with a blank line before each comment run (or block comment) and no blank line between a comment and the code it describes.

**Before:**

```sql
select 1;
-- first comment
-- second comment
select id,
-- comment before column
name from users;
/* block comment */
select 2;
```

**After:**

```sql
SELECT
    1;

-- first comment
-- second comment
SELECT
    id,

    -- comment before column
    name
FROM users;

/* block comment */
SELECT
    2;
```

---

### 12. DDL & Transactions

**Before (tables & indexes):**

```sql
create table dbo.Orders (OrderID int identity(1, 1) not null, CustomerID int not null, TotalAmount decimal(18, 2) not null, constraint PK_Orders primary key clustered (OrderID asc));
create index IX_Orders_Cust on dbo.Orders (CustomerID asc) with (data_compression = page);
```

**After:**

```sql
CREATE TABLE dbo.Orders (
    OrderID INT IDENTITY(1, 1) NOT NULL,
    CustomerID INT NOT NULL,
    TotalAmount DECIMAL(18, 2) NOT NULL,
    CONSTRAINT PK_Orders PRIMARY KEY CLUSTERED (OrderID ASC)
);


CREATE INDEX IX_Orders_Cust ON dbo.Orders (CustomerID ASC) WITH (DATA_COMPRESSION = PAGE);
```

**Before (transactions & control flow):**

```sql
begin tran;
save tran SavePoint1;
if exists (select 1 from dbo.Users where active = 0)
begin
    delete from dbo.Users where active = 0;
end
commit work;
```

**After:**

```sql
BEGIN TRAN;


SAVE TRAN SavePoint1;


IF EXISTS (
    SELECT
        1
    FROM dbo.Users
    WHERE active = 0
)
BEGIN
    DELETE FROM dbo.Users
    WHERE active = 0;
END


COMMIT WORK;
```

---

## Settings

Open VS Code Settings (`Ctrl+,` / `Cmd+,`) and search for `tsqlFormatter`:

| Setting                               | Type      | Default      | Description                                                                                                                           |
| :------------------------------------ | :-------- | :----------- | :------------------------------------------------------------------------------------------------------------------------------------ |
| `tsqlFormatter.keywordCase`           | `string`  | `"preserve"` | Keyword casing mode (`"upper"`, `"lower"`, or `"preserve"`).                                                                          |
| `tsqlFormatter.identifierCase`        | `string`  | `"preserve"` | Identifier casing mode for database/schema/table/column names (`"upper"`, `"lower"`, or `"preserve"`).                                |
| `tsqlFormatter.indentSize`            | `number`  | `4`          | Spaces per indentation level (`1`–`8`). Inherits VS Code's editor `tabSize` when not explicitly set.                                  |
| `tsqlFormatter.useTabs`               | `boolean` | `false`      | Use tabs instead of spaces for indentation. Inherits VS Code's `editor.insertSpaces` when not explicitly set.                         |
| `tsqlFormatter.useBrackets`           | `boolean` | `false`      | Wrap identifiers in square brackets (`[TableName]`). Never brackets variables (`@var`, `@@sysvar`), `#temp` tables, or XML/CLR calls. |
| `tsqlFormatter.breakOnKeywords`       | `boolean` | `true`       | Break onto new lines for `WHERE`, `HAVING`, `JOIN`, and compound `AND` / `OR` conditions.                                             |
| `tsqlFormatter.commaStyle`            | `string`  | `"trailing"` | Place commas at the end of lines (`"trailing"`) or at the start of continuation lines (`"leading"`).                                  |
| `tsqlFormatter.caseStyle`             | `string`  | `"inline"`   | Format `CASE` expressions `"inline"` or across multiple indented lines (`"multiline"`).                                               |
| `tsqlFormatter.useMaxLineLength`      | `boolean` | `true`       | Wrap lines that exceed `maxLineLength` onto a continuation line.                                                                      |
| `tsqlFormatter.maxLineLength`         | `number`  | `100`        | Maximum line length before wrapping (minimum `20`).                                                                                   |
| `tsqlFormatter.linesBetweenQueries`   | `number`  | `2`          | Empty lines between top-level SQL statements.                                                                                         |
| `tsqlFormatter.linesBetweenVariables` | `number`  | `0`          | Empty lines between consecutive `DECLARE` or `SET @var = ...` statements.                                                             |

Example `.vscode/settings.json`:

```json
{
  "tsqlFormatter.keywordCase": "upper",
  "tsqlFormatter.identifierCase": "preserve",
  "tsqlFormatter.indentSize": 4,
  "tsqlFormatter.useTabs": false,
  "tsqlFormatter.commaStyle": "trailing",
  "tsqlFormatter.caseStyle": "inline",
  "tsqlFormatter.useBrackets": false,
  "tsqlFormatter.breakOnKeywords": true,
  "tsqlFormatter.linesBetweenQueries": 2,
  "tsqlFormatter.linesBetweenVariables": 0
}
```

---

## What's New

- **T-SQL Correctness Fixes**: Preserves case-sensitive XML methods (`.value()`, `.query()`, `.exist()`, `.nodes()`, `.modify()`), `::` CLR methods, SQL Server 2025 `||` and `||=` concatenation operators, escaped `"col""name"` identifiers, unary `+`/`-` signs, `BETWEEN ... AND ...` conditions, schema-qualified UDF calls, `1..10` ranges, and `GOTO` labels.
- **New Style Options**: Added `useTabs`, `commaStyle` (`"trailing"` / `"leading"`), `caseStyle` (`"inline"` / `"multiline"`), multi-line `UPDATE ... SET`, `HAVING` `AND`/`OR` line breaking, defensive `;WITH` preservation, and `-- tsql-formatter-disable` / `-- tsql-formatter-enable` ignore directives.
- **Better VS Code Integration**: Properly skips edits on already-formatted `CRLF` files, preserves indentation and trailing newlines during **Format Selection**, inherits editor `tabSize` and `insertSpaces` when unset, activates across all SQL editors (including notebooks and virtual workspaces), and supports VS Code **1.85+**.

---

## Troubleshooting & Feedback

- **Undo**: Press `Ctrl+Z` / `Cmd+Z` to revert any formatting change.
- **Output Logs**: If formatting fails or behaves unexpectedly, open **Output** → **TSQL Formatter** in VS Code for details.
- **Issues & Feature Requests**: Report bugs or suggest improvements on [GitHub Issues](https://github.com/JMatos1221/tsql-formatter/issues).

---

## License

[MIT License](https://github.com/JMatos1221/tsql-formatter/blob/main/LICENSE)
