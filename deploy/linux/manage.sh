#!/bin/sh
# Host-side deployment operations. Never executed by Fox or the QQ container.
set -eu
umask 077
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PROJECT=${DUSKFOX_COMPOSE_PROJECT:-${COMPOSE_PROJECT_NAME:-linux}}
case "$PROJECT" in ''|*[!a-z0-9_-]*) echo 'Invalid Compose project name' >&2; exit 2;; esac
STATE=${DUSKFOX_DEPLOY_STATE:-"$DIR/.deploy-state"}/$PROJECT
# This is a tracked release manifest, not a user secrets file.
. "$DIR/release.env"
RELEASE_FOX=$DUSKFOX_FOX_IMAGE
RELEASE_QQ=$DUSKFOX_QQ_IMAGE
fail() { echo "$*" >&2; exit 1; }
dc() {
  env_file=${DUSKFOX_DEPLOY_ENV:-"$DIR/.env"}
  if [ -f "$env_file" ]; then
    docker compose --env-file "$env_file" --project-name "$PROJECT" --project-directory "$DIR" -f "$DIR/compose.yaml" "$@"
  else
    [ -z "${DUSKFOX_DEPLOY_ENV:-}" ] || fail "Deployment environment file not found: $env_file"
    docker compose --project-name "$PROJECT" --project-directory "$DIR" -f "$DIR/compose.yaml" "$@"
  fi
}
read_image() {
  image=$(cat "$1")
  case "$image" in ''|*[!a-zA-Z0-9._:/@-]*) fail "Invalid image reference in $1";; esac
  printf '%s' "$image"
}
if [ -f "$STATE/fox.image" ]; then DUSKFOX_FOX_IMAGE=$(read_image "$STATE/fox.image"); fi
if [ -f "$STATE/qq.image" ]; then DUSKFOX_QQ_IMAGE=$(read_image "$STATE/qq.image"); fi
export DUSKFOX_FOX_IMAGE DUSKFOX_QQ_IMAGE
save_image() {
  mkdir -p "$STATE"
  printf '%s\n' "$2" > "$STATE/$1.tmp.$$"
  mv "$STATE/$1.tmp.$$" "$STATE/$1"
}
select_services() {
  case "${1:-all}" in
    fox) SERVICES=fox;; qq) SERVICES=qq;; all) SERVICES='qq fox';;
    *) fail 'Service must be fox, qq or all';;
  esac
}
current_container() {
  cid=$(dc ps --all --quiet "$1")
  [ -n "$cid" ] || fail "No $1 container in project $PROJECT; use up for first installation"
  printf '%s' "$cid"
}
status() {
  dc ps --all
  for service in qq fox; do
    cid=$(dc ps --all --quiet "$service")
    if [ -z "$cid" ]; then echo "$service: not created"; continue; fi
    docker inspect --format 'service='"$service"' state={{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}unconfigured{{end}} image={{.Config.Image}} image_id={{.Image}} build={{index .Config.Labels "org.opencontainers.image.version"}} qq_client={{index .Config.Labels "io.duskfox.qq-client"}}' "$cid"
  done
}
upgrade() {
  select_services "${1:-all}"
  # Capture exact current images before rebuilding a possibly reused tag.
  for service in $SERVICES; do
    cid=$(current_container "$service")
    image_id=$(docker inspect --format '{{.Image}}' "$cid")
    previous="duskfox-rollback:$PROJECT-$service-previous"
    docker image tag "$image_id" "$previous"
    save_image "$service.previous" "$previous"
  done
  case "$SERVICES" in *fox*) DUSKFOX_FOX_IMAGE=$RELEASE_FOX;; esac
  case "$SERVICES" in *qq*) DUSKFOX_QQ_IMAGE=$RELEASE_QQ;; esac
  export DUSKFOX_FOX_IMAGE DUSKFOX_QQ_IMAGE
  # Word splitting is intentional: SERVICES is the fixed list selected above.
  dc build $SERVICES
  dc up -d --no-build --pull never --no-deps $SERVICES
  for service in $SERVICES; do
    case "$service" in fox) save_image fox.image "$DUSKFOX_FOX_IMAGE";; qq) save_image qq.image "$DUSKFOX_QQ_IMAGE";; esac
  done
  echo 'Containers started. Inspect status and /api/diagnostics; this is not a QQ login check.'
  status
}
rollback() {
  select_services "${1:-all}"
  # Resolve every requested image before changing either service.
  for service in $SERVICES; do
    [ -f "$STATE/$service.previous" ] || fail "No saved rollback image for $service in $STATE"
    previous=$(read_image "$STATE/$service.previous")
    docker image inspect "$previous" >/dev/null
    case "$service" in fox) DUSKFOX_FOX_IMAGE=$previous;; qq) DUSKFOX_QQ_IMAGE=$previous;; esac
  done
  export DUSKFOX_FOX_IMAGE DUSKFOX_QQ_IMAGE
  dc up -d --no-build --pull never --no-deps $SERVICES
  for service in $SERVICES; do
    case "$service" in fox) save_image fox.image "$DUSKFOX_FOX_IMAGE";; qq) save_image qq.image "$DUSKFOX_QQ_IMAGE";; esac
  done
  echo 'Previous images restored; account and configuration volumes were retained.'
  status
}
backup_volume() {
  container=$1 destination=$2 logical=$3
  volume=$(docker inspect --format '{{range .Mounts}}{{if and (eq .Type "volume") (eq .Destination "'"$destination"'")}}{{.Name}}{{end}}{{end}}' "$container")
  [ -n "$volume" ] || fail "Named volume missing: $logical ($destination)"
  docker run --rm --pull never --network none --read-only \
    --mount "type=volume,src=$volume,dst=/source,readonly" \
    --mount "type=bind,src=$BACKUP,dst=/backup" busybox:1.37.0 \
    tar -czf "/backup/$logical.tar.gz" -C /source .
}
backup() {
  [ -n "${1:-}" ] || fail 'Usage: manage.sh backup /absolute/backup-directory'
  case "$1" in /*) ;; *) fail 'Backup destination must be absolute';; esac
  qq=$(current_container qq)
  fox=$(current_container fox)
  for cid in "$qq" "$fox"; do
    running=$(docker inspect --format '{{.State.Running}}' "$cid")
    [ "$running" = false ] || fail 'Stop both services with manage.sh stop before a consistent volume backup'
  done
  docker image inspect busybox:1.37.0 >/dev/null
  BACKUP="$1/duskfox-$PROJECT-$(date -u +%Y%m%dT%H%M%SZ)-$$"
  mkdir -p "$BACKUP"
  backup_volume "$qq" /home/node qq-home
  backup_volume "$qq" /bridge-data bridge-data
  backup_volume "$qq" /run/df-view login-view
  backup_volume "$fox" /state fox-state
  printf '%s\n' "$PROJECT" > "$BACKUP/compose-project.txt"
  mkdir -p "$BACKUP/deployment"
  for record in "$STATE/"*.image "$STATE/"*.previous; do
    if [ -f "$record" ]; then cp "$record" "$BACKUP/deployment/"; fi
  done
  echo "Backup saved: $BACKUP"
}
case "${1:-}" in
  up)
    # A rollback pin names an immutable previous image; never rebuild into that tag.
    for service in qq fox; do
      if [ ! -f "$STATE/$service.image" ]; then dc build "$service"; fi
    done
    dc up -d --no-build --pull never qq fox;;
  upgrade) upgrade "${2:-all}";;
  rollback) rollback "${2:-all}";;
  status) status;;
  stop) dc stop fox qq;;
  start) dc start qq fox;;
  backup) backup "${2:-}";;
  *) echo 'Usage: manage.sh {up|upgrade [fox|qq|all]|rollback [fox|qq|all]|status|stop|start|backup /absolute/path}' >&2; exit 2;;
esac
