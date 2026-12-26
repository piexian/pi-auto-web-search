# pi-auto-web-search

[中文](./README.md) | English

A multi-provider web search, page fetch, and site map extension for the pi coding agent. It registers `web-search`, `web-fetch`, `web-map`, and the `/search` configuration command.

Connect multiple search and scraping services behind one interface with automatic instance failover, per-instance API key rotation and cooldowns, and support for direct APIs, upstream key-pool gateways, or custom proxies.

## Highlights

| Capability | Description |
| --- | --- |
| Unified search, fetch & map | Provides `web-search` for web queries, `web-fetch` for single-page Markdown, plain text, html, json, or links extraction, and `web-map` to discover URLs on a site |
| Automatic failover | By default, rate limits, quota, auth, network, server, timeout, upstream 4xx, and HTTP 200 business errors fail over to the next instance; only local input validation and cancellation (`aborted`) stop by default |
| Key rotation & quotas | Supports multiple API keys per instance with `Retry-After` and error cooldowns; fully cooled providers are skipped without consuming `maxAttempts`, and cooldown can be disabled globally or per instance with `cooldownSeconds: 0` |
| Flexible connection modes | Supports direct vendor APIs (`sdk`), upstream key-pool gateways (`pool`), and custom proxies (`proxy`) |
| Live content by default | Requests fresh page content instead of stale cached copies whenever providers expose freshness controls |
| JSONC config & TUI panel | Reads `~/.pi/agent/search.json` (preserving comments and `${VAR}` placeholders) with a categorized `/search` TUI panel (providers, visual search/fetch priority sorting, and global policy settings) |
| Cloudflare OAuth | Built-in authorization code + PKCE login, token refresh, and revoke stored with `0600` permissions |

## Supported Providers

| Provider | `preset` | `web-search` | `web-fetch` | `web-map` | Notes |
| --- | --- | --- | --- | --- | --- |
| Exa | `exa` | Yes | Yes | No | Quality tiers, news category, regional bias, and live content extraction |
| Firecrawl | `firecrawl` | Yes | Yes | Yes | Web and news search, regional bias, live page scraping, and site mapping |
| AnySearch | `anysearch` | Yes | Yes | No | Works anonymously with no API key; easy zero-config start or fallback |
| Baidu AI Search | `baidu` | Yes | Yes | No | Qianfan AI Search with Bearer API key, domain/freshness filters, a 72-character query limit, and a 20-site block_websites limit |
| Tencent Yuanbao | `tencent` | Yes | No | No | SearchPro Service API KEY (Bearer) mode, default 2,000 calls/month per-key hard quota, `sourceMode`, and 10/20 result tiers |
| Zhipu | `zhipu` | Yes | Yes | No | Web Search and Reader; Reader returns native Markdown or text |
| Tavily | `tavily` | Yes | Yes | Yes | Search depth, news topic, live content extraction, and site mapping |
| Cloudflare | `cloudflare` | Yes | Yes | No | Web Search and Browser Rendering via API token or OAuth login |
| DeepSeek | `deepseek` | Yes | Yes | No | Official Search and Fetch endpoints |
| Kimi | `kimi` | Yes | Yes | No | Moonshot Search Pro with site and time-window filters and Markdown Fetch |
| xAI | `xai` | Yes | No | No | Responses API `web_search`; set `xSearch: true` on an instance to also enable `x_search` |

`web-fetch` limits the returned content to 12,000 characters (JavaScript string length). Oversized `markdown`, `text`, and `html` responses return a marked preview. `json` and `links` are returned only in full: exceeding the limit after serialization produces a local output error without retrying or switching providers.

## Installation

```bash
pi install npm:pi-auto-web-search
```

Or install from GitHub:

```bash
pi install git:github.com/piexian/pi-auto-web-search
```

For local development or direct loading:

```bash
pi install ./pi-auto-web-search
pi -e .
```

Requires Node.js `>=22.19.0` and the pi coding agent.

## Configuration

The default configuration file is `~/.pi/agent/search.json`. Set `PI_SEARCH_CONFIG` to override its path. It is parsed as JSONC, preserving comments, BOM, and line endings on save.

When no configuration file exists yet, the extension includes an anonymous `anysearch` instance (`priority: 999`) by default and shows it directly in `/search`, acting as a fallback after your configured providers. Once you remove `anysearch` from the configuration or settings panel, it is no longer used as a fallback.

### Minimal anonymous configuration

```jsonc
{
  "instances": [
    { "id": "anysearch", "preset": "anysearch", "mode": "sdk", "keys": [] }
  ]
}
```

### Multi-provider example

```jsonc
{
  "instances": [
    { "id": "tavily", "preset": "tavily", "mode": "sdk", "keys": ["${TAVILY_API_KEY}"] },
    { "id": "xai", "preset": "xai", "mode": "sdk", "keys": ["${XAI_API_KEY}"], "model": "grok-4.7" },
    { "id": "tencent", "preset": "tencent", "mode": "sdk", "keys": ["${TENCENTCLOUD_WSA_APIKEY}"] },
    { "id": "zhipu", "preset": "zhipu", "mode": "sdk", "keys": ["${ZHIPU_API_KEY}"] },
    { "id": "kimi", "preset": "kimi", "mode": "sdk", "keys": ["${MOONSHOT_API_KEY}"] },
    {
      "id": "cloudflare",
      "preset": "cloudflare",
      "mode": "sdk",
      "keys": ["${CF_API_TOKEN}"],
      "accountId": "${CF_ACCOUNT_ID}"
    }
  ]
}
```

- **Connection modes (`mode`)**:
  - `sdk`: Connects directly to the vendor's official endpoint with local multi-key rotation and cooldowns (supports adding and removing multiple keys in `/search`).
  - `pool`: Connects to an upstream key-pool gateway (`baseUrl` required); the extension sends a single gateway key and delegates rotation upstream.
  - `proxy`: Routes requests through a custom proxy (`baseUrl` required) while keeping local multi-key rotation and cooldowns (supports adding and removing multiple keys in `/search`).
- **`baseUrl` path level**: Provide only the origin or proxy prefix (for example `https://proxy.example.com`) without endpoint paths such as `/search`, `/extract`, or `/responses`; trailing version segments (`/v1`, `/v2`, `/v4`) are normalized automatically. For Cloudflare, point to the origin or `/client` (or `/client/v4`).
- **Credentials & environment variables**: Tencent Yuanbao uses the Service API KEY compatibility mode (`api.wsa.cloud.tencent.com/SearchPro`, Bearer `sk-...` key created under Console → Overview → Service API KEY, e.g. `${TENCENTCLOUD_WSA_APIKEY}`). Instances without usable credentials are marked as unconfigured and skipped automatically.
- **Baidu AI Search**: Uses a Qianfan AI Search Bearer API key (recommended `${BAIDU_API_KEY}`) with the default `qianfan.baidubce.com` search and fetch endpoints. It supports domain filters, the four `freshness` values, and only `markdown` or `text` for `web-fetch`.
- **Zhipu:** Use a Zhipu API key (for example `${ZHIPU_API_KEY}`) with the default `baseUrl` `https://open.bigmodel.cn`; Reader supports native `markdown` and `text` and always sends `no_cache: true`.
- **Kimi credentials:** Use a Moonshot API key (recommended `${MOONSHOT_API_KEY}`) for the Search Pro and Fetch endpoints at `api.moonshot.cn`.
- **Cloudflare OAuth:** Only enabled Cloudflare `sdk` instances using `bearer` without static `keys` use OAuth. An unresolved static key never falls back to OAuth. Each instance logs in, refreshes, and logs out independently. Instance IDs must not differ from a stored OAuth ID only by case. Reading configuration or testing a connection does not backfill an account.
- **Legacy authorization:** `search-oauth.json` migrates automatically only to a single eligible instance with no conflicting account. For multiple candidates, choose one with `/search migrate cloudflare <id>`; other instances require separate logins. Existing different or damaged credentials are never overwritten. Use `/search logout cloudflare @legacy` to revoke an unmigrated grant.
- **Cloudflare account:** Login backfills only the selected instance. An automatically filled `accountId` follows account changes on re-login. Unmarked literals in older configurations and `${VAR}` references remain manual bindings. Setting the account in the panel clears the `oauthBackfilledAccountId` marker. An unbound instance uses the token account; an unset explicit variable permits only custom endpoints without `{accountId}`.
- **Per-key call quota (`keyQuota`)**: Any instance can enforce a client-side per-key hard limit via `{ "limit": 2000, "period": "month" }`. Supported periods are calendar cycles (`day`, `week`, `month`, `year`) and fixed durations (`24h`, `7d`, `30d`, `2w`, etc.). Counters are persisted by SHA-256 key fingerprint in `search-usage.json` (mode `0600`) next to `search.json`. Because Tencent Yuanbao Search is postpaid and keeps billing past its free tier, `tencent` enables a default limit of `2000` calls per key per calendar month (set `keyQuota: false` to disable, or adjust/calibrate in `/search`). Exhausted keys are skipped for other keys in the pool; once all keys reach their limit, no upstream request is sent and failover advances to the next provider.
- **Shared quotas:** Upgrade every client, use the same local `search-usage.json`, and configure the same period for each shared key. Existing v1 counters remain valid. The private sibling `search-usage.json.lock.sqlite` is a lock file, not a usage database; leave it in place. Lock contention waits at most one second, and no lock is held across a network request. Each request reserves capacity on disk before dispatch. Success and timeout consume it; explicit failure and cancellation refund it. Storage or lock failures stop dispatch, and a local settlement failure never triggers a resend.
- **Older processes and locks:** Older pi processes do not recognize the new lock. After upgrading, restart any still-running older processes before concurrent configuration writes; new code cannot force an older process to participate in this lock.
- **Reconciliation:** The local ledger is not a provider bill. Calibration and reset in `/search` change only the confirmed usage for the current window; they do not release pending reservations. In-flight requests settle normally. If a client exits before settlement, its reservation occupies capacity until the window ends.
- **Advanced options**: Reorder search and fetch priority visually in `/search` (persisted as `defaultChain` and `fetchChain`), or configure `limits`, `failover` (including global `cooldownSeconds`, `retrySameInstance`, `maxAttempts`, and error-class rules), and per-instance `priority`, `concurrency`, `cooldownSeconds`, `retrySameInstance`, `timeoutMs`, `failover`, and `enabled`. Set `failover.cooldownSeconds` or an instance's `cooldownSeconds` to `0` to disable cooldown. An xAI instance supports setting `model` (default `grok-4.7`) and `xSearch: true` to always include `x_search` (disabled by default, independent of `quality`).
- **Attempts & cooldown skipping:** `failover.maxAttempts` is unset by default, trying all available candidates on the chain; when set, it must be a positive integer. Instances skipped because all keys are cooling or local key quotas are exhausted do not count toward `maxAttempts`; if every candidate on the chain is cooling, the earliest-expiring candidate is still tried as a fallback. `limits.maxPages` is accepted in the configuration but is not used by any of the three tools.

## Tools

All three tools use your effective chain by default: the search chain for searches, and the fetch chain for fetches and site maps. Set `provider` (a provider `preset` ID) only when requesting a particular provider. Only its available instances on that chain are tried, in order and under your failover settings. If none supports the request, the tool returns an error without sending a request.

Remove `instance` and `chain` from existing tool calls; both inputs are rejected. To test a specific instance, use `/search test <instance-id>`.

### `web-search`

| Parameter | Description |
| --- | --- |
| `query` | Required search query |
| `provider` | Optional; accepts any preset ID listed above |
| `limit` | Number of results, 1–20, default `10` |
| `domains` | Restrict results to these domains |
| `excludeDomains` | Exclude results from these domains |
| `freshness` | Time window: `day`, `week`, `month`, `year` |
| `contents` | Page content mode: `none`, `summary`, `markdown` |
| `answer` | Ask the provider for a synthesized answer (supported by select providers) |
| `quality` | Search depth or reasoning tier: `basic` (default), `advanced`, `deep` |
| `sourceMode` | Source scope: `public`, `authoritative`, `mixed` (unset by default) |
| `topic` | Search topic: `general`, `news` (unset by default) |
| `country` | Regional preference as an ISO 3166-1 alpha-2 code (e.g. `US`, `JP`); biases ranking only |

#### Cross-provider parameter mapping

- **Domain filters:** Firecrawl, xAI, and Tencent cannot combine `domains` with `excludeDomains`; Kimi supports only `domains` and rejects `excludeDomains` before the request. xAI accepts up to five domains in either list without truncation; Tencent accepts one included domain or up to five excluded domains. When a domain filter is set, xAI instances with `xSearch` enabled are skipped because X results cannot be filtered by website domain. Other xAI instances on the chain remain eligible.
- **Baidu AI Search limits:** `query` accepts at most 72 characters, with each Han character counting as two; `domains` accepts at most 100 sites; `block_websites` accepts at most 20 sites through `excludeDomains`; `day` covers today only, while `week`, `month`, and `year` use the native `search_recency_filter`.
- **Zhipu domain filtering:** only one `domains` entry is supported; `excludeDomains` is rejected before dispatch. `freshness` maps to the official time window, while `quality`, `sourceMode`, `topic`, and `country` record downgrade notes.
- **Search content:** `contents=markdown` skips Cloudflare Web Search, which returns page descriptions, and Zhipu Web Search, which does not return page content. These requirements are checked before sending a request; no extra fetch is made.

- **Quality (`quality`)**:

  | `quality` | Exa `type` | Tavily `search_depth` | xAI `reasoning.effort` |
  | --- | --- | --- | --- |
  | `basic` | `lite` | `basic` | `low` |
  | `advanced` | `auto` | `advanced` | `medium` |
  | `deep` | `deep` | `advanced` | `high` |

  Firecrawl, DeepSeek, Cloudflare, AnySearch, Kimi, Tencent, Baidu AI Search, and Zhipu do not expose a native quality parameter; the field is omitted and `advanced`/`deep` requests record a downgrade note in `notes`. Exa `lite` rejects live content parameters, so content requests automatically fall back to `auto` with a note.

- **Source scope (`sourceMode`)**: Tencent maps to its official `Mode` (`0` public web when unset or `public`, `1` authoritative vertical sources, `2` mixed). Other providers omit the field and add a downgrade note in `notes`; xAI injects it into the prompt as a soft constraint without adding `notes`.

- **Topic (`topic`)**: `general` behaves identically to unset; `news` maps to Tavily `topic: "news"`, Exa `category: "news"`, Firecrawl `sources: ["news"]` (reading `data.news`), and Tencent `Industry: "news"`. DeepSeek, Cloudflare, AnySearch, Kimi, and Baidu AI Search record a downgrade note; xAI applies a soft prompt constraint.

- **Regional preference (`country`)**: Validated as ISO 3166-1 alpha-2 and uppercased; invalid codes are rejected before sending any request. Maps natively to Exa `userLocation.country` and Firecrawl `country` (both bias ranking rather than hard-filtering). Tavily accepts only full country name enums, so the field is omitted with a downgrade note; DeepSeek, Cloudflare, AnySearch, Kimi, Tencent, and Baidu AI Search record a downgrade note; xAI applies a soft prompt constraint.

- **Live content**: Content is fetched live by default and cache age is not exposed as a tool argument. Tavily always sends `max_age_hours: 0`; Exa sends `contents.maxAgeHours: 0` for content and `/contents` calls; Firecrawl sends `maxAge: 0` for search scrapes and single-page scrapes; xAI steers toward current sources and applies `freshness` via prompt instructions; Zhipu Reader always sends `no_cache: true`.

### `web-fetch`

| Parameter | Description |
| --- | --- |
| `url` | Required HTTP(S) URL to fetch |
| `format` | `markdown` (default), `text`, `html`, `json`, `links`. Tavily, Baidu AI Search, and Zhipu return native `text`; Markdown-only instances are converted by the shared service when `text` is requested; `html` / `json` / `links` are fulfilled only by Firecrawl and Cloudflare, other instances on the chain are skipped |
| `schema` | JSON scrape schema; treated as `json` when given alone. Firecrawl and Cloudflare only |
| `provider` | Optional: `tavily`, `exa`, `firecrawl`, `deepseek`, `kimi`, `cloudflare`, `anysearch`, `zhipu`, `baidu` |

- **Baidu AI Search fetch:** Supports only `markdown` and native `text`; `html`, `json`, and `links` are unsupported.
- **Zhipu fetch:** Reader supports `markdown` and native `text`.

### `web-map`

| Parameter | Description |
| --- | --- |
| `url` | Required HTTP(S) URL to map |
| `instructions` | Mapping guidance; Tavily only. Firecrawl skips it and records a note |
| `limit` | Number of URLs, 1–100, default `50` |
| `provider` | Optional: `tavily`, `firecrawl` |

## Output & Failure Diagnostics

All three tools return `content` (model-facing text), `details` (TUI summary), and `structuredContent` (typed payload):

- **Success:** `providerUsed` identifies the provider, including on each search result. `degraded` is true when a candidate fails and another instance succeeds, even if a local key quota blocked the first request. Capability preselection and search quality adjustments are not failover. `notes` describes adjustments to search depth, result limits, and similar parameters.
- **Failure:** `error` gives a public explanation. Ordered `attempts` contain only failed requests (`provider`, `code`, optional `status`); a provider may occur more than once. `unattempted` lists candidates for which no request was sent (`provider`). Preselection, local blocks, and cancellation itself do not count as failed requests. On cancellation the text only reports cancellation; the structured result retains earlier failures.
- **Local diagnostics:** Instance IDs, skipped capabilities, and upstream error details stay in `details` and the TUI. Expand a successful result to inspect earlier failures, or use `/search` or `/search status` to see the last successful instance and each instance’s last error.

## Commands

```text
/search                     Open the interactive settings panel
/search status              Show instance status and search/fetch chains
/search test [id]           Run a live connectivity test request
/search login cloudflare [id]    Open the Cloudflare OAuth login dialog
/search logout cloudflare [id]   Revoke and remove the Cloudflare OAuth token for an instance
/search migrate cloudflare <id>  Move the legacy grant to the specified instance
```

## Files

| Path / Env Var | Purpose |
| --- | --- |
| `~/.pi/agent/search.json` | Default search configuration |
| `PI_SEARCH_CONFIG` | Overrides the configuration file path |
| `~/.pi/agent/search-oauth/<id>+<accountId>.json` | Per-instance OAuth token (`0700` directory, `0600` file) |
| `~/.pi/agent/search-oauth.lock.sqlite` | Short cross-process mutex for configuration and OAuth writes; contains no tokens |

## Development Checks

```bash
npm ci
npm run check
npm test
npm run pack:check
```

## License

MIT
