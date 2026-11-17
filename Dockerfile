# Railway builds the app from this file (railway.json). It runs Tor beside the server: start.sh starts Tor first, and
# the server sends every LibCal request through Tor's SOCKS port.
FROM node:22-trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends tor \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY . .
ENV NODE_ENV=production
CMD ["bash", "start.sh"]
