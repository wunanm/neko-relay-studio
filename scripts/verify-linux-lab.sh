#!/usr/bin/env bash
# Offline checks for a disposable Ubuntu test machine with a built frontend.
# Run as root only to set up namespaces. All checks run as the named local user.
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
if [[ $EUID != 0 || $# -lt 2 || $# -gt 3 ]]; then
  echo 'Usage in an isolated Linux test VM: bash scripts/verify-linux-lab.sh USER ssh|webhooks|pwa [PLAYWRIGHT_BROWSERS_PATH]' >&2
  exit 2
fi
user=$1
suite=$2
[[ $user =~ ^[a-z_][a-z0-9_-]*$ && $(id -u "$user") != 0 ]]
cd "$(dirname "$0")/.."
test -f backend/scripts/verify-webhooks.mjs
test -f frontend/dist/index.html
case "$suite" in
  pwa) test -d "$3" ;;
  ssh|webhooks) test "$#" = 2 ;;
  *) exit 2 ;;
esac

# A failed unshare aborts before the first network or mount operation.
exec unshare --net --mount --pid --fork --kill-child=TERM --mount-proc \
  --propagation private bash -euo pipefail -s -- "$@" <<'ISOLATED'
test "$$" = 1
user=$1
suite=$2
mount -t sysfs -o ro,nosuid,nodev,noexec sysfs /sys
test "$(ls /sys/class/net)" = lo
ip link set lo up
test -z "$(ip route)"
mount -t tmpfs -o size=512M,mode=1777,nosuid,nodev tmpfs /tmp
home=$(mktemp -d /tmp/neko-pwa-XXXXXXXX)
if [[ $suite != webhooks ]];then chown "$user" "$home";fi
as_user=(runuser -u "$user" -- env -i PATH=/usr/local/bin:/usr/bin:/bin
  LANG=C.UTF-8 USER="$user" HOME="$home")
case "$suite" in
  ssh)
    exec "${as_user[@]}" python3 backend/scripts/verify-worker-ssh.py
    ;;
  webhooks)
    # Neither the generated CA nor the leaf is installed into a system store.
    umask 077
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 \
      -keyout /tmp/lab.key -out "$home/lab.crt" -subj '/CN=Neko verification' \
      -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign'
    openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
      -keyout "$home/localhost.key" -out /tmp/leaf.csr -subj '/CN=localhost'
    printf '%s\n' 'subjectAltName=IP:127.0.0.1,DNS:localhost' 'extendedKeyUsage=serverAuth' \
      'basicConstraints=critical,CA:FALSE' 'keyUsage=critical,digitalSignature' >/tmp/ext
    openssl x509 -req -days 1 -in /tmp/leaf.csr -out "$home/localhost.crt" \
      -CA "$home/lab.crt" -CAkey /tmp/lab.key -CAcreateserial -extfile /tmp/ext
    chown "$user" "$home"/{lab.crt,localhost.crt,localhost.key} "$home"
    exec "${as_user[@]}" NODE_EXTRA_CA_CERTS="$home/lab.crt" node backend/scripts/verify-webhooks.mjs "$home"
    ;;
  pwa)
    # A dummy interface lets Chromium distinguish online and offline states.
    ip link add lab0 type dummy
    ip address add 192.0.2.2/32 dev lab0
    ip link set lab0 up
    test -z "$(ip route show default)"
    install -d -o "$user" -m700 "$home"/{config,cache,data,runtime}
    exec "${as_user[@]}" XDG_CONFIG_HOME="$home/config" XDG_CACHE_HOME="$home/cache" \
      XDG_DATA_HOME="$home/data" XDG_RUNTIME_DIR="$home/runtime" PLAYWRIGHT_BROWSERS_PATH="$3" \
      dbus-run-session -- xvfb-run -a -s '-screen 0 1440x940x24 -nolisten tcp' \
      timeout 240 node desktop/scripts/verify-pwa.mjs
    ;;
esac
ISOLATED
