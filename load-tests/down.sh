#!/usr/bin/env bash
# Stops every container of the EV-92 environment and removes its network.
# Nothing else is touched. The admin has no --rm, so that its log outlives a
# failed start: stopped containers are removed too.
docker ps -q --filter name='^ev92-' | xargs -r docker stop >/dev/null
# Only those Docker does not remove itself: the others, started with --rm,
# are already on their way out
docker ps -aq --filter name='^ev92-' --filter status=exited --filter status=created |
  while read -r id; do
    [ "$(docker inspect -f '{{.HostConfig.AutoRemove}}' "$id" 2>/dev/null)" = false ] &&
      docker rm "$id" >/dev/null
  done
docker network rm ev92-net >/dev/null 2>&1 || true
echo "stopped"
