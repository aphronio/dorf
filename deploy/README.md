# Deploying Dorf

This directory runs a Dorf of your own. Only your names stay outside it: project, hostname, email, Cloudflare account.

```text
cp deploy/.env.example deploy/.env   # fill it in; git ignores it
deploy/bootstrap.sh gcp              # Google Cloud; or `vm` for one machine
```

[`.env.example`](.env.example) says what each name is and how to read it back later. Bootstrap makes only what is
missing, so it is safe to run again; to change a name, edit `deploy/.env` and run it again.

## How a commit goes live

- `gcp`: by itself, minutes after its CI passes on main. Public CI holds no names and no secrets; the deploy runs in
  your project.
- `vm`: `git pull`, then run bootstrap again.

When a deploy fails, the commit's `deploy` status turns red and the commit that ran before is back.

## Moving Agent Substrate

A commit that changes [`substrate.env`](substrate.env) does not deploy until the cluster runs that release. Run
`deploy/substrate.sh upgrade` (`rollback` if it fails partway), then deploy the commit again.
