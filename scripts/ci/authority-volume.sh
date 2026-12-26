# Source in a single Linux CI test step. Use only this fresh image for
# Authority fixtures. A cloned runner root may have an ambiguous UUID.
set -euo pipefail
[[ "$RUNNER_OS" == Linux && "$GITHUB_ACTIONS" == true ]]
authority_image=$(mktemp)
# Use a short private path outside the DSH automatic /tmp write grant so
# direct denial and the supervised delta can use the same verified volume.
authority_volume=$(mktemp -d /var/tmp/m.XXXXXX)
cleanup_authority_volume() {
  if mountpoint -q "$authority_volume"; then
    sudo umount "$authority_volume" || return 1
  fi
  rmdir "$authority_volume"
  unlink "$authority_image"
}
trap cleanup_authority_volume EXIT
truncate -s 512M "$authority_image"
mkfs.ext4 -q "$authority_image"
sudo mount -o loop,nodev,nosuid "$authority_image" "$authority_volume"
authority_device=$(findmnt -n -o SOURCE --target "$authority_volume")
sudo udevadm trigger --action=change "$(udevadm info -q path -n "$authority_device" | sed 's|^|/sys|')"
sudo udevadm settle
sudo chown "$(id -u):$(id -g)" "$authority_volume"
export DSH_CI_AUTHORITY_VOLUME="$authority_volume"
export DSH_AUTHORITY_FIXTURE_ROOT="$authority_volume"
