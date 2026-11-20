#!/bin/sh
# Nightly backup of tldraw office and the bridge, following tldraw's documented method: stop the
# services, archive the data folders, start them again (a few seconds of downtime). Keeps 14 days.
# The archive contains the Linear credentials: /var/backups/tldraw is readable by root only.
set -eu
dest=/var/backups/tldraw
mkdir -p "$dest" && chmod 700 "$dest"
systemctl stop tldraw-linear-bridge tldraw-office
trap 'systemctl start tldraw-office tldraw-linear-bridge' EXIT
tar -C /var/lib -czf "$dest/tldraw-$(date +%F).tgz" tldraw-office tldraw-linear-bridge
find "$dest" -name 'tldraw-*.tgz' -mtime +14 -delete
