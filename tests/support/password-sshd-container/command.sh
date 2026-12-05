#!/bin/sh
set -eu
printf 'command\n' >> /run/w5-events/attempts
if [ "$(cat /run/w5-mode)" = no-ack ]; then
  /bin/sh -c "$SSH_ORIGINAL_COMMAND" >/dev/null
else
  exec /bin/sh -c "$SSH_ORIGINAL_COMMAND"
fi
