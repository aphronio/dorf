#!/usr/bin/env bash
# What the Cloud Build trigger runs for a commit on main whose CI passed (deploy/build.yaml): put it live, or put the
# last commit back, and set the commit's `deploy` status on GitHub to pass or fail. Everything this prints goes to the
# project's Cloud Logging, which only the project's members read.
# The trigger gives the deployment's names (deploy/.env.example); the registry and the cluster's zone come from the project.
# A build's log, and running a failed build again (after deploy/substrate.sh upgrade, say); gcloud has no retry command:
#   gcloud builds list --region=us-central1
#   gcloud builds log <build> --region=us-central1
#   curl -X POST -H "Authorization: Bearer $(gcloud auth print-access-token)" \
#     https://cloudbuild.googleapis.com/v1/projects/<PROJECT>/locations/us-central1/builds/<build>:retry
set -euo pipefail
shopt -s inherit_errexit
cd "$(dirname "$0")/.."
: "${PROJECT_ID:?}" "${BUILD_ID:?}" "${LOCATION:?}" "${REPO:?}" "${SHA:?}"
DOCKER=29.10.1
BUILDX=v0.39.1

# Without the token the build still deploys; the status is how the owner and the agents learn of a failure.
GITHUB_TOKEN=$(gcloud secrets versions access latest --secret=github-token --project="$PROJECT_ID" 2>/dev/null || true)
status() {
	[ -n "$GITHUB_TOKEN" ] || return 0
	curl -fsS -o /dev/null -H "Authorization: Bearer $GITHUB_TOKEN" -H 'Accept: application/vnd.github+json' \
		"https://api.github.com/repos/$REPO/statuses/$SHA" -d "{\"context\":\"deploy\",\"state\":\"$1\",\"description\":\"$2\"}" ||
		echo "could not set the commit's deploy status" >&2
}
trap 'if [ $? = 0 ]; then status success live; else status failure "not live"; fi' EXIT
status pending "waiting for its turn"

# One deploy at a time: wait for the builds of this trigger that started before this one.
trigger=$(gcloud builds describe "$BUILD_ID" --region="$LOCATION" --project="$PROJECT_ID" --format='value(buildTriggerId)')
first() {
	gcloud builds list --ongoing --region="$LOCATION" --project="$PROJECT_ID" --filter="buildTriggerId=$trigger" --sort-by=createTime --format='value(id)' | head -1
}
until [ "$(first)" = "$BUILD_ID" ]; do sleep 15; done
status pending deploying

# The image has gcloud, kubectl and git. Node and Bun come at the versions CI checks with.
node=$(sed -n 's/.*node-version: //p' .github/workflows/ci.yml | head -1)
bun=$(sed -n 's/.*bun-version: //p' .github/workflows/ci.yml | head -1)
apt-get update -qq >/dev/null && apt-get install -qqy gettext-base libatomic1 >/dev/null
curl -fsSL "https://nodejs.org/dist/v$node/node-v$node-linux-x64.tar.gz" | tar -xz -C /usr/local --strip-components=1
npm install -g --silent "bun@$bun"
curl -fsSL "https://download.docker.com/linux/static/stable/x86_64/docker-$DOCKER.tgz" | tar -xz -C /usr/local/bin --strip-components=1 docker/docker
mkdir -p /usr/local/lib/docker/cli-plugins
curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-buildx "https://github.com/docker/buildx/releases/download/$BUILDX/buildx-$BUILDX.linux-amd64"
chmod +x /usr/local/lib/docker/cli-plugins/docker-buildx
source deploy/substrate.env
(cd /tmp && curl -fsSL --remote-name-all "https://github.com/agent-substrate/substrate/releases/download/$SUBSTRATE_VERSION/kubectl-ate-linux-amd64"{,.sha256} &&
	sha256sum --check --quiet kubectl-ate-linux-amd64.sha256 && install kubectl-ate-linux-amd64 /usr/local/bin/kubectl-ate)

zone=$(gcloud container clusters list --project="$PROJECT_ID" --filter=name=dorf --format='value(location)')
gcloud container clusters get-credentials dorf --location="$zone" --project="$PROJECT_ID"
export REGISTRY=${zone%-*}-docker.pkg.dev/$PROJECT_ID/dorf GOOGLE_PROJECT_ID=$PROJECT_ID
gcloud auth configure-docker "${REGISTRY%%/*}" --quiet
CLOUDFLARE_API_TOKEN=$(gcloud secrets versions access latest --secret=cloudflare-api-token --project="$PROJECT_ID")
export CLOUDFLARE_API_TOKEN
deploy/follow.sh
