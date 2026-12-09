#!/usr/bin/env bash
# The connected-machine soak for the `adea` CLI (adea#31 "24-hour soak", adea#17).
#
# Samples the process tree of `adea serve` (serve plus the Pi host it launches) and the CLI data
# directory at a fixed interval, appends one CSV row per sample, and judges the run when asked.
# It reads /proc and `ps` only: it never talks to Adea, never reads a secret and never prints
# the data directory's contents.
#
# Usage (Linux, as the user that runs the service):
#   scripts/desktop/cli-host-soak.sh sample [--csv soak.csv] [--interval 600] [--duration 86400]
#                                   [--pid <serve pid>] [--data-dir <dir>]
#   scripts/desktop/cli-host-soak.sh judge  [--csv soak.csv] [--window-hours 12] [--interval 600]
#
# `sample` finds serve as the MainPID of the `adea.service` user unit (`adea service install`)
# unless --pid names it. A serve that restarted (a new pid) is recorded and named in the verdict.
#
# `judge` passes only when the samples span at least 24 h, every sample found serve, and over the
# last --window-hours the tree's resident set and descriptor count do not grow (the window's last
# quarter median exceeds its first quarter median by at most 64 MiB RSS and 16 descriptors) and
# the data directory grew by less than 50 MB over the whole run. Too short a run is
# `inconclusive`, never a pass. Exit status: 0 passed, 1 failed, 2 inconclusive or usage error.
set -euo pipefail

RSS_GROWTH_KB=$((64 * 1024))
FD_GROWTH=16
DISK_GROWTH_KB=$((50 * 1000))
MIN_SPAN_S=$((24 * 3600))

usage() {
  sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

mode="${1:-}"
[ -n "$mode" ] || usage
shift

csv="soak.csv"
interval=600
duration=86400
pid_arg=""
window_hours=12
data_dir="${ADEA_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/adea-cli}"

while [ $# -gt 0 ]; do
  case "$1" in
    --csv) csv="$2"; shift 2 ;;
    --interval) interval="$2"; shift 2 ;;
    --duration) duration="$2"; shift 2 ;;
    --pid) pid_arg="$2"; shift 2 ;;
    --data-dir) data_dir="$2"; shift 2 ;;
    --window-hours) window_hours="$2"; shift 2 ;;
    -h|--help) usage ;;
    *) echo "unknown option: $1" >&2; usage ;;
  esac
done

# A verdict requires the expected cadence, including reasonable sampling overhead.
# Use the same --interval for sample and judge when overriding the default.
case "$interval" in ''|*[!0-9]*) echo 'interval must be a positive integer' >&2; exit 2 ;; esac
case "$duration" in ''|*[!0-9]*) echo 'duration must be a nonnegative integer' >&2; exit 2 ;; esac
case "$window_hours" in ''|*[!0-9]*) echo 'window-hours must be a positive integer' >&2; exit 2 ;; esac
if [ "$interval" -eq 0 ] || [ "$window_hours" -eq 0 ]; then
  echo 'interval and window-hours must be positive' >&2; exit 2
fi
if [ "$mode" = judge ] && { [ "$interval" -gt 600 ] || [ "$window_hours" -lt 12 ]; }; then
  echo 'inconclusive: verdict requires sampling at least every 10 minutes and a 12-hour window' >&2
  exit 2
fi
if [ -n "$pid_arg" ]; then
  case "$pid_arg" in *[!0-9]*|0) echo 'pid must be a positive integer' >&2; exit 2 ;; esac
fi

serve_pid() {
  if [ -n "$pid_arg" ]; then
    echo "$pid_arg"
    return
  fi
  local pid
  pid="$(systemctl --user show -p MainPID --value adea.service 2>/dev/null || true)"
  [ -n "$pid" ] && [ "$pid" != "0" ] && echo "$pid"
}

# The pid and every descendant, one per line.
tree_pids() {
  local queue=("$1") pid child
  while [ ${#queue[@]} -gt 0 ]; do
    pid="${queue[0]}"
    queue=("${queue[@]:1}")
    [ -d "/proc/$pid" ] || continue
    echo "$pid"
    for child in $(ps -o pid= --ppid "$pid" 2>/dev/null); do
      queue+=("$child")
    done
  done
}

sample_once() {
  local ts epoch pid rss_kb=0 serve_rss_kb=0 fds=0 procs=0 disk_kb=-1 p r n
  epoch="$(date -u +%s)"
  ts="$(date -u -d "@$epoch" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u +%Y-%m-%dT%H:%M:%SZ)"
  pid="$(serve_pid || true)"
  if [ -n "$pid" ] && [ -d "/proc/$pid" ]; then
    for p in $(tree_pids "$pid"); do
      r="$(ps -o rss= -p "$p" 2>/dev/null | tr -d ' ' || true)"
      [ -n "$r" ] || continue
      rss_kb=$((rss_kb + r))
      [ "$p" = "$pid" ] && serve_rss_kb="$r"
      n="$(ls "/proc/$p/fd" 2>/dev/null | wc -l)"
      fds=$((fds + n))
      procs=$((procs + 1))
    done
  else
    pid=""
  fi
  if [ -d "$data_dir" ]; then
    disk_kb="$(du -sk "$data_dir" 2>/dev/null | cut -f1)" || disk_kb=-1
  fi
  if [ ! -s "$csv" ]; then
    echo "utc,epoch_s,serve_pid,procs,serve_rss_kb,tree_rss_kb,tree_fds,data_dir_kb" >"$csv"
  fi
  echo "$ts,$epoch,${pid:-none},$procs,$serve_rss_kb,$rss_kb,$fds,$disk_kb" >>"$csv"
}

judge() {
  [ -s "$csv" ] || { echo "inconclusive: no samples in $csv"; exit 2; }
  local jitter=$((interval / 10))
  [ "$jitter" -ge 60 ] || jitter=60
  awk -F, -v window_s="$((window_hours * 3600))" -v min_span="$MIN_SPAN_S" \
    -v max_gap="$((interval + jitter))" \
    -v rss_max="$RSS_GROWTH_KB" -v fd_max="$FD_GROWTH" -v disk_max="$DISK_GROWTH_KB" '
    function median(arr, lo, hi,   tmp, i, k, n, j, t) {
      n = 0
      for (i = lo; i <= hi; i++) tmp[++n] = arr[i]
      for (i = 2; i <= n; i++) { t = tmp[i]; j = i - 1; while (j > 0 && tmp[j] > t) { tmp[j + 1] = tmp[j]; j-- } tmp[j + 1] = t }
      k = int((n + 1) / 2)
      return (n % 2) ? tmp[k] : (tmp[k] + tmp[k + 1]) / 2
    }
    NR == 1 {
      if ($0 != "utc,epoch_s,serve_pid,procs,serve_rss_kb,tree_rss_kb,tree_fds,data_dir_kb") invalid++
      next
    }
    {
      n++
      if (NF != 8 || $2 !~ /^[0-9]+$/ || ($3 != "none" && $3 !~ /^[0-9]+$/) ||
          $4 !~ /^[0-9]+$/ || $5 !~ /^[0-9]+$/ || $6 !~ /^[0-9]+$/ ||
          $7 !~ /^[0-9]+$/ || $8 !~ /^[0-9]+$/) invalid++
      t[n] = $2; pid[n] = $3; rss[n] = $6; fd[n] = $7; disk[n] = $8
      if ($3 == "none") missing++
      else if ($3 == 0 || $4 == 0 || $5 == 0 || $6 < $5 || $7 == 0) invalid++
      if (n > 1) {
        if (t[n] <= t[n - 1] || t[n] - t[n - 1] > max_gap) gaps++
        if ($3 != "none" && pid[n - 1] != "none" && $3 != pid[n - 1]) restarts++
      }
    }
    END {
      if (n < 2) { print "inconclusive: fewer than two samples"; exit 2 }
      if (invalid) { print "inconclusive: invalid or unavailable measurements in " invalid " rows"; exit 2 }
      if (gaps) { print "inconclusive: missing, out-of-order, or excessively delayed samples: " gaps; exit 2 }
      span = t[n] - t[1]
      printf "samples=%d span_h=%.1f serve_missing=%d serve_restarts=%d\n", n, span / 3600, missing, restarts
      if (span < min_span) { printf "inconclusive: run spans %.1f h, needs 24 h\n", span / 3600; exit 2 }
      start = n
      while (start > 1 && t[n] - t[start - 1] <= window_s) start--
      w = n - start + 1
      if (w < 8) { print "inconclusive: fewer than 8 samples in the window"; exit 2 }
      q = int(w / 4)
      rss_growth = median(rss, n - q + 1, n) - median(rss, start, start + q - 1)
      fd_growth = median(fd, n - q + 1, n) - median(fd, start, start + q - 1)
      disk_growth = disk[n] - disk[1]
      printf "window_samples=%d rss_growth_kb=%d (max %d) fd_growth=%d (max %d) disk_growth_kb=%d (max %d)\n", w, rss_growth, rss_max, fd_growth, fd_max, disk_growth, disk_max
      fail = 0
      if (missing > 0) { print "FAIL: serve was not running for " missing " samples"; fail = 1 }
      if (rss_growth > rss_max) { print "FAIL: resident set grew"; fail = 1 }
      if (fd_growth > fd_max) { print "FAIL: descriptors grew"; fail = 1 }
      if (disk_growth >= disk_max) { print "FAIL: data directory grew 50 MB or more"; fail = 1 }
      if (fail) exit 1
      print "PASS"
    }
  ' "$csv"
}

case "$mode" in
  sample)
    end=$(( $(date +%s) + duration ))
    while :; do
      sample_once
      [ "$(date +%s)" -lt "$end" ] || break
      sleep "$interval"
    done
    ;;
  judge) judge ;;
  *) usage ;;
esac
