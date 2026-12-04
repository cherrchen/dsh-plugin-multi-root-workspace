#!/bin/sh
set -eu
umask 077
case "${1:-}" in
  windows-openssh) forwarding=no ;;
  wsl) forwarding=local ;;
  *) exit 2 ;;
esac
mkdir -p /run/sshd
install -d -m 0700 -o w5product -g w5product /home/w5product/.ssh /home/w5product/workspace
ssh-keygen -q -t ed25519 -N '' -f /run/w5-product-hostkey
exec /usr/sbin/sshd -D -e -f /etc/ssh/sshd_config -h /run/w5-product-hostkey \
  -o ListenAddress=0.0.0.0 -o UsePAM=no -o StrictModes=yes -o PubkeyAuthentication=yes \
  -o AuthenticationMethods=publickey -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no \
  -o PermitRootLogin=no -o 'AllowUsers=w5product' -o 'AuthorizedKeysFile=.ssh/authorized_keys' \
  -o 'KexAlgorithms=curve25519-sha256,curve25519-sha256@libssh.org' \
  -o AllowAgentForwarding=no -o "AllowTcpForwarding=$forwarding" \
  -o "AllowStreamLocalForwarding=$forwarding" -o X11Forwarding=no -o PermitUserRC=no -o LogLevel=VERBOSE
