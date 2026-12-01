#!/usr/bin/env python3
"""List the tables this branch really creates, folded as Postgres folds them.

Used by scripts/ci/migration-roundtrip.sh (additive-only mode) to build the set
of tables the DROP POLICY exemption is scoped to: a branch may drop and
re-create policies on a table it creates itself, never on a table that already
existed.

Usage: sql_list_tables.py --base-dir <dir> <new migration.sql> ...
  --base-dir  the prisma/migrations folder AS IT IS AT THE MERGE BASE (an
              export of that tree, not the working tree: a PR can edit an old
              migration). Required.
Emits one folded name per line; nothing at all when the exemption is off.

Why this is not the `grep | sed | tr -d '"'` it replaces: stripping the quotes
throws away the one bit of information that decides the name. Postgres folds an
UNQUOTED identifier to lower case and preserves a quoted one, so
`CREATE TABLE "AiRunnerFlag"` is AiRunnerFlag while `CREATE TABLE MyTable` is
mytable. Grammar and fold are shared in sql_ident.py, one copy.

Comments and string literals are blanked first, so a CREATE TABLE mentioned in a
comment does not silently widen the exemption to a table the branch does not
actually create.

RA-8757. The exemption used to decide "new" from the branch's own CREATE text,
by bare name, and Codex review and the advisor review found four ways a live
table passed as new: CREATE TABLE IF NOT EXISTS "Job" (a no-op on a live
database); CREATE TABLE "s"."Job" (another schema, same bare name); a quoted
name holding a line break ("x<newline>Job" printed as two names, one of them
Job); and SET search_path, which moves where an unqualified name points. The
rule that closes that kind, rather than each instance:

  A name counts as new only if
    - it comes from a plain CREATE TABLE (not IF NOT EXISTS) in a new
      migration, unqualified or in public, and
    - no migration at the merge base creates a table of that name in ANY form
      or schema, and
    - it holds no line break, and
    - no new migration mentions search_path at all (otherwise nothing counts).
  The DROP POLICY side (sql_blank_nonexecutable.py) only exempts a target that
  is unqualified or in public.

Every rule fails closed: a genuinely new table that misses one has its DROP
POLICY reported, and DESTRUCTIVE_APPROVED.md covers that.
"""

import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from sql_ident import CREATE_TABLE, blank_noncode, fold, in_public  # noqa: E402

IF_NOT_EXISTS = re.compile(r"CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s", re.I)
SEARCH_PATH = re.compile(r"search_path", re.I)


def read_raw(path):
    # Exit non-zero rather than emitting a short list. A partial BASE list
    # would WIDEN the exemption (fewer names subtracted), so a read error is
    # always fatal; the caller runs under `set -e`.
    try:
        return open(path, encoding="utf8").read()
    except (OSError, UnicodeDecodeError) as exc:
        sys.stderr.write("sql_list_tables: cannot read %s: %s\n" % (path, exc))
        raise SystemExit(2)


def base_names(base_dir):
    """Every table name any merge-base migration creates, in any form or schema."""
    if not os.path.isdir(base_dir):
        sys.stderr.write("sql_list_tables: --base-dir %s is not a directory\n" % base_dir)
        raise SystemExit(2)
    names = set()
    for entry in sorted(os.listdir(base_dir)):
        path = os.path.join(base_dir, entry, "migration.sql")
        if os.path.isfile(path):
            for match in CREATE_TABLE.finditer(blank_noncode(read_raw(path))):
                names.add(fold(match.group("tbl")))
    return names


def main(argv) -> int:
    if len(argv) < 2 or argv[0] != "--base-dir":
        sys.stderr.write("usage: sql_list_tables.py --base-dir <dir> <new migration.sql> ...\n")
        return 2
    existing = base_names(argv[1])
    seen = set()
    for path in argv[2:]:
        raw = read_raw(path)
        # The RAW text: set_config('search_path', ...) names it inside a string
        # literal, which blanking would hide. A comment that mentions it turns
        # the exemption off too -- noisy, never open.
        if SEARCH_PATH.search(raw):
            sys.stderr.write(
                "sql_list_tables: %s mentions search_path; the DROP POLICY exemption is off for this branch\n" % path
            )
            return 0
        for match in CREATE_TABLE.finditer(blank_noncode(raw)):
            if IF_NOT_EXISTS.match(match.group(0)) or not in_public(match.group("schema")):
                continue
            name = fold(match.group("tbl"))
            if "\n" in name or "\r" in name or name in existing:
                continue
            seen.add(name)
    for name in sorted(seen):
        sys.stdout.write(name + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
