#!/usr/bin/env bash
# Puts this checkout live on the cluster kubectl points at, behind Cloudflare Access: deploy/follow.sh
# deploy/build.sh runs it in Cloud Build for each commit on main whose CI passed, and deploy/bootstrap.sh vm on one
# machine. It needs DORF_HOST, DORF_OWNER, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_TEAM and CLOUDFLARE_API_TOKEN, and for a
# cluster that is not kind, REGISTRY with docker signed in to it.
# Builds finish out of order, so a commit older than the live one is skipped. The agent's database is copied first.
# When the deploy fails, the commit that ran before goes back, from its own files, and this exits 1.
# The live commit is the `commit` annotation on the agent's Deployment.
set -euo pipefail
shopt -s inherit_errexit
cd "$(dirname "$0")/.."
: "${DORF_HOST:?}" "${DORF_OWNER:?}"
export DORF_OWNER_HEADER=cf-access-authenticated-user-email

# Cloudflare's side and the connector, as deploy/alchemy.run.ts declares them.
front() {
	# With its state in the project's bucket, Alchemy signs in to Google with a token it is handed.
	[ -z "${GOOGLE_PROJECT_ID:-}" ] || GOOGLE_ACCESS_TOKEN=$(gcloud auth print-access-token) || return
	export GOOGLE_ACCESS_TOKEN
	(cd deploy && bun install --frozen-lockfile --ignore-scripts >/dev/null && bun alchemy deploy --stage live --yes --adopt)
}

# From outside, a request with no login, or with a typed-in owner header, is sent to the login page, never to the agent.
fenced() {
	local header code _
	for header in "accept: */*" "$DORF_OWNER_HEADER: $DORF_OWNER"; do
		for _ in $(seq 12); do
			code=$(curl -s -o /dev/null -w '%{http_code}' -H "$header" "https://$DORF_HOST/") && [ "$code" = 302 ] && continue 2
			sleep 5
		done
		echo "front: the host answered $code, not a login redirect, to a request with no login" >&2
		return 1
	done
}

# Asked from inside the pod, since only the front reaches the agent's loopback.
healthy() {
	local _
	for _ in $(seq 12); do
		kubectl -n dorf-gate exec deploy/dorf-agent -- node -e '
			const h = { [process.env.DORF_OWNER_HEADER]: process.env.DORF_OWNER }
			Promise.all(["/", "/threads"].map((p) => fetch(`http://127.0.0.1:${process.env.DORF_PORT ?? 8091}${p}`, { headers: h })))
				.then((rs) => process.exit(rs.every((r) => r.ok) ? 0 : 1), () => process.exit(1))' 2>/dev/null && return 0
		sleep 5
	done
	return 1
}

# Putting an older commit back cannot undo what a newer one did to the database, so the last ten copies stay.
backup() {
	kubectl -n dorf-gate exec deploy/dorf-agent -- node -e '
		const fs = require("node:fs"), { DatabaseSync } = require("node:sqlite")
		const dir = `${process.env.DORF_DATA}/backups`
		fs.mkdirSync(dir, { recursive: true })
		new DatabaseSync(`${process.env.DORF_DATA}/agent.sqlite`).prepare("VACUUM INTO ?").run(`${dir}/${process.argv[1]}.sqlite`)
		for (const old of fs.readdirSync(dir).sort().slice(0, -10)) fs.rmSync(`${dir}/${old}`)' "$(date -u +%Y%m%dT%H%M%SZ)-$1"
}

# One commit's deploy, run in its checkout: Dorf, its front, then proof that the front lets no one in without a login
# and that the agent answers. Chained with &&, since bash ignores `set -e` in a function an `if` calls.
put() {
	.agents/setup >/dev/null && deploy/up.sh && front && fenced && healthy
}

sha=$(git rev-parse HEAD)
live=$(kubectl -n dorf-gate get deployment dorf-agent -o jsonpath='{.metadata.annotations.commit}' 2>/dev/null || true)
# The live commit itself is deployed again: that is how a changed name reaches the cluster.
if [ -n "$live" ] && [ "$live" != "$sha" ] && git merge-base --is-ancestor "$sha" "$live" 2>/dev/null; then
	echo "${live:0:7} is live and holds ${sha:0:7}"
	exit 0
fi
backup "${live:-unrecorded}" || echo "no copy of the agent's database was made" >&2
if put; then
	kubectl -n dorf-gate annotate deployment dorf-agent commit="$sha" --overwrite >/dev/null
	echo "${sha:0:7} is live"
	exit 0
fi
[ -n "$live" ] && [ "$live" != "$sha" ] || { echo "${sha:0:7} failed to deploy, and no earlier commit is recorded to put back" >&2; exit 1; }
echo "${sha:0:7} failed to deploy; putting ${live:0:7} back" >&2
old=$(mktemp -d)
git worktree add -q --detach "$old" "$live"
(cd "$old" && put) || { echo "putting ${live:0:7} back failed too" >&2; exit 1; }
echo "${live:0:7} is back" >&2
exit 1
