# RA-9094: one place that decides which `gh` failures are worth another try.
#
# Source this file, then call `gh_retry gh <args>` in place of `gh <args>`.
# A GitHub-side hiccup (a 5xx page, a timeout, a dropped connection) is tried
# again after a pause. Anything else fails at once with the original output and
# exit code: a 401/403 (bad token), 404, 422 (bad request) or a plain usage
# error will not get better by waiting, and hiding it would make a real fault
# look like a slow one. After the last attempt the last failure is returned, so
# a persistent outage still fails the step loudly.
#
# GH_RETRY_ATTEMPTS (default 4) and GH_RETRY_PAUSE seconds (default 5, doubling
# each time) can be overridden; the tests set the pause to 0.

_gh_retry_transient() {
  # $1 = the text the command wrote to stderr.
  printf '%s' "$1" | grep -Eqi \
    'HTTP 5[0-9][0-9]|status code:? 5[0-9][0-9]|Gateway Time-?out|Bad Gateway|Service Unavailable|timed? ?out|connection (reset|refused|closed)|unexpected EOF|TLS handshake|temporary failure in name resolution|no such host|dial tcp'
}

gh_retry() {
  local attempts="${GH_RETRY_ATTEMPTS:-4}" pause="${GH_RETRY_PAUSE:-5}"
  local n=1 err_file out rc err
  err_file="$(mktemp)"
  while :; do
    # stdout goes back to the caller (it is often captured); stderr is kept to
    # judge the failure and is still shown.
    rc=0
    out="$("$@" 2>"$err_file")" || rc=$?
    err="$(cat "$err_file")"
    [ -z "$err" ] || printf '%s\n' "$err" >&2
    if [ "$rc" -eq 0 ]; then
      rm -f "$err_file"
      [ -z "$out" ] || printf '%s\n' "$out"
      return 0
    fi
    if [ "$n" -ge "$attempts" ] || ! _gh_retry_transient "$err"; then
      rm -f "$err_file"
      [ -z "$out" ] || printf '%s\n' "$out"
      return "$rc"
    fi
    echo "gh_retry: attempt $n of $attempts failed with a transient GitHub error; retrying in ${pause}s." >&2
    sleep "$pause"
    pause=$((pause * 2))
    n=$((n + 1))
  done
}
