#!/bin/sh
set -eu

# Compose needs an env-file to render its service model. Use temporary copies.
scratch=$(mktemp -d)
volume=
run_id=tg-trip-watcher-check-${scratch##*/}
docker_pid=
run_docker() {
  # Waiting on a child lets the shell handle signals while Docker is running.
  # Preserve stdin explicitly for the fixture runs.
  docker "$@" <&3 &
  docker_pid=$!
  docker_status=0
  wait "$docker_pid" || docker_status=$?
  docker_pid=
  return "$docker_status"
} 3<&0

cleanup() {
  status=$?
  trap '' HUP INT TERM
  if [ -n "$docker_pid" ]; then
    # The attached Docker client can forward TERM and keep waiting.
    kill -KILL "$docker_pid" 2>/dev/null || :
    wait "$docker_pid" 2>/dev/null || :
  fi
  docker rm -fv "$run_id-smoke" "$run_id-stage" "$run_id-resume" "$run_id-entry" >/dev/null 2>&1 || :
  rm -rf "$scratch"
  if [ -n "$volume" ]; then
    if docker volume rm "$volume" >/dev/null; then
      echo "Removed synthetic volume $volume"
    elif [ "$status" -eq 0 ]; then
      status=1
    fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
cp docker-compose.yml docker-compose.deploy.yml "$scratch/"
: > "$scratch/.env"
IMAGE_NAME=example/trip-watcher run_docker compose --project-directory "$scratch" \
  -f "$scratch/docker-compose.yml" config --quiet
IMAGE_NAME=example/trip-watcher run_docker compose --project-directory "$scratch" \
  -f "$scratch/docker-compose.deploy.yml" config --quiet

image=${1:-tg-trip-watcher:ops-check}
if [ "$#" -gt 0 ]; then shift; fi
run_docker build --tag "$image" --iidfile "$scratch/image-id" "$@" .
image_id=$(cat "$scratch/image-id")
echo "Checking Docker image $image_id"
run_docker image inspect --format '{{json .Config.Healthcheck.Test}}' "$image_id" > "$scratch/healthcheck"
test "$(cat "$scratch/healthcheck")" = \
  '["CMD","node","dist/ops/healthcheck.js"]'
# Only the fixture runs, with no network, credentials, or real data.
run_docker run --rm -i --network none --name "$run_id-smoke" \
  --entrypoint node "$image_id" - < scripts/docker-smoke.cjs
echo 'Docker health smoke passed'

run_docker run --rm --network none --name "$run_id-entry" \
  --mount "type=bind,source=$(pwd)/scripts/production-entry.cjs,target=/tmp/production-entry.cjs,readonly" \
  --entrypoint node "$image_id" /tmp/production-entry.cjs
echo 'Docker production entry passed'

# Record the name before creation so cleanup can remove it after an interruption.
volume=$run_id-data
run_docker volume create --label "tg-trip-watcher.check=$run_id" "$volume" >/dev/null
echo "Checking persistence in $run_id with synthetic volume $volume"
for phase in stage resume; do
  run_docker run --rm -i --network none --name "$run_id-$phase" \
    --label "tg-trip-watcher.check=$run_id" \
    --mount "type=volume,source=$volume,target=/app/data" \
    --entrypoint node "$image_id" - "$phase" < scripts/docker-restart.cjs
  echo "Docker persistence $phase exited 0"
done
