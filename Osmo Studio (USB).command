#!/bin/sh
here=$(cd "$(dirname "$0")" && pwd)
if lsof -iTCP:8091 -sTCP:LISTEN -t >/dev/null 2>&1; then
    open "http://127.0.0.1:8091/#usb"
    exit 0
fi
exec sh "$here/osmo-client.sh" --usb
