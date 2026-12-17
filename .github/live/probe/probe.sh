#!/bin/sh
# Started as the node (its arguments are the daemon's and are ignored). Writes to the node home, then stays up.
# Read-only is read from the mount table, never tested by writing (a writable /proc/sysrq-trigger would reboot the
# runner) and never with `test -w`: busybox answers yes for root on every path, read-only mounts included.
mkdir -p /root/.dvpnd
{
  echo 1 > /proc/sys/net/ipv4/ip_forward && echo NET_OK
  awk 'BEGIN { k = "KERNEL_WRITABLE"; s = "SYSRQ_WRITABLE" }
    $5 == "/proc/sys" { k = ($6 ~ /(^|,)ro(,|$)/) ? "KERNEL_RO" : "KERNEL_WRITABLE" }
    $5 == "/proc/sysrq-trigger" { s = ($6 ~ /(^|,)ro(,|$)/) ? "SYSRQ_RO" : "SYSRQ_WRITABLE" }
    END { print k; print s }' /proc/self/mountinfo
  echo "FORWARD=$(cat /proc/sys/net/ipv4/ip_forward)"
  if [ -c /dev/net/tun ]; then echo TUN_OK; else echo TUN_MISSING; fi
} > /root/.dvpnd/probe.txt 2>&1
exec sleep 2147483647
