#!/bin/sh
set -eu
[ "$#" -eq 1 ]
case "$1" in
  init) { printf 'pwtest:'; cat; printf '\n'; } | chpasswd ;;
  host-key) cat /run/w5-hostkey.pub ;;
  reset)
    install -m 0600 -o pwtest -g pwtest /run/w5-foreign.lines /home/pwtest/.ssh/authorized_keys
    install -m 0600 -o pwtest -g pwtest /dev/null /run/w5-events/attempts
    printf 'normal\n' > /run/w5-mode
    chmod 0644 /run/w5-mode ;;
  no-ack) printf 'no-ack\n' > /run/w5-mode ;;
  snapshot) wc -l < /run/w5-events/attempts; cat /home/pwtest/.ssh/authorized_keys ;;
  *) exit 2 ;;
esac
