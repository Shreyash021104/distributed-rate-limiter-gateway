#!/bin/sh
# Starts a throwaway 3-master Redis Cluster on 127.0.0.1:7000-7002 for the
# cluster tests (npm run test:cluster, npm run test:cluster-gateway) and for
# trying the gateway against a cluster locally. No replicas, no persistence:
# it is a test fixture, not a deployment.
#
# Uses a local redis-server when one is installed, otherwise Docker
# (redis:7-alpine with host networking, which is what CI uses; CI sets
# REDIS_IMAGE to the same image from its ECR Public mirror).
#
#   sh scripts/start-redis-cluster.sh          # start
#   sh scripts/start-redis-cluster.sh stop     # stop and clean up
#   REDIS_CLUSTER_NODES=127.0.0.1:7000 npm run dev   # point a gateway at it
set -eu

PORTS="7000 7001 7002"
DIR="${TMPDIR:-/tmp}/gateway-redis-cluster"
IMAGE="${REDIS_IMAGE:-redis:7-alpine}"

use_docker() { ! command -v redis-server >/dev/null 2>&1; }

cli() {
  if use_docker; then docker run --rm --network host "$IMAGE" redis-cli "$@"; else redis-cli "$@"; fi
}

if [ "${1:-start}" = "stop" ]; then
  for p in $PORTS; do
    if use_docker; then docker rm -f "gateway-redis-$p" >/dev/null 2>&1 || true
    else redis-cli -p "$p" shutdown nosave >/dev/null 2>&1 || true; fi
  done
  rm -rf "$DIR"
  echo "Redis Cluster stopped"
  exit 0
fi

for p in $PORTS; do
  if use_docker; then
    docker run -d --name "gateway-redis-$p" --network host "$IMAGE" \
      redis-server --port "$p" --cluster-enabled yes --cluster-config-file "nodes-$p.conf" \
      --save "" --appendonly no >/dev/null
  else
    mkdir -p "$DIR/$p"
    (cd "$DIR/$p" && redis-server --port "$p" --cluster-enabled yes --cluster-config-file nodes.conf \
      --save "" --appendonly no --daemonize yes >/dev/null)
  fi
done

# Wait for every node to answer before forming the cluster.
for p in $PORTS; do
  i=0
  until cli -p "$p" ping >/dev/null 2>&1; do
    i=$((i + 1)); [ "$i" -gt 50 ] && { echo "node $p did not start" >&2; exit 1; }
    sleep 0.2
  done
done

cli --cluster create 127.0.0.1:7000 127.0.0.1:7001 127.0.0.1:7002 --cluster-yes >/dev/null

i=0
until cli -p 7000 cluster info | grep -q "cluster_state:ok"; do
  i=$((i + 1)); [ "$i" -gt 50 ] && { echo "cluster never reached state ok" >&2; exit 1; }
  sleep 0.2
done
echo "Redis Cluster ready: REDIS_CLUSTER_NODES=127.0.0.1:7000,127.0.0.1:7001,127.0.0.1:7002"
