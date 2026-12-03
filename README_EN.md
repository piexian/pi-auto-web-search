# pi-auto-web-search

[中文](./README.md) | English

A search extension for the pi coding agent. It registers `web-search`, `web-fetch`, and `/search`.

## Features

| Feature | Support |
| --- | --- |
| Multi-provider search | Yes |
| Search and fetch chains | Yes |
| Credential pools, cooldowns, and failover | Yes |
| Direct, pool, and proxy modes | Yes |
| JSONC configuration and environment variables | Yes |
| TUI settings panel | Yes |
| Cloudflare OAuth PKCE | Yes |

## Providers

| Provider | Preset | `web-search` | `web-fetch` | Notes |
| --- | --- | --- | --- | --- |
| Exa | `exa` | Yes | Yes | `/search`, `/contents` |
| Firecrawl | `firecrawl` | Yes | Yes | `/v2/search`, `/v2/scrape` |
| AnySearch | `anysearch` | Yes | Yes | Anonymous access available |
| Tencent Yuanbao | `tencent` | Yes | No | SearchPro; 10/20 result tiers |
| Tavily | `tavily` | Yes | Yes | `/search`, `/extract` |
| Cloudflare | `cloudflare` | Yes | Yes | Web Search, Browser Rendering |
| DeepSeek | `deepseek` | Yes | Yes | Search, Fetch |
| xAI | `xai` | Yes | No | Responses API `web_search` |

`web-fetch` supports `markdown` and `text`. xAI uses Responses API `web_search`; an instance with `xSearch: true` also adds `x_search`, regardless of `quality`.

## Installation

```bash
pi install npm:pi-auto-web-search
```

Or install from git:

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

The default configuration file is `~/.pi/agent/search.json`. Set `PI_SEARCH_CONFIG` to use another path. The file uses JSONC; comments, BOM, and line endings are preserved when it is written.

Minimal anonymous configuration:

```json
{
  "instances": [
    { "id": "anysearch", "preset": "anysearch", "mode": "sdk", "keys": [] }
  ]
}
```

Credential-based instances use environment variables:

```json
{
  "instances": [
    { "id": "tavily", "preset": "tavily", "mode": "sdk", "keys": ["${TAVILY_API_KEY}"] },
    { "id": "xai", "preset": "xai", "mode": "sdk", "keys": ["${XAI_API_KEY}"], "model": "grok-4.7" },
    {
      "id": "tencent",
      "preset": "tencent",
      "mode": "sdk",
      "keys": ["${TENCENTCLOUD_SECRET_ID}:${TENCENTCLOUD_SECRET_KEY}"],
      "token": "${TENCENTCLOUD_SESSION_TOKEN}"
    },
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

Tencent credentials use one `SecretId:SecretKey` entry. Temporary credentials may add `token`. Missing credentials mark an instance as unconfigured.

Use `sdk`, `pool`, or `proxy` for `mode`. `pool` and `proxy` require `baseUrl`. `defaultChain` and `fetchChain` set chain order. Other options include `limits`, `failover`, `priority`, `concurrency`, `cooldownSeconds`, and `enabled`. An xAI instance can set `xSearch: true` to always add `x_search`; the default is `false`.

## Tool Parameters

### `web-search`

| Parameter | Description |
| --- | --- |
| `query` | Required search query |
| `instance` | Select an instance |
| `chain` | Override the instance order for one call |
| `limit` | 1–20, default 10 |
| `domains` | Allowed domains |
| `excludeDomains` | Excluded domains |
| `freshness` | `day`, `week`, `month`, `year` |
| `contents` | `none`, `summary`, `markdown` |
| `answer` | Request a provider-generated answer |
| `quality` | `basic`, `advanced`, or `deep`, default `basic`; each provider maps it to its own field |
| `sourceMode` | `public`, `authoritative`, or `mixed`, unset by default; Tencent maps it to the official `Mode`, other providers have no native field |
| `topic` | `general` or `news`, unset by default; `news` maps to each provider's news entry |
| `country` | ISO 3166-1 alpha-2 code, unset by default; a regional preference for results, not a hard filter |

Quality mapping:

| `quality` | Exa `type` | Tavily `search_depth` | xAI `reasoning.effort` |
| --- | --- | --- | --- |
| `basic` | `lite` | `basic` | `low` |
| `advanced` | `auto` | `advanced` | `medium` |
| `deep` | `deep` | `advanced` | `high` |

Firecrawl, DeepSeek, Cloudflare, AnySearch, and Tencent have no quality field: the parameter is omitted from the request, and `advanced` or `deep` is reported as a downgrade in `notes`. Exa `lite` rejects `contents.maxAgeHours`, so requesting content omits `type` and uses `auto`, with the downgrade noted as well.

Source-mode mapping:

| `sourceMode` | Tencent `Mode` |
| --- | --- |
| unset | `0` |
| `public` | `0` |
| `authoritative` | `1` |
| `mixed` | `2` |

Tencent maps `Mode` with the official meaning: `0` public web, `1` authoritative vertical sources, `2` mixed; unset still requests `0`. Other providers have no source-mode field, so the parameter is omitted, results are returned as usual, and the downgrade is reported in `notes`; xAI only writes the source mode into the prompt as a soft constraint and adds no `notes` entry.

Topic mapping:

| `topic` | Tavily `topic` | Exa `category` | Firecrawl `sources` | Tencent `Industry` |
| --- | --- | --- | --- | --- |
| unset | omitted | omitted | `["web"]` | omitted |
| `general` | omitted | omitted | `["web"]` | omitted |
| `news` | `news` | `news` | `["news"]` | `news` |

`general` is the same as unset: every provider keeps its own default topic and no extra field is sent. The Firecrawl `news` source returns results in `data.news`, with the summary in `snippet` and the publish date in `date`. DeepSeek, Cloudflare, and AnySearch have no topic field, so the parameter is omitted and `query` is left untouched, with `news` reported as a downgrade in `notes`; xAI only writes the news topic into the prompt as a soft constraint and adds no `notes` entry.

Country mapping:

| `country` | Exa `userLocation` | Firecrawl `country` | Tavily `country` |
| --- | --- | --- | --- |
| unset | omitted | omitted | omitted |
| `JP` | `{ "country": "JP" }` | `JP` | omitted, full country names only |

`country` is validated as an ISO 3166-1 alpha-2 code and normalized to upper case; an invalid value is rejected without sending a request. It only expresses a regional preference: Exa `userLocation.country` localizes results and Firecrawl `country` geo-weights them, neither is a hard regional filter, and Exa `lite` accepts `userLocation` as well. Tavily `country` only accepts an enum of full country names (for example `united states`) and only applies when `topic=general`, so the field is omitted and the downgrade is reported in `notes`. DeepSeek, Cloudflare, AnySearch, and Tencent have no country field: the parameter is omitted, `query` is left untouched, and the downgrade is reported in `notes`; xAI only writes the country into the prompt as a soft constraint and adds no `notes` entry.

### Live content

Content is fetched live by default and the cache age is not exposed as a tool parameter. Tavily always sends `max_age_hours: 0`; Exa sends `contents.maxAgeHours: 0` whenever content is requested, including `/contents` fetches; Firecrawl sends `maxAge: 0` (milliseconds) in search `scrapeOptions` and in single-page `scrape`, overriding the 2-day default cache. xAI has no publish-date field, so `freshness` and the preference for current sources go into the prompt; the instance is not skipped and no `notes` entry is added.

### `web-fetch`

| Parameter | Description |
| --- | --- |
| `url` | Required HTTP(S) URL |
| `format` | `markdown` or `text`, default `markdown` |
| `instance` | Select an instance |

Bodies longer than 12,000 characters are truncated with a marker.

## Output

Both tools return `content`, `details`, and `structuredContent`. In `structuredContent`, `instance` and `providerUsed` name the instance and provider that actually answered, and every search result carries the same two fields; `details` drives the TUI summary and shows the instance and provider; `degraded` means the chain switched instances and `notes` records why a parameter was downgraded.

A failure returns `isError`: the text lists each attempt as an attempt chain with instance, provider, and error class, and `structuredContent` carries `error`, the ordered `attempts` (`instance`, `provider`, `code`, `status`, `message`), and `unattempted` (`instance`, `provider`). Configuration or parameter errors send no request, so `attempts` stays empty and no provider is invented; a cancelled request reports only a cancellation message and never appears in the attempt chain.

## Commands

```text
/search               Open the settings panel
/search status        Show instance status and both chains
/search test [instance]  Send one real request
```

## Files

| File | Purpose |
| --- | --- |
| `~/.pi/agent/search.json` | Search configuration |
| `PI_SEARCH_CONFIG` | Overrides the configuration path |
| `~/.pi/agent/search-oauth.json` | Cloudflare OAuth tokens, mode 0600 |

## Checks

```bash
npm ci
npm run check
npm test
npm run pack:check
```

## License

MIT
