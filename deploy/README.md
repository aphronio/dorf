# Deploying Dorf

This directory is enough to start a Dorf of your own. It holds everything about a deployment except its names: the
project, the hostname, the owner's email, the Cloudflare account. You give those once, in `deploy/.env`.

```text
cp deploy/.env.example deploy/.env     # fill it in; git ignores it
deploy/bootstrap.sh gcp                # or: deploy/bootstrap.sh vm
```

[`.env.example`](.env.example) lists every name, what it is, and the command that reads it back from a running
deployment. Before either stage, the Cloudflare account needs a zone for the hostname and Zero Trust turned on.

| Stage | What bootstrap makes | How a new commit goes live | Where the names live afterwards |
| --- | --- | --- | --- |
| `gcp` | A GKE cluster with Agent Substrate in one Google Cloud project, and a Cloud Build trigger | By itself, minutes after its CI passes | In the trigger and the project; delete `deploy/.env` |
| `vm` | A kind cluster with Agent Substrate on this machine | `git pull`, then `deploy/bootstrap.sh vm` again | In `deploy/.env` on that machine |

Bootstrap is safe to run again. It makes only what is missing and takes over what already exists under the same
names, so it also repairs a deployment, and on `gcp` it ends by deploying main.

## How a commit goes live on `gcp`

```text
push to main ─▶ GitHub CI: gitleaks, check, proof      public; holds no secret and no name
                      │ passed
                      ▼ repository webhook (workflow_run)
              Cloud Build trigger `dorf`                in the project; its log is private
                      │ build.yaml: fetch the commit, run build.sh
                      ▼
              follow.sh ── up.sh ─────────▶ Dorf on the cluster
                        ├─ alchemy deploy ─▶ tunnel, its rule, DNS, Access, connector
                        ├─ checks ─────────▶ no login gets through; the agent answers
                        └─ on failure ─────▶ the last commit goes back
                      │
                      ▼ commit status `deploy`: pass or fail, nothing else
```

Public CI only touches public things. The build runs in the project as `dorf-deploy`, so nothing it prints is public.
The trigger is a webhook trigger on purpose: a trigger through Google's GitHub app writes the project's ID on every
commit's check.

## Where each name lives on `gcp`

Each has one home. Everything else is derived from these on every build: the registry path from the project and the
cluster's zone, the tunnel's and the Access app's IDs from Alchemy's state in bucket `<project>-alchemy-state`.

| Name | Home | Read it | Change it |
| --- | --- | --- | --- |
| `PROJECT` | The project | `gcloud config get project` | A new project is a new deployment |
| `ZONE` | The cluster `dorf` | `gcloud container clusters list --filter=name=dorf --format='value(location)'` | A new cluster |
| `DORF_HOST`, `DORF_OWNER`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_TEAM` | Substitutions of trigger `dorf` | `gcloud builds triggers describe dorf --region=us-central1 --format='yaml(substitutions)'` | `gcloud builds triggers update webhook dorf --region=us-central1 --update-substitutions=_DORF_OWNER=<email>` |
| `CLOUDFLARE_API_TOKEN` | Secret `cloudflare-api-token` | `gcloud secrets versions access latest --secret=cloudflare-api-token` | `gcloud secrets versions add cloudflare-api-token --data-file=-` |
| `GITHUB_TOKEN` | Secret `github-token` | `gcloud secrets versions access latest --secret=github-token` | `gcloud secrets versions add github-token --data-file=-` |

A changed name reaches the cluster with the next deploy. To deploy now, write `deploy/.env` again from the commands
above and run `deploy/bootstrap.sh gcp`. The trigger also holds `_REPO`, the repository bootstrap ran in.

## The repository's webhook

With `GITHUB_TOKEN` in `deploy/.env`, bootstrap adds the webhook and every deploy sets the commit's `deploy` status.
Without it, commits do not deploy by themselves until you add the webhook by hand, under the repository's Settings,
Webhooks: content type `application/json`, the event "Workflow runs", and this payload URL.

```text
https://cloudbuild.googleapis.com/v1/projects/<PROJECT>/locations/us-central1/triggers/dorf:webhook?key=<key>&secret=<secret>&trigger=dorf&projectId=<PROJECT>

key:    gcloud services api-keys get-key-string dorf-deploy --location=global --format='value(keyString)'
secret: gcloud secrets versions access latest --secret=deploy-webhook
```

The URL starts a build, and the trigger's filter lets it start one only for a commit on main. It is the one thing about
the deployment that GitHub holds, in the repository's settings, where no workflow and no log can read it.

## What is declared where

| What | Declared in | Why there |
| --- | --- | --- |
| Tunnel, its rule, DNS record, Access app, connector | [`alchemy.run.ts`](alchemy.run.ts), on every deploy | Alchemy puts back what drifted and takes over what exists |
| Project, cluster, node pool, registry, buckets, accounts, trigger | [`bootstrap.sh`](bootstrap.sh), with gcloud | Alchemy 2.0.0-beta.88 cannot make this cluster: its cluster resource has no Workload Identity, beta API, pods-per-node or CPU platform settings, and it has no Cloud Build trigger |
| Agent Substrate | [`substrate.sh`](substrate.sh) | Substrate's own installer and its kind script |
| Dorf's objects in the cluster | [`up.sh`](up.sh) and the YAML beside it | `kubectl ate` creates Atespaces and templates; no provider does |

## When a deploy fails

The commit's `deploy` status turns red, and the commit that ran before is live again. The build's log is in the project:

```text
gcloud builds list --region=us-central1 --limit=5
gcloud builds log <build> --region=us-central1
```

## Moving Agent Substrate

A commit that changes `SUBSTRATE_VERSION` in [`substrate.env`](substrate.env) does not deploy until the cluster runs
that release: its deploy stops before it changes anything, and its `deploy` status says to upgrade. From any machine
signed in to the project (`gcloud container clusters get-credentials dorf`), with Go:

```text
deploy/substrate.sh upgrade                  # reads the install's record from ConfigMap ate-system/ate-setup-record
deploy/substrate.sh rollback                 # only if the upgrade failed partway
```

Then run the commit's failed build again (`gcloud builds list --region=us-central1` names it). gcloud has no command for
this, so call the API:

```text
curl -X POST -H "Authorization: Bearer $(gcloud auth print-access-token)" \
  https://cloudbuild.googleapis.com/v1/projects/<PROJECT>/locations/us-central1/builds/<build>:retry
```
