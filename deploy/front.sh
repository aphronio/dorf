#!/usr/bin/env bash
# The front's connector in the cluster. deploy/alchemy.run.ts runs this on every deploy and hands it the tunnel's token,
# which goes from Cloudflare into Secret dorf-front/cloudflared and nowhere else.
set -euo pipefail
cd "$(dirname "$0")"
kubectl apply -f front.yaml >/dev/null
printf %s "${TUNNEL_TOKEN:?}" | kubectl -n dorf-front create secret generic cloudflared --from-file=token=/dev/stdin --dry-run=client -o yaml |
	kubectl apply -f - >/dev/null
kubectl -n dorf-front rollout status deployment/front --timeout=5m >/dev/null
