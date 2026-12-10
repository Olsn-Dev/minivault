#!/bin/sh
# args: <pid> <new .app> <installed .app> [launch command]
APP_PID="$1"; NEW="$2"; APP="$3"; LAUNCH="${4:-open}"
STAGING="$(dirname "$NEW")"
LOG="${TMPDIR:-/tmp}/minivault-update.log"
log() { echo "$(date '+%Y-%m-%dT%H:%M:%S')  $*" >> "$LOG"; }
log "update: waiting for $APP_PID"
i=0
while kill -0 "$APP_PID" 2>/dev/null && [ $i -lt 120 ]; do sleep 0.5; i=$((i+1)); done
BACKUP="$APP.old"
rm -rf "$BACKUP"
if ! mv "$APP" "$BACKUP"; then log "could not move old app"; $LAUNCH "$APP"; exit 1; fi
if ! mv "$NEW" "$APP"; then
  log "could not move new app"
  mv "$BACKUP" "$APP"; $LAUNCH "$APP"; exit 1
fi
xattr -dr com.apple.quarantine "$APP" 2>/dev/null
$LAUNCH "$APP"
sleep 2
rm -rf "$BACKUP"
rmdir "$STAGING" 2>/dev/null
log "update: done"
