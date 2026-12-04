#!/usr/bin/env python3
"""Find the statements in a migration that alter or destroy existing schema or data.

Used by scripts/ci/migration-roundtrip.sh (additive-only mode, RA-8757).
Usage: sql_find_destructive.py <migration.sql>   |   --selftest
Prints one `<line>:<text of that line>` for every line on which a destructive
statement STARTS; no output means nothing matched. Exit 0 on success, 2 on a
read error (the caller turns that into exit 5, never a clean result).

What the pattern reads: the migration with COMMENTS blanked and everything
else kept, string literals included (sql_ident.blank_noncode, keep_literals).
Codex review found that blanking literals hid SQL that runs: `EXECUTE 'DROP
TABLE ...'`, `DO '...'`, a function body written as '...'. A literal can be
code, so it is read. The cost is a false red on a destructive phrase inside a
data string or a COMMENT ON text, which DESTRUCTIVE_APPROVED.md covers.

Why this is not the per-line `grep -E` it replaces (Codex review): grep matched
one line at a time, so `DROP` on one line and `TABLE "Job"` on the next matched
nothing. Postgres treats a line break as any other whitespace. Here the whole
text is matched at once and `\\s` includes the line break.

Names and spacing (Codex review, class quoted-identifier-boundary): the
pattern used to guess where a name starts and ends, and missed valid Postgres
-- a `;` inside a quoted column name ended the type-change bound, `"1"` and a
non-ASCII bare name did not count as a name, and `DROP"x"` has no space. A
keyword now meets the next token at whitespace or at a double quote, a quoted
name is stepped over as one unit, and a name starts with a quote, a Unicode
letter or underscore, or a backslash (an escaped quote in an E'' string).
These change how a statement is recognised, not which statements are.

The pattern is the same set of statements the grep looked for -- not widened:
  DROP [TABLE|COLUMN|CONSTRAINT|INDEX|TYPE|SCHEMA|SEQUENCE|VIEW|TRIGGER|FUNCTION]
       [IF EXISTS] <name>   (the keyword is optional: `DROP "col"` drops a column,
                             and DROP NOT NULL / DROP DEFAULT / DROP POLICY match)
  RENAME TO, RENAME COLUMN
  ALTER COLUMN ... TYPE     (bounded by the statement's `;`, so a later
                             CREATE TYPE cannot complete it; a lookahead, so
                             the match does not swallow a DROP between them and
                             every destructive line still gets its own report)
  SET NOT NULL, TRUNCATE, DELETE FROM

A separate rule, not part of that pattern: DYNAMIC SQL. `EXECUTE <expression>`
runs a string built at run time (`'DR' || 'OP ...'`, format(), a variable),
which no pattern can read, so it is reported as "dynamic SQL, cannot be judged"
and needs the same reviewed exception. Not dynamic, and not reported: a
trigger's `EXECUTE FUNCTION` / `EXECUTE PROCEDURE`, and `GRANT` / `REVOKE
EXECUTE ON`.

NAMED LIMITS -- shapes the pattern does not match, kept because the brief
forbids widening it (an owner decision, RA-8757). Each is a selftest case
below, so a change to any of them is deliberate:
  UPDATE                                   a backfill is normal
  ALTER TABLE t RENAME "col" TO "x"        Postgres allows RENAME without COLUMN
  ALTER TABLE t ALTER "col" TYPE int       and ALTER without COLUMN
  RENAME CONSTRAINT, ALTER TYPE ... RENAME VALUE
  DISABLE ROW LEVEL SECURITY               found by Codex review; owner decision
  SQL run another way than EXECUTE         dblink_exec(), query_to_xml() and the
                                           like take a string too; a literal
                                           argument is read, a built one is not
  escape sequences in E'' and U&''         `\\x44ROP` spells DROP at run time;
                                           escapes are not decoded
  deliberate obfuscation in general        a text check cannot hold against an
                                           author set on hiding a statement; the
                                           pull request's human review is the
                                           control, as it is for who typed
                                           Approved-by
"""

import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from sql_ident import blank_noncode  # noqa: E402

# Where a keyword may meet the next token. Postgres needs no space before a
# quoted name (`DROP"x"`, `COLUMN"a"TYPE`), so the boundary is whitespace OR
# the position right before (or right after) a double quote.
_GAP = r'(?:\s+|(?="))'
_TYPE_BEFORE = r'(?:\s|(?<="))'
# A whole quoted name, `""` included, stepped over as ONE unit so a `;` inside
# it cannot end the statement early.
_QUOTED = r'"(?:[^"]|"")*"'
# The first character of a name: a double quote (any quoted name, even one
# starting with a digit), a Unicode letter or underscore (a bare name), or a
# backslash (an escaped quote inside an E'' string that runs).
_NAME_START = r'(?:["\\]|[^\W\d])'

DESTRUCTIVE = re.compile(
    r"DROP" + _GAP + r"(?:(?:TABLE|COLUMN|CONSTRAINT|INDEX|TYPE|SCHEMA|SEQUENCE|VIEW|TRIGGER|FUNCTION)" + _GAP + r")?"
    r"(?:IF\s+EXISTS" + _GAP + r")?" + _NAME_START
    + r"|RENAME\s+(?:TO|COLUMN)"
    r"|ALTER\s+COLUMN(?=(?:" + _QUOTED + r'|[^;"])*?' + _TYPE_BEFORE + r'TYPE(?:\s|"))'
    r"|SET\s+NOT\s+NULL"
    r"|TRUNCATE"
    r"|DELETE\s+FROM",
    re.I,
)

DYNAMIC = re.compile(r"\bEXECUTE\b(?!\s+(?:FUNCTION|PROCEDURE|ON)\b)", re.I)
DYNAMIC_LABEL = "[dynamic SQL, cannot be judged] "


def find(sql: str):
    """[(line number, text)] for each line a destructive or dynamic match starts on.

    `sql` is the RAW migration text; comments are blanked here, literals kept.
    """
    src = blank_noncode(sql, keep_literals=True)
    lines = src.split("\n")
    starts = {}
    for match in DESTRUCTIVE.finditer(src):
        starts.setdefault(src.count("\n", 0, match.start()) + 1, "")
    for match in DYNAMIC.finditer(src):
        n = src.count("\n", 0, match.start()) + 1
        if n not in starts:
            starts[n] = DYNAMIC_LABEL
    return [(n, starts[n] + lines[n - 1]) for n in sorted(starts)]


# (name, sql, the line numbers that must be reported)
SELFTEST_CASES = [
    ("drop table on one line", 'DROP TABLE "Job";', [1]),
    ("drop table split after DROP", 'SELECT 1;\nDROP\n  TABLE "Job";', [2]),
    ("bare DROP of a column, split", 'ALTER TABLE "Job" DROP\n"notes";', [1]),
    ("drop index if exists, split everywhere", "DROP\nINDEX\nIF\nEXISTS\nfoo;", [1]),
    ("rename column, split", 'ALTER TABLE "Job" RENAME\nCOLUMN a TO b;', [1]),
    ("rename to, split", 'ALTER TABLE "Job" RENAME\n\tTO "Old";', [1]),
    ("column type change, TYPE on the next line", 'ALTER TABLE "Job" ALTER COLUMN "notes"\nTYPE VARCHAR(10);', [1]),
    ("column type change, type name on the next line", 'ALTER TABLE "Job" ALTER COLUMN "notes" TYPE\nVARCHAR(10);', [1]),
    ("set data type", 'ALTER TABLE "Job" ALTER COLUMN "n" SET DATA TYPE int;', [1]),
    ("set not null, split", 'ALTER TABLE "Job" ALTER COLUMN "n" SET\nNOT\nNULL;', [1]),
    ("drop not null", 'ALTER TABLE "Job" ALTER COLUMN "n" DROP NOT NULL;', [1]),
    ("delete from, split", "DELETE\nFROM \"Job\";", [1]),
    ("truncate", 'TRUNCATE "Job";', [1]),
    ("two statements on two lines: both reported", 'DROP TABLE a;\nDROP TABLE b;', [1, 2]),
    ("two hits on one line: reported once", 'DROP TABLE a; DROP TABLE b;', [1]),
    ("create table is additive", 'CREATE TABLE "T" ("id" TEXT NOT NULL);', []),
    ("add column is additive", 'ALTER TABLE "Job" ADD COLUMN "c" TEXT;', []),
    ("set default then a later CREATE TYPE is not a type change",
     'ALTER TABLE "Job" ALTER COLUMN "n" SET DEFAULT \'x\';\nCREATE TYPE "Mood" AS ENUM (\'ok\');', []),
    ("type change after a DROP in one statement: every line reported",
     'ALTER TABLE "J" ALTER COLUMN a SET DEFAULT 1,\nDROP COLUMN b,\nALTER COLUMN c TYPE int;', [1, 2, 3]),
    ("named limit: UPDATE is not matched", 'UPDATE "Job" SET "n" = 1;', []),
    ("named limit: RENAME without COLUMN is not matched", 'ALTER TABLE "Job" RENAME "notes" TO "x";', []),
    ("named limit: ALTER without COLUMN ... TYPE is not matched", 'ALTER TABLE "Job" ALTER "notes" TYPE INT;', []),
    ("named limit: RENAME CONSTRAINT is not matched", 'ALTER TABLE "Job" RENAME CONSTRAINT "a" TO "b";', []),
    ("named limit: ALTER TYPE RENAME VALUE is not matched", "ALTER TYPE \"Mood\" RENAME VALUE 'a' TO 'b';", []),
    ("blanked text is not matched", "                ;", []),
    ("a DROP in a line comment is not matched", '-- DROP TABLE "Job"\nSELECT 1;', []),
    ("a DROP in a block comment is not matched", '/* DROP TABLE "Job" */ SELECT 1;', []),
    ("EXECUTE of a literal: the DROP inside is read", "DO $$ BEGIN EXECUTE 'DROP TABLE \"Job\"'; END $$;", [1]),
    ("DO with a single-quoted body: read", "DO 'BEGIN\nDROP TABLE \"Job\"; END';", [2]),
    ("function body as a literal: read",
     "CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS 'BEGIN DROP TABLE \"Job\"; END';", [1]),
    ("a literal inside a dollar body is read too",
     "DO $$ BEGIN PERFORM dblink_exec('DROP TABLE \"Job\"'); END $$;", [1]),
    ("EXECUTE of a built string: dynamic", "DO $$ BEGIN\nEXECUTE 'DR' || 'OP TABLE x';\nEND $$;", [2]),
    ("EXECUTE format(): dynamic", "DO $$ BEGIN EXECUTE format('%s', v); END $$;", [1]),
    ("trigger EXECUTE FUNCTION is not dynamic",
     'CREATE TRIGGER t BEFORE INSERT ON "Job" FOR EACH ROW EXECUTE FUNCTION f();', []),
    ("trigger EXECUTE PROCEDURE is not dynamic",
     'CREATE TRIGGER t BEFORE INSERT ON "Job" FOR EACH ROW\nEXECUTE\nPROCEDURE f();', []),
    ("GRANT EXECUTE ON is not dynamic", "GRANT EXECUTE ON FUNCTION f() TO authenticated;", []),
    ("REVOKE EXECUTE ON is not dynamic", "REVOKE EXECUTE ON FUNCTION f() FROM anon;", []),
    ("named limit: DISABLE ROW LEVEL SECURITY is not matched", 'ALTER TABLE "Job" DISABLE ROW LEVEL SECURITY;', []),
    ("a semicolon inside a quoted column name does not end the type change",
     'ALTER TABLE "Job" ALTER COLUMN "note;old" TYPE VARCHAR(12);', [1]),
    ("a quoted name starting with a digit", 'ALTER TABLE "Job" DROP "1";', [1]),
    ("a non-ASCII bare name", 'ALTER TABLE "Job" DROP été;', [1]),
    ("no space before a quoted name", 'ALTER TABLE "Job" DROP"notes";', [1]),
    ("no spaces around quoted names in a type change", 'ALTER TABLE "Job" ALTER COLUMN"a"TYPE"Mood";', [1]),
    ("an escaped quote inside an E'' string that runs", "DO E'BEGIN DROP TABLE \\\"Job\\\"; END';", [1]),
    ("named limit: an escape sequence spelling a keyword is not decoded",
     "DO E'BEGIN \\x44ROP TABLE x; END';", []),
]


def selftest() -> int:
    failures = 0
    for name, sql, want in SELFTEST_CASES:
        got = [n for n, _ in find(sql)]
        if got != want:
            failures += 1
            print("sql_find_destructive selftest FAILED: %s (lines %s, expected %s)" % (name, got, want))
    if failures:
        print("sql_find_destructive: %d of %d selftest cases FAILED" % (failures, len(SELFTEST_CASES)))
        return 1
    print("sql_find_destructive selftest: %d cases pass" % len(SELFTEST_CASES))
    return 0


def main(argv) -> int:
    if len(argv) != 1:
        sys.stderr.write("usage: sql_find_destructive.py <migration.sql> | --selftest\n")
        return 2
    try:
        src = open(argv[0], encoding="utf8").read()
    except (OSError, UnicodeDecodeError) as exc:
        sys.stderr.write("sql_find_destructive: cannot read %s: %s\n" % (argv[0], exc))
        return 2
    for n, text in find(src):
        sys.stdout.write("%d:%s\n" % (n, text))
    return 0


if __name__ == "__main__":
    raise SystemExit(selftest() if "--selftest" in sys.argv else main(sys.argv[1:]))
