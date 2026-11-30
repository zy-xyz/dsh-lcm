#!/bin/sh
# Sample the running harness's RSS, high-water mark, thread count and CPU share.
#
# The question this answers is the one a heap profile cannot: does the process
# settle, or does it climb while a background sweep walks the corpus? RSS alone
# is misleading here (V8 does not return freed pages), so VmHWM is recorded next
# to it and CPU is derived from /proc/<pid>/stat ticks between two samples.
#
# Usage: sh bench/sample-proc.sh [pid] [out.csv] [samples] [interval_s]
#   pid defaults to the process listening on $DSH_PORT (18123).
set -u
pid="${1:-}"
out="${2:-/tmp/dsh-sample.csv}"
n="${3:-120}"
step="${4:-5}"
if [ -z "$pid" ]; then
  for p in /proc/[0-9]*; do
    c=$(tr "\0" " " < "$p/cmdline" 2>/dev/null)
    case "$c" in *dsh*"--port 18123"*) pid=${p#/proc/}; break ;; esac
  done
fi
if [ -z "$pid" ]; then echo "no harness process found" >&2; exit 1; fi
echo "sampling pid=$pid every ${step}s for $n samples -> $out" >&2
echo "iso,elapsed_s,rss_kb,hwm_kb,threads,cpu_pct" > "$out"
t0=$(date +%s); prev=""; i=0
while [ "$i" -lt "$n" ]; do
  now=$(date +%s); el=$((now - t0))
  rss=$(awk "/VmRSS/{print \$2}" "/proc/$pid/status" 2>/dev/null)
  hwm=$(awk "/VmHWM/{print \$2}" "/proc/$pid/status" 2>/dev/null)
  thr=$(awk "/Threads/{print \$2}" "/proc/$pid/status" 2>/dev/null)
  ticks=$(awk "{print \$14+\$15}" "/proc/$pid/stat" 2>/dev/null)
  pct=0
  if [ -n "$prev" ] && [ -n "$ticks" ]; then pct=$(( (ticks - prev) / step )); fi
  prev="$ticks"
  echo "$(date +%H:%M:%S),$el,${rss:-0},${hwm:-0},${thr:-0},$pct" >> "$out"
  i=$((i + 1)); sleep "$step"
done