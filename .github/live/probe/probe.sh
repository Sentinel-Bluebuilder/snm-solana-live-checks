#!/bin/sh
# Started as the node (its arguments are the daemon's and are ignored). Writes to the node home, then stays up.
# Writability is asked with `test -w`, never by writing: a writable /proc/sysrq-trigger would reboot the runner.
mkdir -p /root/.dvpnd
{
  echo 1 > /proc/sys/net/ipv4/ip_forward && echo NET_OK
  if [ -w /proc/sys/kernel/core_pattern ]; then echo KERNEL_WRITABLE; else echo KERNEL_RO; fi
  if [ -w /proc/sysrq-trigger ]; then echo SYSRQ_WRITABLE; else echo SYSRQ_RO; fi
  echo "FORWARD=$(cat /proc/sys/net/ipv4/ip_forward)"
  if [ -c /dev/net/tun ]; then echo TUN_OK; else echo TUN_MISSING; fi
} > /root/.dvpnd/probe.txt 2>&1
exec sleep 2147483647
