# How Dorf is deployed

Dorf runs on a GKE cluster in one Google Cloud project, behind Cloudflare Access. Every commit on main whose CI passes
goes live by itself. The deployment's names (project, hostname, owner, Cloudflare account) are not in this repository;
[`.env.example`](.env.example) lists them and how to read each one back from the running deployment.

## Rebuild or repair

```text
cp deploy/.env.example deploy/.env   # fill it in; git ignores it
deploy/bootstrap.sh gcp              # or `vm`: one machine with kind
```

Bootstrap makes only what is missing, so it is safe to run again. To change a name, run it again with the new value.

## When a deploy fails

The commit's `deploy` status turns red and the commit that ran before is back. The build log stays in the project;
[`build.sh`](build.sh) says how to read it and run the build again.

## Moving Agent Substrate

A commit that changes [`substrate.env`](substrate.env) does not deploy until the cluster runs that release. Run
`deploy/substrate.sh upgrade` (`rollback` if it fails partway), then run the commit's build again.
