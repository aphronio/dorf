#!/usr/bin/env bash
# From a clone to a running Dorf in one command: deploy/bootstrap.sh gcp | vm
# First copy deploy/.env.example to deploy/.env and fill it in. Safe to run again: it makes only what is missing, so on
# a deployment that already runs it takes over what is there, and ends by deploying again.
#   gcp  A GKE cluster with Agent Substrate in the project, and a Cloud Build trigger that from then on puts every
#        commit on main whose CI passed live, with no one's click. Then it deploys main. Afterwards the names live in
#        the trigger and the project (deploy/README.md), and deploy/.env can go.
#        Needs gcloud signed in as an owner of the project, kubectl, go, git, curl and openssl.
#   vm   A kind cluster with Agent Substrate on this machine, then this checkout. Run it again to deploy a newer one.
#        The names stay in deploy/.env. Needs docker, kind, kubectl, go, node, bun, git and curl.
set -euo pipefail
shopt -s inherit_errexit
cd "$(dirname "$0")/.."
[ -f deploy/.env ] || { echo "copy deploy/.env.example to deploy/.env and fill it in" >&2; exit 1; }
set -a
source deploy/.env
set +a
: "${DORF_HOST:?}" "${DORF_OWNER:?}" "${CLOUDFLARE_ACCOUNT_ID:?}" "${CLOUDFLARE_TEAM:?}" "${CLOUDFLARE_API_TOKEN:?}"
# substrate.sh installs kubectl-ate here.
PATH=$PATH:$(go env GOPATH 2>/dev/null || echo "$HOME/go")/bin
step() { echo "=== $*"; }
exists() { "$@" >/dev/null 2>&1; }

vm() {
	# The names of stage gcp would fit the Substrate install to GKE and move Alchemy's state to a bucket.
	unset PROJECT ZONE GOOGLE_PROJECT_ID
	exists kubectl get namespace ate-system || KIND=1 deploy/substrate.sh install
	deploy/follow.sh
}

# One zone, two machines: a small one for Dorf and Substrate's control plane, and a worker for the Sandboxes.
cluster() {
	# Substrate needs Kubernetes 1.37 on every pool; a gVisor snapshot restores only on the CPU it was taken on.
	local version=${GKE_VERSION:-1.37.1-gke.1552000} cpu=${MIN_CPU_PLATFORM:-AMD Milan}
	if ! exists gcloud projects describe "$PROJECT"; then
		: "${ORGANIZATION:?project $PROJECT does not exist; set ORGANIZATION and BILLING_ACCOUNT to create it}" "${BILLING_ACCOUNT:?}"
		step project
		gcloud projects create "$PROJECT" --name=Dorf --organization="$ORGANIZATION" --quiet
		gcloud billing projects link "$PROJECT" --billing-account="$BILLING_ACCOUNT" --quiet >/dev/null
	fi
	step apis
	gcloud services enable container.googleapis.com compute.googleapis.com artifactregistry.googleapis.com storage.googleapis.com \
		iam.googleapis.com iamcredentials.googleapis.com secretmanager.googleapis.com cloudbuild.googleapis.com apikeys.googleapis.com \
		--project="$PROJECT"

	step service accounts
	# The nodes' account may only log and report; root on a node can use whatever it holds.
	account dorf-node "Dorf GKE nodes"
	account ate-snapshot-transfer "Substrate snapshot transfers"
	account dorf-deploy "Dorf deploys from Cloud Build"
	gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$NODE" --role=roles/container.defaultNodeServiceAccount --condition=None >/dev/null

	step cluster
	# GKE's add-ons alone run about 22 pods, so the 32 a small node gets by default leave too few. New projects must
	# use a release channel; the maintenance exclusion keeps it from upgrading Kubernetes under the workers.
	exists gcloud container clusters describe dorf --zone="$ZONE" --project="$PROJECT" ||
		gcloud container clusters create dorf --project="$PROJECT" --zone="$ZONE" \
			--release-channel=regular --cluster-version="$version" --enable-autorepair \
			--enable-dataplane-v2 --workload-pool="$PROJECT.svc.id.goog" \
			--enable-kubernetes-unstable-apis=certificates.k8s.io/v1beta1/podcertificaterequests,certificates.k8s.io/v1beta1/clustertrustbundles \
			--logging=SYSTEM --monitoring=SYSTEM --no-enable-managed-prometheus --enable-ip-alias --default-max-pods-per-node=64 \
			--num-nodes=1 --machine-type="${SYSTEM_MACHINE:-n2d-standard-2}" --min-cpu-platform="$cpu" --disk-type=pd-balanced --disk-size=30 \
			--service-account="$NODE" --node-labels=dorf-role=system \
			--enable-shielded-nodes --shielded-secure-boot --shielded-integrity-monitoring --quiet
	gcloud container clusters update dorf --zone="$ZONE" --project="$PROJECT" --add-maintenance-exclusion-name=hold \
		--add-maintenance-exclusion-start="$(date -u +%FT%TZ)" --add-maintenance-exclusion-until-end-of-support \
		--add-maintenance-exclusion-scope=no_minor_or_node_upgrades --quiet >/dev/null 2>&1 || true

	step worker pool
	# Only gVisor Sandboxes may run here; pool.yaml books this machine's size.
	exists gcloud container node-pools describe sandbox --cluster=dorf --zone="$ZONE" --project="$PROJECT" ||
		gcloud container node-pools create sandbox --cluster=dorf --project="$PROJECT" --zone="$ZONE" \
			--node-version="$version" --enable-autorepair \
			--num-nodes=1 --machine-type="${WORKER_MACHINE:-n2d-standard-4}" --min-cpu-platform="$cpu" --disk-type=pd-balanced --disk-size=50 \
			--service-account="$NODE" --node-labels=dorf-role=worker --node-taints=ate.dev/sandboxClass=gvisor:NoSchedule \
			--shielded-secure-boot --shielded-integrity-monitoring --quiet

	# The cluster's Workload Identity pool exists only once the cluster does, so these grants come after it.
	step registry and buckets
	NUMBER=$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')
	local wi=principal://iam.googleapis.com/projects/$NUMBER/locations/global/workloadIdentityPools/$PROJECT.svc.id.goog/subject/ns/ate-system/sa
	local transfer=ate-snapshot-transfer@$PROJECT.iam.gserviceaccount.com member
	exists gcloud artifacts repositories describe dorf --location="$REGION" --project="$PROJECT" ||
		gcloud artifacts repositories create dorf --repository-format=docker --location="$REGION" --project="$PROJECT"
	for member in "serviceAccount:$NODE" "$wi/atelet"; do
		gcloud artifacts repositories add-iam-policy-binding dorf --location="$REGION" --project="$PROJECT" --member="$member" --role=roles/artifactregistry.reader >/dev/null
	done
	bucket "$PROJECT-snapshots" "$wi/ate-api-server" "serviceAccount:$transfer"
	gcloud iam service-accounts add-iam-policy-binding "$transfer" --project="$PROJECT" --member="$wi/ate-api-server" --role=roles/iam.serviceAccountTokenCreator >/dev/null
	gcloud container clusters get-credentials dorf --zone="$ZONE" --project="$PROJECT"
}

# account <id> <display name>
account() {
	local email=$1@$PROJECT.iam.gserviceaccount.com
	exists gcloud iam service-accounts describe "$email" --project="$PROJECT" ||
		gcloud iam service-accounts create "$1" --project="$PROJECT" --display-name="$2"
	until exists gcloud iam service-accounts describe "$email" --project="$PROJECT"; do sleep 2; done
}

# bucket <name> <member>...: a bucket in the cluster's region whose objects the members may read and write
bucket() {
	local name=$1 member role
	exists gcloud storage buckets describe "gs://$name" ||
		gcloud storage buckets create "gs://$name" --project="$PROJECT" --location="$REGION" --uniform-bucket-level-access --soft-delete-duration=0
	for member in "${@:2}"; do
		for role in roles/storage.objectAdmin roles/storage.bucketViewer; do
			gcloud storage buckets add-iam-policy-binding "gs://$name" --member="$member" --role="$role" >/dev/null
		done
	done
}

# secret <name> [value]: a secret only the deploy account reads. With a value, it holds that value.
secret() {
	exists gcloud secrets describe "$1" --project="$PROJECT" ||
		gcloud secrets create "$1" --project="$PROJECT" --replication-policy=user-managed --locations="$REGION" >/dev/null
	[ -z "${2:-}" ] || [ "$(gcloud secrets versions access latest --secret="$1" --project="$PROJECT" 2>/dev/null)" = "$2" ] ||
		printf %s "$2" | gcloud secrets versions add "$1" --project="$PROJECT" --data-file=- >/dev/null
	gcloud secrets add-iam-policy-binding "$1" --project="$PROJECT" --member="serviceAccount:$DEPLOY" --role=roles/secretmanager.secretAccessor >/dev/null
}

# What a build may do as the deploy account. In Google Cloud: find the cluster, push images, read its secrets, keep
# Alchemy's state, log, and see the trigger's other builds. In the cluster it is cluster-admin, since up.sh writes RBAC.
deployer() {
	step deploy account
	local role
	for role in roles/container.clusterViewer roles/logging.logWriter roles/cloudbuild.builds.viewer; do
		gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$DEPLOY" --role="$role" --condition=None >/dev/null
	done
	gcloud artifacts repositories add-iam-policy-binding dorf --location="$REGION" --project="$PROJECT" \
		--member="serviceAccount:$DEPLOY" --role=roles/artifactregistry.writer >/dev/null
	bucket "$PROJECT-alchemy-state" "serviceAccount:$DEPLOY"
	# Alchemy keeps its state bucket versioned and private, and grants the project's owners and editors its objects, so
	# the deploy account administers that bucket alone.
	gcloud storage buckets add-iam-policy-binding "gs://$PROJECT-alchemy-state" --member="serviceAccount:$DEPLOY" --role=roles/storage.admin >/dev/null
	secret cloudflare-api-token "$CLOUDFLARE_API_TOKEN"
	[ -z "${GITHUB_TOKEN:-}" ] || secret github-token "$GITHUB_TOKEN"
	kubectl create clusterrolebinding dorf-deploy --clusterrole=cluster-admin --user="$DEPLOY" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
}

# GitHub calls the trigger's URL when a CI run finishes. The trigger starts a build only for a passed run of a push to
# main, and holds the deployment's names. It posts nothing back: a trigger through Google's GitHub app would print the
# project's ID on every public commit.
trigger() {
	step trigger
	local names event key hook url
	names=_REPO=$REPO,_DORF_HOST=$DORF_HOST,_DORF_OWNER=$DORF_OWNER,_CLOUDFLARE_ACCOUNT_ID=$CLOUDFLARE_ACCOUNT_ID,_CLOUDFLARE_TEAM=$CLOUDFLARE_TEAM
	# shellcheck disable=SC2016 # Cloud Build fills these in from the webhook's body
	event='_SHA=$(body.workflow_run.head_sha),_ACTION=$(body.action),_WORKFLOW=$(body.workflow_run.name),_EVENT=$(body.workflow_run.event),_BRANCH=$(body.workflow_run.head_branch),_CONCLUSION=$(body.workflow_run.conclusion)'
	exists gcloud secrets describe deploy-webhook --project="$PROJECT" || secret deploy-webhook "$(openssl rand -hex 24)"
	hook=$(gcloud secrets versions access latest --secret=deploy-webhook --project="$PROJECT")
	# Cloud Build's own account checks the URL's secret before a build starts.
	gcloud beta services identity create --service=cloudbuild.googleapis.com --project="$PROJECT" >/dev/null 2>&1 || true
	until exists gcloud secrets add-iam-policy-binding deploy-webhook --project="$PROJECT" --role=roles/secretmanager.secretAccessor \
		--member="serviceAccount:service-$NUMBER@gcp-sa-cloudbuild.iam.gserviceaccount.com"; do sleep 5; done
	# Cloud Build refuses every masked update of a webhook trigger (INVALID_ARGUMENT), which is all `triggers update`
	# sends, so a trigger is made again. Its URL names it, so the repository's webhook keeps working.
	! exists gcloud builds triggers describe dorf --region="$BUILD_REGION" --project="$PROJECT" ||
		gcloud builds triggers delete dorf --region="$BUILD_REGION" --project="$PROJECT" --quiet >/dev/null
	gcloud builds triggers create webhook --name=dorf --region="$BUILD_REGION" --project="$PROJECT" --inline-config=deploy/build.yaml \
		--secret="projects/$PROJECT/secrets/deploy-webhook/versions/1" --service-account="projects/$PROJECT/serviceAccounts/$DEPLOY" \
		--subscription-filter='_ACTION == "completed" && _WORKFLOW == "CI" && _EVENT == "push" && _BRANCH == "main" && _CONCLUSION == "success"' \
		--substitutions="$names,$event" >/dev/null
	exists gcloud services api-keys describe dorf-deploy --location=global --project="$PROJECT" ||
		gcloud services api-keys create --key-id=dorf-deploy --display-name="Dorf deploy webhook" --api-target=service=cloudbuild.googleapis.com --project="$PROJECT" >/dev/null 2>&1
	key=$(gcloud services api-keys get-key-string dorf-deploy --location=global --project="$PROJECT" --format='value(keyString)')
	url="https://cloudbuild.googleapis.com/v1/projects/$PROJECT/locations/$BUILD_REGION/triggers/dorf:webhook?key=$key&secret=$hook&trigger=dorf&projectId=$PROJECT"

	# The repository's webhook, when deploy/.env holds a GitHub token that may make it. Without one, add it by hand
	# (deploy/README.md), or run this again to deploy.
	if [ -n "${GITHUB_TOKEN:-}" ]; then
		github() { curl -fsS -H "Authorization: Bearer $GITHUB_TOKEN" -H 'Accept: application/vnd.github+json' "$@"; }
		grep -q "triggers/dorf:webhook?key=$key" <<<"$(github "https://api.github.com/repos/$REPO/hooks")" ||
			github "https://api.github.com/repos/$REPO/hooks" -d "{\"name\":\"web\",\"events\":[\"workflow_run\"],\"config\":{\"content_type\":\"json\",\"url\":\"$url\"}}" >/dev/null
	fi

	step "deploy main"
	local sha before build state
	latest() { gcloud builds list --region="$BUILD_REGION" --project="$PROJECT" --sort-by=~createTime --limit=1 --format='value(id)'; }
	sha=$(git ls-remote "https://github.com/$REPO" refs/heads/main | cut -f1)
	before=$(latest)
	# A new API key takes a minute or two before Google accepts it.
	for i in $(seq 30); do
		curl -fsS -o /dev/null -H 'content-type: application/json' "$url" \
			-d "{\"action\":\"completed\",\"workflow_run\":{\"name\":\"CI\",\"event\":\"push\",\"head_branch\":\"main\",\"conclusion\":\"success\",\"head_sha\":\"$sha\"}}" 2>/dev/null && break
		[ "$i" = 30 ] && { echo "the trigger's URL refused the deploy for 5 minutes" >&2; exit 1; }
		sleep 10
	done
	until build=$(latest) && [ -n "$build" ] && [ "$build" != "$before" ]; do sleep 5; done
	echo "build $build; its log: gcloud builds log $build --region=$BUILD_REGION --project=$PROJECT"
	until state=$(gcloud builds describe "$build" --region="$BUILD_REGION" --project="$PROJECT" --format='value(status)') && [[ $state != QUEUED && $state != WORKING ]]; do sleep 20; done
	[ "$state" = SUCCESS ] || { echo "the build ended $state" >&2; exit 1; }
	echo "${sha:0:7} is live on https://$DORF_HOST"
}

gcp() {
	: "${PROJECT:?}" "${ZONE:?}"
	REGION=${ZONE%-*}
	# Cloud Build runs builds for new projects only in some regions, so the trigger's region is not the cluster's.
	BUILD_REGION=${BUILD_REGION:-us-central1}
	NODE=dorf-node@$PROJECT.iam.gserviceaccount.com
	DEPLOY=dorf-deploy@$PROJECT.iam.gserviceaccount.com
	REPO=$(git remote get-url origin | sed -E 's#^(https://github.com/|git@github.com:)##; s#\.git$##')
	cluster
	exists kubectl get namespace ate-system || { step substrate; PROJECT=$PROJECT ZONE=$ZONE deploy/substrate.sh install; }
	deployer
	trigger
}

case ${1:-} in
gcp) gcp ;;
vm) vm ;;
*) echo "usage: $0 gcp | vm" >&2; exit 2 ;;
esac
