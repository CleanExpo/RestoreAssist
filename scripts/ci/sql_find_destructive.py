#!/usr/bin/env python3
"""Find the statements in a migration that alter or destroy existing schema or data.

Used by scripts/ci/migration-roundtrip.sh (additive-only mode, RA-8757). Reads
SQL that scripts/ci/sql_blank_nonexecutable.py has already blanked (comments,
string literals and exempted DROP POLICY statements replaced by spaces, line
numbers kept) on stdin, and prints one `<line>:<text of that line>` for every
line on which a destructive statement STARTS. No output means nothing matched.
Exit 0 on success; 2 on a read error. `--selftest` proves the pattern first.

Why this is not the per-line `grep -E` it replaces (RA-8757, Codex review):
grep matches one line at a time, so a statement with a line break inside its
keyword phrase -- `DROP` on one line, `TABLE "Job"` on the next, or
`ALTER COLUMN "x"` then `TYPE int` -- matched nothing and the check passed a
table drop. Postgres treats a line break as any other whitespace. Here the
whole text is matched at once and `\\s` includes the line break.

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
NAMED LIMITS -- shapes the pattern does not match, kept because the brief
forbids widening it (an owner decision, RA-8757). Each is a selftest case
below, so a change to any of them is deliberate:
  UPDATE                                   a backfill is normal
  ALTER TABLE t RENAME "col" TO "x"        Postgres allows RENAME without COLUMN
  ALTER TABLE t ALTER "col" TYPE int       and ALTER without COLUMN
  RENAME CONSTRAINT, ALTER TYPE ... RENAME VALUE
"""

import re
import sys

DESTRUCTIVE = re.compile(
    r"DROP\s+(?:TABLE|COLUMN|CONSTRAINT|INDEX|TYPE|SCHEMA|SEQUENCE|VIEW|TRIGGER|FUNCTION)?\s*"
    r"(?:IF\s+EXISTS\s+)?\"?[A-Za-z_]"
    r"|RENAME\s+(?:TO|COLUMN)"
    r"|ALTER\s+COLUMN\s+(?=[^;]*?\sTYPE\s)"
    r"|SET\s+NOT\s+NULL"
    r"|TRUNCATE"
    r"|DELETE\s+FROM",
    re.I,
)


def find(src: str):
    """[(line number, text of that line)] for each line a destructive match starts on."""
    lines = src.split("\n")
    hits = []
    seen = set()
    for match in DESTRUCTIVE.finditer(src):
        n = src.count("\n", 0, match.start()) + 1
        if n not in seen:
            seen.add(n)
            hits.append((n, lines[n - 1]))
    return hits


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


def main() -> int:
    try:
        src = sys.stdin.read()
    except (OSError, UnicodeDecodeError) as exc:
        sys.stderr.write("sql_find_destructive: cannot read stdin: %s\n" % exc)
        return 2
    for n, text in find(src):
        sys.stdout.write("%d:%s\n" % (n, text))
    return 0


if __name__ == "__main__":
    raise SystemExit(selftest() if "--selftest" in sys.argv else main())
