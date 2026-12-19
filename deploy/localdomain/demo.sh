#!/bin/sh
# Opens a running host-mode deployment under its two public names, served from this machine.
# Usage: deploy/localdomain/demo.sh [stop]
# Needs the three host-mode processes running (:4991 edge, :4992 control, :4994 sandboxd).
set -e
cd "$(dirname "$0")/../.."
# The two public names: the environment first, then the deployment's .env, then the .env.example placeholders.
envval() { [ -f .env ] && sed -n "s/^$1=//p" .env | tail -n 1 | tr -d '"'"'"; }
PRIMARY="${PA_PRIMARY_HOST:-$(envval PA_PRIMARY_HOST)}"
WORKSPACE="${PA_WORKSPACE_HOST:-$(envval PA_WORKSPACE_HOST)}"
PRIMARY="${PRIMARY:-agent.example.com}"
WORKSPACE="${WORKSPACE:-workspace.example.com}"
DIR=var/localdomain
if [ "$1" = "stop" ]; then
  # Only the two processes this script started, by the ids it wrote.
  for f in "$DIR/edge.pid" "$DIR/front.pid"; do
    [ -f "$f" ] && kill "$(cat "$f")" 2>/dev/null; rm -f "$f"
  done
  echo "stopped the demo edge and front"; exit 0
fi
mkdir -p "$DIR"
# A new key when there is none or the certificate does not name both hosts.
if [ ! -f "$DIR/key.pem" ] || ! openssl x509 -in "$DIR/cert.pem" -noout -ext subjectAltName 2>/dev/null | grep -q "DNS:$PRIMARY,.*DNS:$WORKSPACE"; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=pa-local" \
    -addext "subjectAltName=DNS:$PRIMARY,DNS:$WORKSPACE" -keyout "$DIR/key.pem" -out "$DIR/cert.pem" 2>/dev/null
  chmod 600 "$DIR/key.pem"
fi
# A second edge that may frame the workspace host; the running edge on :4991 is left alone.
if ! lsof -nP -iTCP:4997 -sTCP:LISTEN >/dev/null; then
  PA_EDGE_PORT=4997 PA_WORKSPACE_ORIGIN="http://127.0.0.1:4992 https://$WORKSPACE" \
    nohup node src/ui/edge.mjs > "$DIR/edge.log" 2>&1 &
  echo $! > "$DIR/edge.pid"
fi
if ! lsof -nP -iTCP:8443 -sTCP:LISTEN >/dev/null; then
  PA_PRIMARY_HOST="$PRIMARY" PA_WORKSPACE_HOST="$WORKSPACE" \
    nohup node deploy/localdomain/front.mjs > "$DIR/front.log" 2>&1 &
  echo $! > "$DIR/front.pid"
fi
sleep 1
# Trust only this self-signed key, not every certificate, in the demo profile.
SPKI=$(openssl x509 -in "$DIR/cert.pem" -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)
open -na "Google Chrome" --args --user-data-dir=/tmp/pa-demo-chrome --ignore-certificate-errors-spki-list="$SPKI" \
  --host-resolver-rules="MAP $PRIMARY:443 127.0.0.1:8443, MAP $WORKSPACE:443 127.0.0.1:8443" \
  "https://$PRIMARY/"
