# Deploying Dorf

This directory runs a Dorf of your own. Only your names stay outside it: project, hostname, email, Cloudflare account.

```text
cp deploy/.env.example deploy/.env   # fill it in; git ignores it
deploy/bootstrap.sh gcp              # Google Cloud; or `vm` for one machine
```

[`.env.example`](.env.example) says what each name is and how to read it back later. Bootstrap makes only what is
missing, so it is safe to run again; to change a name, edit `deploy/.env` and run it again. Each script's header says
what it does.

## How a commit goes live

```text
push to main → GitHub CI passes → webhook → Cloud Build in your project → follow.sh
  follow.sh: up.sh, Cloudflare through Alchemy, checks; on failure the last commit goes back
→ the commit's `deploy` status: success or failure
```

Public CI holds no names and no secrets; the build and its log stay in your project. On `vm`, `git pull` and run
bootstrap again.

## When a deploy fails

```text
gcloud builds list --region=us-central1
gcloud builds log <build> --region=us-central1
```

## Moving Agent Substrate

A commit that changes [`substrate.env`](substrate.env) does not deploy until the cluster runs that release. Run
`deploy/substrate.sh upgrade` (`rollback` if it fails partway), then run the commit's build again:

```text
curl -X POST -H "Authorization: Bearer $(gcloud auth print-access-token)" \
  https://cloudbuild.googleapis.com/v1/projects/<PROJECT>/locations/us-central1/builds/<build>:retry
```
