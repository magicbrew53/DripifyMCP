# dripify-mcp

A small remote MCP connector for the [Dripify Open API](https://api.dripify.com/) (LinkedIn automation), built for Claude. It holds one API key per person: each key is that person's LinkedIn (e.g. `james` and `laurent`), and every tool takes `account` to pick whose. It lets Claude:
- read LinkedIn replies and conversations
- browse and look up leads
- add leads to campaigns, with dry run by default
- tag, blacklist or resume leads
- set custom fields
- read campaign and team stats
- send a reply, only when explicitly enabled and explicitly asked

Next.js 15 route handler + [`mcp-handler`](https://github.com/vercel/mcp-handler) 2.x (stateless Streamable HTTP, no Redis). Deploys to Vercel as-is. Extracted from the Dripify connector in `instantly_mcp`, with lead-list, add-leads, custom-field and team tools added, a cross-account `find_lead`, and sending restrictable per account.

## Accounts

- `DRIPIFY_ACCOUNTS` is a JSON object of named keys: `{"james": "…", "laurent": "…"}`. Names are case-insensitive.
- Every tool takes `account`. It's required when more than one account is configured, and implied when there is only one.
- `find_lead` also accepts `account: "all"` and searches every account. Use it before adding anyone, so the same person is never worked from two LinkedIns.
- `SEND_ACCOUNTS` limits which accounts `reply_to_lead` may send from, e.g. `james` only. Empty means every account.
- A key can only see and act on its own account's leads, campaigns and conversations. Team endpoints show stats only, never teammates' leads. To work someone's outreach, add their key.
- Rate limits are per key: 60 requests/minute and 5,000/day each.

## Tools

| Tool | What it does | Writes? |
|---|---|---|
| `dripify_status` | Configured account names (never the keys), which accounts may send, last-seen rate-limit headroom per account. | no |
| `list_replies` | Conversations where the lead wrote last. Dripify has no inbox feed, so it scans leads (default: campaign PROCESSING_PAUSED) and checks each conversation. `max_checks` and `next_cursor` keep it inside 60 requests/min. | no |
| `get_conversation` | A lead's LinkedIn messages, oldest first (read live from LinkedIn). | no |
| `list_leads` | Browse leads by campaign, lead list, tag and/or status. Paged. | no |
| `get_lead` / `find_lead` | Full lead record plus recent activity; look up by email or LinkedIn URL. `find_lead` with `account: "all"` checks every account. | no |
| `list_custom_fields` / `set_custom_field` | The account's custom lead fields; set or clear one value on a lead (e.g. a personalized "Hook" used in templates). | no / yes |
| `list_tags` / `tag_lead` | Tags are Dripify's only lead state. Add or remove them on one or many leads, creating tags on demand. **Tags need Dripify's Advanced plan** (403 otherwise). | no / yes |
| `stop_lead` | Blacklist (stop everything), whitelist, or resume paused campaigns. | yes |
| `list_campaigns` | Campaigns, optionally with statistics (status breakdown, acceptance and reply rates). | no |
| `list_lead_lists` | A campaign's lead lists (find a "Paste profile URLs" list to append to). | no |
| `add_leads_to_campaign` | Adds LinkedIn profiles to a campaign as a **new** lead list, with optional custom field values per lead. **Defaults to `dry_run: true`**: it validates and returns what it would add. A second call with `dry_run: false` adds them, and only after the user approves. Up to 1000 per call. | yes |
| `add_leads_to_list` | Appends to an existing "Paste profile URLs" list. Same dry-run rule. | yes |
| `list_teams` / `list_team_members` | Teams with statistics; members with per-person stats (team OWNER or MANAGER only). | no |
| `probe` | Raw samples, used to read undocumented enums before trusting them. | no |
| `reply_to_lead` | **Sends** a LinkedIn message into an existing conversation, from the named account's LinkedIn (this pauses the lead's campaign). Present only when `SEND_ENABLED=true`, only for accounts in `SEND_ACCOUNTS` (if set), and only on an explicit "send" from the user. | yes, sends |

Adding leads to an **active** campaign makes Dripify start working them from your LinkedIn (profile views, connection requests, messages). That's why the add tools dry-run by default and their descriptions tell Claude to add only after explicit approval. The API cannot turn campaigns on or off.

Limits per key: 60 requests/minute and 5,000 per day. 429s are waited out automatically (honoring `Retry-After`, capped at 30 s). Long scans stop themselves at about 40 s and return a `next_cursor`, so the call stays inside Vercel's 60 s function limit.

## Deploy (Vercel)

1. Push this repo to GitHub and import it into Vercel as a Next.js project. The defaults are fine.
2. Set these environment variables (Production):
   - `DRIPIFY_ACCOUNTS`: `{"james": "<key>", "laurent": "<key>"}`. Each person generates their own key in Dripify under Settings → Integrations → API Key → Generate. Requires the Advanced or Pro plan.
   - `MCP_PATH_SECRET`: generate with `openssl rand -hex 32`. It must be at least 16 characters or the route refuses to serve.
   - `SEND_ENABLED`: `true` exposes `reply_to_lead`; any other value hides it.
   - `SEND_ACCOUNTS`: optional, e.g. `james`. Limits which accounts may send. Empty means every account.
   - `DRIPIFY_API_KEY` + `DRIPIFY_ACCOUNT_LABEL`: optional single-key fallback, used as one more account.
3. Deploy. The connector URL is:

   ```
   https://<your-deployment>.vercel.app/<MCP_PATH_SECRET>/mcp
   ```

   Any other path returns 404, including `/mcp` without the secret.

## Add to Claude

Claude → Settings → Connectors → Add custom connector. Paste the URL above and name the connector (e.g. "Dripify (James + Laurent)"). There's no OAuth: the secret in the path is the credential, so treat the URL like a password. To rotate it, change `MCP_PATH_SECRET` in Vercel, redeploy, and update the connector URL.

## Verify after deploy

```bash
URL="https://<deployment>/<secret>/mcp"
H=(-H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream')
curl -s -X POST "$URL" "${H[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"dripify_status","arguments":{}}}'
curl -s -X POST "$URL" "${H[@]}" -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_campaigns","arguments":{"account":"james","with_stats":true}}}'
curl -s -X POST "$URL" "${H[@]}" -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_campaigns","arguments":{"account":"laurent"}}}'
curl -s -X POST "$URL" "${H[@]}" -d '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"probe","arguments":{"account":"laurent"}}}'
```

The second and third calls should return each person's real campaigns. A `401` means the key is wrong; a `403` or `404` on everything means the plan doesn't include the Open API.

## Local

```bash
cp .env.example .env.local   # fill in
npm install
npm run dev                  # http://localhost:3000/<secret>/mcp
npm run typecheck
```

## Notes

- Verified enums (from the multi-account build): message `direction` is `LEAD` or `SENDER`; `sequenceEventType` includes `CONNECT_SENT`, `MESSAGE_SENT`, `MESSAGE_RESPONDED` and `PROFILE_VIEWED`. Run `probe` once on a new account to confirm.
- LinkedIn URLs passed to `add_leads_*` and `find_lead` are normalized to `https://www.linkedin.com/in/<slug>/`. Encoded ids (`/in/ACwAA…`) pass through unchanged; Dripify may or may not resolve them, so prefer public slugs when you have them.
- A 404 from Dripify is ambiguous by design: missing, belonging to another account, or Open API disabled. Lists return 200 with an empty array instead.
