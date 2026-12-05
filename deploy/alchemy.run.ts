// The chat page's way in, declared: a Cloudflare Tunnel that forwards DORF_HOST only with a valid Access login, an
// Access app that admits DORF_OWNER alone, the host's DNS record, and the connector in the cluster (front.yaml) with the
// tunnel's token. deploy/follow.sh runs `alchemy deploy --adopt` on every deploy, so a rule someone changed by hand goes
// back, and resources that already exist under these names are taken over, never made twice.
// Needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Tunnel, Access and DNS edit), and kubectl on the cluster.
// State: bucket <project>-alchemy-state when GOOGLE_PROJECT_ID is set, else deploy/.alchemy on this machine.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as GCP from "@alchemy.run/gcp";
import * as Alchemy from "alchemy";
import * as Command from "alchemy/Command";
import * as Output from "alchemy/Output";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const project = process.env.GOOGLE_PROJECT_ID;

export default Alchemy.Stack(
	"dorf",
	{
		providers: Layer.mergeAll(Cloudflare.providers(), Command.providers()),
		state: project ? GCP.state({ bucketName: `${project}-alchemy-state` }) : Alchemy.localState(),
	},
	Effect.gen(function* () {
		const host = yield* Config.String("DORF_HOST");
		const owner = yield* Config.String("DORF_OWNER");
		const team = yield* Config.String("CLOUDFLARE_TEAM");
		// The zone is the host without its first label, unless the host is the zone itself.
		const zoneName = yield* Config.String("CLOUDFLARE_ZONE").pipe(Config.withDefault(host.split(".").slice(1).join(".")));

		const app = yield* Cloudflare.Access.Application("Access", {
			type: "self_hosted",
			name: "dorf",
			domain: host,
			sessionDuration: "168h",
			sameSiteCookieAttribute: "strict",
			httpOnlyCookieAttribute: true,
			policies: [{ name: "owner", decision: "allow", include: [{ email: owner }] }],
		});
		const tunnel = yield* Cloudflare.Tunnel.Tunnel("Tunnel", { name: "dorf" });
		// Alchemy adds the catch-all 404, so every rule that forwards anywhere demands the app's token.
		yield* Cloudflare.Tunnel.Configuration("TunnelRules", {
			tunnelId: tunnel.tunnelId,
			ingress: [
				{
					hostname: host,
					service: "http://127.0.0.1:8091",
					originRequest: { access: { audTag: [app.aud], required: true, teamName: team } },
				},
			],
		});
		const zone = Cloudflare.Zone.Zone.lookup({ name: zoneName });
		yield* Cloudflare.DNS.Record("Host", {
			zoneId: zone.zoneId,
			name: host,
			type: "CNAME",
			content: Output.interpolate`${tunnel.tunnelId}.cfargotunnel.com`,
			proxied: true,
			comment: "Dorf tunnel",
		});
		// The token stays out of files and logs: it goes from Cloudflare into the cluster's Secret.
		yield* Command.Exec("Connector", {
			command: "bash front.sh",
			env: { TUNNEL_TOKEN: tunnel.token },
			memo: false,
		});
	}),
);
