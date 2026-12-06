import { CloudflareOAuth, OAuthError } from "../../src/cloudflare-oauth.ts";

const [base, tokenDir, configPath, code] = process.argv.slice(2) as [string, string, string, string];
const oauth = new CloudflareOAuth({
	instanceId: "cf-main", tokenDir, configPath, accountsUrl: `${base}/accounts`,
	config: { clientId: "fixture", redirectUri: `${base}/callback`, scopes: "offline_access", authorizeUrl: `${base}/auth`, tokenUrl: `${base}/token` },
});
try {
	await oauth.completeLogin(code, oauth.beginLogin().state);
	console.log("saved");
} catch (error) {
	if (!(error instanceof OAuthError) || error.code !== "credentials_changed") throw error;
	console.log("superseded");
}
