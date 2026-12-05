#!/bin/sh
set -eu
umask 077
mkdir -p /run/sshd
install -d -m 0700 -o pwtest -g pwtest /run/w5-events /home/pwtest/.ssh
ssh-keygen -q -t ed25519 -N '' -f /run/w5-hostkey
ssh-keygen -q -t ed25519 -N '' -f /run/w5-foreign
{ printf '# foreign comment with trailing spaces  \n\n'; awk '{print "restrict " $1 " " $2 " foreign-key"}' /run/w5-foreign.pub; } > /run/w5-foreign.lines
rm /run/w5-foreign /run/w5-foreign.pub
/usr/local/sbin/w5-control reset
exec /usr/sbin/sshd -D -e -f /etc/ssh/w5-sshd_config
