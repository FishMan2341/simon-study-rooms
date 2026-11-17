#!/bin/bash
# Container entry point (see Dockerfile). Starts Tor, waits until it has connected to the Tor network, then starts the
# server, which sends every LibCal request through Tor's SOCKS port at 127.0.0.1:9050. If either process stops, the
# container exits with an error so Railway restarts it.
set -u
cd "$(dirname "$0")"

TOR_LOG=/tmp/tor.log
TOR_WAIT_SECONDS=${TOR_WAIT_SECONDS:-120}

rm -f "$TOR_LOG"
tor --SocksPort 127.0.0.1:9050 --DataDirectory /var/lib/tor --User debian-tor \
    --ClientOnly 1 --AvoidDiskWrites 1 --Log "notice stdout" --Log "notice file $TOR_LOG" &
tor_pid=$!
trap 'kill -TERM "$tor_pid" 2>/dev/null; exit 0' TERM INT

for ((i = 0; ; i++)); do
  grep -q "Bootstrapped 100%" "$TOR_LOG" 2>/dev/null && break
  kill -0 "$tor_pid" 2>/dev/null || { echo "[tor] stopped before connecting to the Tor network"; exit 1; }
  if ((i >= TOR_WAIT_SECONDS)); then
    echo "[tor] not connected after ${TOR_WAIT_SECONDS} s; starting the server anyway (LibCal requests wait for Tor)"
    break
  fi
  sleep 1
done

node server/index.mjs &
node_pid=$!
# On a stop signal, let the server save its state first, then stop Tor.
trap 'kill -TERM "$node_pid" 2>/dev/null; wait "$node_pid"; kill -TERM "$tor_pid" 2>/dev/null; wait "$tor_pid"; exit 0' TERM INT

wait -n "$node_pid" "$tor_pid"
status=$?
if kill -0 "$node_pid" 2>/dev/null; then who=tor; else who=server; fi
echo "[$who] stopped (exit $status); exiting so Railway restarts the service"
kill -TERM "$node_pid" "$tor_pid" 2>/dev/null
wait
exit 1
