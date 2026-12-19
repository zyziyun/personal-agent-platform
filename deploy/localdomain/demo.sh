#!/bin/sh
# Opens a running host-mode deployment under its two public names, served from this machine.
# Usage: deploy/localdomain/demo.sh [stop]
# Needs the three host-mode processes running (:4991 edge, :4992 control, :4994 sandboxd).
set -e
cd "$(dirname "$0")/../.."
PRIMARY="${PA_PRIMARY_HOST:-agent.example.com}"
WORKSPACE="${PA_WORKSPACE_HOST:-workspace.example.com}"
DIR=var/localdomain
if [ "$1" = "stop" ]; then
  lsof -ti tcp:4997,8443 -sTCP:LISTEN | xargs kill 2>/dev/null || true
  echo "stopped the demo edge and front"; exit 0
fi
mkdir -p "$DIR"
if [ ! -f "$DIR/key.pem" ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=pa-local" \
    -addext "subjectAltName=DNS:$PRIMARY,DNS:$WORKSPACE" -keyout "$DIR/key.pem" -out "$DIR/cert.pem" 2>/dev/null
  chmod 600 "$DIR/key.pem"
fi
# A second edge that may frame the workspace host; the running edge on :4991 is left alone.
lsof -nP -iTCP:4997 -sTCP:LISTEN >/dev/null || PA_EDGE_PORT=4997 \
  PA_WORKSPACE_ORIGIN="http://127.0.0.1:4992 https://$WORKSPACE" nohup node src/ui/edge.mjs > "$DIR/edge.log" 2>&1 &
lsof -nP -iTCP:8443 -sTCP:LISTEN >/dev/null || PA_PRIMARY_HOST="$PRIMARY" PA_WORKSPACE_HOST="$WORKSPACE" \
  nohup node deploy/localdomain/front.mjs > "$DIR/front.log" 2>&1 &
sleep 1
open -na "Google Chrome" --args --user-data-dir=/tmp/pa-demo-chrome --ignore-certificate-errors \
  --host-resolver-rules="MAP $PRIMARY:443 127.0.0.1:8443, MAP $WORKSPACE:443 127.0.0.1:8443" \
  "https://$PRIMARY/"
