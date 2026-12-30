import { z } from "zod";
import {
  DripifyError, LEAD_STATUSES, NewLead, accountNames, resolveAccount, addLeadsToCampaign, addLeadsToList, blacklistLead, campaignStats, clearCustomField, createTag,
  fullName, getActivity, getConversation, getLead, isLeadDirection, listCampaigns, listCustomFields, listLeadLists, listLeads, listMessages,
  listTags, listTeamMembers, listTeams, rateLimitState, rateLimitWaits, resetRateLimitWaits, resumeLead, searchLeads, sendMessage, setCustomField,
  tagLeads, untagLeads,
} from "./dripify";

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
type RegisterTool = (name: string, def: { title: string; description: string; inputSchema: z.ZodTypeAny }, handler: (args: any) => Promise<ToolResult>) => void;
type ServerLike = { registerTool: RegisterTool };

const ok = (data: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
function fail(err: unknown): ToolResult {
  if (err instanceof DripifyError) {
    const hint =
      err.status === 401 ? "API key rejected." :
      err.status === 403 ? "This Dripify plan does not include this part of the Open API (tags need Advanced)." :
      err.status === 404 ? "Not found — or the Open API is disabled for this account, or the item belongs to another account." :
      err.status === 409 ? "Conflict — e.g. the custom field is archived." :
      err.status === 429 ? `Rate limited; retry after ${err.retryAfter ?? 60}s.` : "";
    return { content: [{ type: "text", text: JSON.stringify({ error: err.message, status: err.status, hint, retry_after: err.retryAfter }) }], isError: true };
  }
  return { content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }], isError: true };
}
const sendEnabled = () => (process.env.SEND_ENABLED ?? "").toLowerCase() === "true";
/** Accounts allowed to send. SEND_ACCOUNTS (comma list) narrows it; empty = every configured account. */
const sendAccounts = (): string[] => {
  if (!sendEnabled()) return [];
  const only = (process.env.SEND_ACCOUNTS ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  return only.length ? accountNames().filter((n) => only.includes(n)) : accountNames();
};
const A = (args: any): string => resolveAccount(args?.account);
const accountArg = () => z.string().optional().describe(`Which Dripify account — whose LinkedIn (one of: ${accountNames().join(", ") || "none configured"}). Required when more than one is configured. Never act on one person's account when the user meant the other's.`);
const trim = (s: string | null | undefined, n = 1200) => (s ?? "").replace(/\r/g, "").trim().slice(0, n);
const listItems = <T,>(r: T[] | { items?: T[] }): T[] => (Array.isArray(r) ? r : r.items ?? []);

// LinkedIn profile URL → the form Dripify accepts. Encoded ids (/in/ACwAA…) are passed through unchanged.
function normLinkedIn(u: string): string {
  const s = u.trim();
  const m = s.match(/linkedin\.com\/in\/([^/?#]+)/i);
  return m ? `https://www.linkedin.com/in/${m[1]}/` : s;
}

const leadInput = z.object({
  linkedin_url: z.string().optional().describe("LinkedIn profile URL (https://www.linkedin.com/in/…). Give this or public_id."),
  public_id: z.string().optional().describe("LinkedIn public id (the slug after /in/). Give this or linkedin_url."),
  custom_fields: z.record(z.string(), z.string()).optional().describe("Custom field values by field NAME or id (see list_custom_fields), e.g. {\"Hook\": \"Your post on …\"}. Max 1000 chars each."),
});

async function buildLeads(account: string, leads: Array<z.infer<typeof leadInput>>): Promise<{ items: NewLead[]; problems: string[] }> {
  const needFields = leads.some((l) => l.custom_fields && Object.keys(l.custom_fields).length);
  const fields = needFields ? listItems(await listCustomFields(account)) : [];
  const problems: string[] = [];
  const items: NewLead[] = [];
  leads.forEach((l, i) => {
    if (!!l.linkedin_url === !!l.public_id) { problems.push(`lead ${i + 1}: give exactly one of linkedin_url or public_id`); return; }
    const out: NewLead = l.linkedin_url ? { linkedinUrl: normLinkedIn(l.linkedin_url) } : { publicId: l.public_id!.trim() };
    const cf: Array<{ customLeadFieldId: string; value: string }> = [];
    for (const [k, v] of Object.entries(l.custom_fields ?? {})) {
      const f = fields.find((x) => x.id === k || x.name.toLowerCase() === k.toLowerCase());
      if (!f) { problems.push(`lead ${i + 1}: no custom field named '${k}'`); continue; }
      if (v.length > 1000) { problems.push(`lead ${i + 1}: value for '${k}' is over 1000 characters`); continue; }
      cf.push({ customLeadFieldId: f.id, value: v });
    }
    if (cf.length) out.customFields = cf;
    items.push(out);
  });
  return { items, problems };
}

export function registerDripifyTools(server: ServerLike) {
  server.registerTool(
    "dripify_status",
    { title: "Connector status", description: "Which Dripify accounts are configured (by name — whose LinkedIn each is; never the keys), which accounts may send, and the last-seen rate-limit headroom per account.", inputSchema: z.object({}) },
    async () => ok({ accounts: accountNames(), send_enabled_for: sendAccounts(), limits: "60 requests/min and 5,000/day per account key", rate_limit_remaining: Object.fromEntries(accountNames().map((n) => [n, rateLimitState[n]?.remaining ?? null])) }),
  );

  // ---------- Reading conversations ----------
  server.registerTool(
    "list_replies",
    {
      title: "LinkedIn conversations waiting on us",
      description:
        "Finds leads whose LinkedIn conversation's last message is from the lead (they wrote, we have not answered). Dripify has no inbox feed, so this scans leads — by default those whose campaign is PROCESSING_PAUSED (Dripify pauses a lead when they reply) — and reads each one's conversation header (one request per lead; `since_days` is applied to the conversation's last-message time). Message text is fetched only for hits. Stops at `max_checks` and returns `next_cursor`; keep calling with it until next_cursor is null. Read-only.",
      inputSchema: z.object({ account: accountArg(),
        since_days: z.number().int().min(1).max(365).default(7).describe("Only conversations whose last message is within this many days."),
        status: z.enum(LEAD_STATUSES).optional().describe("Lead-in-campaign status to scan. Default PROCESSING_PAUSED; use PROCESSING_ENDED for finished sequences."),
        campaign_id: z.string().optional(),
        tag_id: z.string().optional().describe("Scan only leads carrying this tag."),
        max_checks: z.number().int().min(5).max(50).default(40).describe("Conversation lookups per call. The call also stops itself at ~40 s; 429s are waited out automatically."),
        cursor: z.string().optional().describe("Continue a previous scan (its returned next_cursor)."),
        include_answered: z.boolean().default(false).describe("Also return recent conversations where we wrote last."),
      }),
    },
    async (args) => {
      try {
        resetRateLimitWaits();
        const started = Date.now();
        const sinceMs = Date.now() - args.since_days * 86400000;
        const out: unknown[] = [];
        const [c0, skip0] = (args.cursor ?? "").split("|");
        let cursor: string | undefined = c0 || undefined;
        let skip = Number(skip0) || 0;
        let checks = 0, scanned = 0, noConversation = 0, olderThanSince = 0;
        let nextCursor: string | null = null;
        outer: while (true) {
          const page = await listLeads(A(args), { status: args.status ?? "PROCESSING_PAUSED", campaignId: args.campaign_id, tagId: args.tag_id, cursor, limit: 100 });
          const items = page.items ?? [];
          for (let i = skip; i < items.length; i++) {
            const l = items[i];
            if (checks >= args.max_checks || Date.now() - started > 40000) { nextCursor = `${cursor ?? ""}|${i}`; break outer; }
            scanned++; checks++;
            let conv;
            try { conv = await getConversation(A(args), String(l.id)); } catch (err) { if (err instanceof DripifyError && err.status === 404) { noConversation++; continue; } throw err; }
            const lastAt = Date.parse(conv.lastMessage?.createdAt ?? conv.updatedAt ?? "");
            if (Number.isFinite(lastAt) && lastAt < sinceMs) { olderThanSince++; continue; }
            const theirs = isLeadDirection(conv.lastMessage?.direction);
            if (!theirs && !args.include_answered) continue;
            const ms = (await listMessages(A(args), conv.conversationId)).items ?? [];
            const latestTheirs = ms.find((m) => isLeadDirection(m.direction));
            const latestOurs = ms.find((m) => !isLeadDirection(m.direction));
            out.push({
              lead_id: String(l.id), conversation_id: conv.conversationId, name: fullName(l), occupation: l.occupation ?? null, location: l.location ?? null,
              linkedin_url: l.linkedinProfileUrl ?? null, tags: (l.tags ?? []).map((t) => t.name), last_sequence_action: l.lastAction ?? null,
              waiting_on_us: theirs, unread: conv.read === false, unread_count: conv.unreadCount ?? 0, last_message_at: conv.lastMessage?.createdAt ?? null,
              text: trim(latestTheirs?.message), their_message_at: latestTheirs?.createdAt ?? null,
              our_last: trim(latestOurs?.message, 600), our_last_at: latestOurs?.createdAt ?? null,
            });
          }
          skip = 0;
          if (!page.nextCursor) break;
          cursor = page.nextCursor;
        }
        return ok({ count: out.length, scanned, no_conversation: noConversation, older_than_since: olderThanSince, next_cursor: nextCursor, rate_limit_waits: rateLimitWaits.count, seconds: Math.round((Date.now() - started) / 1000), items: out });
      } catch (err) { return fail(err); }
    },
  );

  server.registerTool(
    "get_conversation",
    { title: "Conversation messages", description: "Every message in a lead's LinkedIn conversation, oldest first (up to `pages` × 20). Read live from LinkedIn. Read-only.", inputSchema: z.object({ account: accountArg(), lead_id: z.string().optional(), conversation_id: z.string().optional(), pages: z.number().int().min(1).max(5).default(2) }) },
    async (args) => {
      try {
        let cid = args.conversation_id;
        if (!cid) { if (!args.lead_id) throw new Error("lead_id or conversation_id is required"); cid = (await getConversation(A(args), args.lead_id)).conversationId; }
        const all: unknown[] = []; let cursor: string | undefined;
        for (let i = 0; i < args.pages; i++) {
          const p = await listMessages(A(args), cid!, cursor);
          for (const m of p.items ?? []) all.push({ event_id: m.eventId, at: m.createdAt, direction: m.direction, them: isLeadDirection(m.direction), text: trim(m.message, 4000), subject: m.subject ?? null, attachments: (m.attachments ?? []).map((a) => a.name) });
          if (!p.nextCursor || !(p.items ?? []).length) break;
          cursor = p.nextCursor;
        }
        all.reverse();
        return ok({ conversation_id: cid, message_count: all.length, messages: all });
      } catch (err) { return fail(err); }
    },
  );

  // ---------- Leads ----------
  server.registerTool(
    "list_leads",
    {
      title: "List leads",
      description: "Browse leads, filtered by campaign, lead list, tag and/or lead-in-campaign status (if lead_list_id and campaign_id are both given, the list wins). One page per call; pass next_cursor back to continue. Read-only.",
      inputSchema: z.object({ account: accountArg(),
        campaign_id: z.string().optional(), lead_list_id: z.string().optional(), tag_id: z.string().optional(),
        status: z.enum(LEAD_STATUSES).optional(), cursor: z.string().optional(), limit: z.number().int().min(1).max(100).default(50),
      }),
    },
    async (args) => {
      try {
        const p = await listLeads(A(args), { campaignId: args.campaign_id, leadListId: args.lead_list_id, tagId: args.tag_id, status: args.status, cursor: args.cursor, limit: args.limit });
        return ok({
          count: (p.items ?? []).length, next_cursor: p.nextCursor ?? null,
          leads: (p.items ?? []).map((l) => ({ lead_id: l.id, name: fullName(l), occupation: l.occupation ?? null, location: l.location ?? null, linkedin_url: l.linkedinProfileUrl ?? null, blacklisted: !!l.blacklisted, last_action: l.lastAction ?? null, tags: (l.tags ?? []).map((t) => t.name) })),
        });
      } catch (err) { return fail(err); }
    },
  );

  server.registerTool(
    "get_lead",
    { title: "Lead details", description: "Full lead record: name, title, company, location, emails, phone, campaigns and their statuses, tags. Plus the last 10 activity events. Read-only.", inputSchema: z.object({ account: accountArg(), lead_id: z.string() }) },
    async (args) => {
      try {
        const l = await getLead(A(args), args.lead_id);
        let activity: unknown[] = [];
        try { activity = ((await getActivity(A(args), args.lead_id, undefined, 10)).items ?? []).map((a) => ({ at: a.createdAt, type: a.sequenceEventType, campaign: a.campaignName, error: a.error })); } catch { /* optional */ }
        return ok({ lead_id: l.id, name: fullName(l), title: l.title ?? l.occupation ?? null, company: l.company ?? null, location: l.location ?? null, city: l.city ?? null, country: l.country ?? null, website: l.website ?? null, linkedin_url: l.linkedinProfileUrl ?? null, email: l.email ?? l.emailManual ?? l.emailAlternative ?? null, phone: l.phone ?? null, blacklisted: !!l.blacklisted, campaigns: l.leadInCampaigns ?? [], tags: (l.tags ?? []).map((t) => ({ id: t.id, name: t.name })), updated_at: l.updatedAt ?? null, activity });
      } catch (err) { return fail(err); }
    },
  );

  server.registerTool(
    "find_lead",
    {
      title: "Find a lead",
      description: "Look a lead up by email or LinkedIn URL (dedupe before adding, CRM matching). Pass account=\"all\" to check every configured account at once — use that before adding anyone, so the same person is never worked from two LinkedIns. Read-only.",
      inputSchema: z.object({ account: z.string().optional().describe(`Account name, or "all" to search every configured account (${accountNames().join(", ") || "none configured"}).`), email: z.string().email().optional(), linkedin_url: z.string().url().optional() }),
    },
    async (args) => {
      try {
        if (!args.email && !args.linkedin_url) throw new Error("email or linkedin_url is required");
        const body = { email: args.email, linkedinUrl: args.linkedin_url ? normLinkedIn(args.linkedin_url) : undefined };
        const targets = (args.account ?? "").trim().toLowerCase() === "all" ? accountNames() : [A(args)];
        const results: unknown[] = [];
        for (const acct of targets) {
          try {
            const items = listItems((await searchLeads(acct, body)) as any) as any[];
            for (const l of items) results.push({ account: acct, lead_id: l.id, name: fullName(l), company: l.company ?? null, title: l.title ?? l.occupation ?? null, linkedin_url: l.linkedinProfileUrl ?? null, email: l.email ?? null, campaigns: l.leadInCampaigns ?? [] });
          } catch (err) { if (targets.length === 1) throw err; results.push({ account: acct, error: err instanceof Error ? err.message : String(err) }); }
        }
        return ok({ searched: targets, count: results.filter((r: any) => !r.error).length, leads: results });
      } catch (err) { return fail(err); }
    },
  );

  server.registerTool(
    "list_custom_fields",
    { title: "Custom lead fields", description: "The account's custom lead fields (id, name), e.g. a 'Hook' field used in message templates. Read-only.", inputSchema: z.object({ account: accountArg() }) },
    async (args) => { try { return ok({ fields: listItems(await listCustomFields(A(args))).map((f) => ({ id: f.id, name: f.name })) }); } catch (err) { return fail(err); } },
  );

  server.registerTool(
    "set_custom_field",
    { title: "Set or clear a custom field on a lead", description: "Sets (or with `clear`, removes) one custom field value on one lead. Field by name or id. Only after the user approved it.", inputSchema: z.object({ account: accountArg(), lead_id: z.string(), field: z.string().describe("Field name or id (see list_custom_fields)."), value: z.string().max(1000).optional(), clear: z.boolean().default(false) }) },
    async (args) => {
      try {
        const f = listItems(await listCustomFields(A(args))).find((x) => x.id === args.field || x.name.toLowerCase() === args.field.toLowerCase());
        if (!f) throw new Error(`No custom field named '${args.field}'`);
        if (args.clear) await clearCustomField(A(args), args.lead_id, f.id);
        else { if (args.value === undefined) throw new Error("value is required unless clear is true"); await setCustomField(A(args), args.lead_id, f.id, args.value); }
        return ok({ lead_id: args.lead_id, field: f.name, cleared: !!args.clear, value: args.clear ? null : args.value });
      } catch (err) { return fail(err); }
    },
  );

  // ---------- Tags and lead state ----------
  server.registerTool(
    "list_tags",
    { title: "Tags", description: "Account tags (id, name). Tags are how a lead's state is recorded in Dripify (it has no interest status). Read-only.", inputSchema: z.object({ account: accountArg() }) },
    async (args) => { try { const r = await listTags(A(args), A(args)); return ok({ tags: (r.items ?? []).map((t) => ({ id: t.id, name: t.name })) }); } catch (err) { return fail(err); } },
  );
  server.registerTool(
    "tag_lead",
    { title: "Add or remove tags on leads", description: "Applies and/or removes tags on one or more leads (tag names or ids; `create_missing` creates new tag names). Only after the user approved it.", inputSchema: z.object({ account: accountArg(), lead_ids: z.array(z.string()).min(1).max(1000), add: z.array(z.string()).default([]).describe("Tag names or ids to add."), remove: z.array(z.string()).default([]).describe("Tag names or ids to remove."), create_missing: z.boolean().default(false) }) },
    async (args) => {
      try {
        const existing = (await listTags(A(args), A(args))).items ?? [];
        const resolve = async (names: string[], create: boolean) => {
          const ids: string[] = [];
          for (const n of names) {
            const hit = existing.find((t) => t.id === n || t.name.toLowerCase() === n.toLowerCase());
            if (hit) ids.push(hit.id);
            else if (create) { const c = await createTag(A(args), n); existing.push(c); ids.push(c.id); }
            else throw new Error(`No tag named '${n}' (set create_missing to create it)`);
          }
          return ids;
        };
        const addIds = await resolve(args.add, args.create_missing), removeIds = await resolve(args.remove, false);
        if (addIds.length) await tagLeads(A(args), args.lead_ids, addIds);
        if (removeIds.length) await untagLeads(A(args), args.lead_ids, removeIds);
        return ok({ lead_ids: args.lead_ids, added: addIds, removed: removeIds });
      } catch (err) { return fail(err); }
    },
  );

  server.registerTool(
    "stop_lead",
    { title: "Blacklist or resume a lead", description: "`blacklist` stops every Dripify action for the lead (use for 'not interested' / 'stop messaging me'); `whitelist` lifts it; `resume` restarts the lead's paused campaigns (Dripify pauses on reply and on our send). Only after the user approved it.", inputSchema: z.object({ account: accountArg(), lead_id: z.string(), action: z.enum(["blacklist", "whitelist", "resume"]) }) },
    async (args) => {
      try {
        if (args.action === "resume") await resumeLead(A(args), args.lead_id); else await blacklistLead(A(args), args.lead_id, args.action === "blacklist");
        return ok({ lead_id: args.lead_id, action: args.action, done: true });
      } catch (err) { return fail(err); }
    },
  );

  // ---------- Campaigns and lead lists ----------
  server.registerTool(
    "list_campaigns",
    { title: "Campaigns", description: "Campaigns (id, name, status). With `with_stats`, each campaign's statistics (total and contacted leads, status breakdown, acceptance rate, reply rate). Read-only.", inputSchema: z.object({ account: accountArg(), with_stats: z.boolean().default(false), team_member_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional().describe("Show this team member's campaigns instead (user_id from list_team_members). Works only with a team OWNER's or MANAGER's key.") }) },
    async (args) => {
      try {
        const out: unknown[] = []; let cursor: string | undefined;
        do {
          const r = await listCampaigns(A(args), cursor, args.team_member_id);
          for (const c of r.items ?? []) {
            let stats: unknown = undefined;
            if (args.with_stats) { try { stats = await campaignStats(A(args), c.id, args.team_member_id); } catch (err) { stats = { error: err instanceof Error ? err.message : String(err) }; } }
            out.push({ id: c.id, name: c.name, status: c.status ?? null, locked: c.locked ?? null, created_at: c.createdAt ?? null, ...(stats !== undefined ? { stats } : {}) });
          }
          cursor = r.nextCursor ?? undefined;
        } while (cursor);
        return ok({ count: out.length, campaigns: out });
      } catch (err) { return fail(err); }
    },
  );

  server.registerTool(
    "list_lead_lists",
    { title: "A campaign's lead lists", description: "Lead lists inside a campaign (id, name, total leads, collection status). Use a 'Paste profile URLs' list id with add_leads_to_list. Read-only.", inputSchema: z.object({ account: accountArg(), campaign_id: z.string(), cursor: z.string().optional() }) },
    async (args) => {
      try {
        const p = await listLeadLists(A(args), args.campaign_id, args.cursor);
        return ok({ count: (p.items ?? []).length, next_cursor: p.nextCursor ?? null, lead_lists: (p.items ?? []).map((l) => ({ id: l.id, name: l.name, total_leads: l.totalLeadsCount ?? null, to_collect: l.leadsNumberToCollect ?? null, search_status: l.searchStatus ?? null, created_at: l.createdAt ?? null })) });
      } catch (err) { return fail(err); }
    },
  );

  const addDesc =
    "If the campaign is active, Dripify starts working these leads from your LinkedIn (profile views, connection requests, messages per the campaign's sequence). So: run with dry_run=true first (the default), show the user the validated list, and call again with dry_run=false ONLY after the user has explicitly approved adding these exact people. Never from a scheduled run on its own initiative. Up to 1000 leads per call; duplicates inside the request are collapsed. Run find_lead with account=\"all\" first to skip people already in either account — one person should never be worked from two LinkedIns.";
  server.registerTool(
    "add_leads_to_campaign",
    {
      title: "Add leads to a campaign (creates a new lead list)",
      description: "Adds LinkedIn profiles to a campaign as a NEW lead list (Dripify never appends here — use add_leads_to_list for that). Optional custom field values per lead (e.g. a personalized hook). " + addDesc,
      inputSchema: z.object({ account: accountArg(), campaign_id: z.string(), list_name: z.string().max(120).optional().describe("Name for the new lead list, e.g. 'L&D batch 1 — wk of 2 Nov'."), leads: z.array(leadInput).min(1).max(1000), dry_run: z.boolean().default(true) }),
    },
    async (args) => {
      try {
        const { items, problems } = await buildLeads(A(args), args.leads);
        if (problems.length) return ok({ added: false, problems, valid_count: items.length });
        if (args.dry_run) return ok({ dry_run: true, campaign_id: args.campaign_id, list_name: args.list_name ?? null, would_add: items.length, leads: items, next: "Show these to the user; call again with dry_run=false only after they approve." });
        const r = await addLeadsToCampaign(A(args), args.campaign_id, items, args.list_name);
        return ok({ added: true, lead_list: r.leadList ?? null, accepted: r.acceptedCount ?? null, duplicates: r.duplicateCount ?? null, note: "Collection only starts while the campaign is active; enabling a campaign isn't available in the API." });
      } catch (err) { return fail(err); }
    },
  );
  server.registerTool(
    "add_leads_to_list",
    {
      title: "Append leads to an existing 'Paste profile URLs' list",
      description: "Appends LinkedIn profiles to an existing 'Paste profile URLs' lead list (other list types, or a full list, return 400). " + addDesc,
      inputSchema: z.object({ account: accountArg(), lead_list_id: z.string(), leads: z.array(leadInput).min(1).max(1000), dry_run: z.boolean().default(true) }),
    },
    async (args) => {
      try {
        const { items, problems } = await buildLeads(A(args), args.leads);
        if (problems.length) return ok({ added: false, problems, valid_count: items.length });
        if (args.dry_run) return ok({ dry_run: true, lead_list_id: args.lead_list_id, would_add: items.length, leads: items, next: "Show these to the user; call again with dry_run=false only after they approve." });
        const r = await addLeadsToList(A(args), args.lead_list_id, items);
        return ok({ added: true, lead_list: r.leadList ?? null, submitted: r.submittedCount ?? null, duplicates_in_request: r.duplicateWithinRequestCount ?? null });
      } catch (err) { return fail(err); }
    },
  );

  // ---------- Teams ----------
  server.registerTool(
    "list_teams",
    { title: "Teams", description: "Teams this account belongs to, with members count, your role, and team statistics (active campaigns, unread messages, acceptance rate, reply rate). Read-only.", inputSchema: z.object({ account: accountArg() }) },
    async (args) => {
      try {
        const out: unknown[] = []; let cursor: string | undefined;
        do { const r = await listTeams(A(args), cursor); for (const t of r.items ?? []) out.push({ id: t.id, name: t.name, members: t.membersCount ?? null, your_role: t.callerRole ?? null, stats: t.statistics ?? null }); cursor = r.nextCursor ?? undefined; } while (cursor);
        return ok({ count: out.length, teams: out });
      } catch (err) { return fail(err); }
    },
  );
  server.registerTool(
    "list_team_members",
    { title: "Team members and their stats", description: "Members of a team with role, last active time and per-member statistics. Only team OWNERs and MANAGERs can read this (others get 404). Read-only.", inputSchema: z.object({ account: accountArg(), team_id: z.string() }) },
    async (args) => {
      try {
        const out: unknown[] = []; let cursor: string | undefined;
        do { const r = await listTeamMembers(A(args), args.team_id, cursor); for (const m of r.items ?? []) out.push({ user_id: m.userId, name: fullName(m), role: m.role ?? null, last_active_at: m.lastActiveAt ?? null, stats: m.statistics ?? null }); cursor = r.nextCursor ?? undefined; } while (cursor);
        return ok({ count: out.length, members: out });
      } catch (err) { return fail(err); }
    },
  );

  // ---------- Diagnostics ----------
  server.registerTool(
    "probe",
    { title: "Probe raw shapes", description: "Returns raw samples (first page of leads for a status, one lead's conversation and first messages page, activity) so undocumented enum values can be read before relying on them. Read-only.", inputSchema: z.object({ account: accountArg(), status: z.enum(LEAD_STATUSES).default("PROCESSING_PAUSED"), lead_id: z.string().optional() }) },
    async (args) => {
      try {
        const leads = await listLeads(A(args), { status: args.status, limit: 10 });
        const sample = args.lead_id ?? leads.items?.[0]?.id;
        let conversation: unknown = null, messages: unknown = null, activity: unknown = null;
        if (sample) {
          try { const c = await getConversation(A(args), sample); conversation = c; messages = (await listMessages(A(args), c.conversationId)).items?.slice(0, 5) ?? []; } catch (err) { conversation = { error: err instanceof Error ? err.message : String(err) }; }
          try { activity = (await getActivity(A(args), sample, undefined, 10)).items; } catch (err) { activity = { error: err instanceof Error ? err.message : String(err) }; }
        }
        return ok({ leads_page: leads, sample_lead_id: sample ?? null, conversation, messages, activity });
      } catch (err) { return fail(err); }
    },
  );

  // ---------- Sending (gated) ----------
  if (sendAccounts().length) {
    server.registerTool(
      "reply_to_lead",
      {
        title: "Send a LinkedIn message (SENDS)",
        description:
          `Sends a message into the lead's existing LinkedIn conversation from the named account's LinkedIn (allowed: ${sendAccounts().join(", ")}). Confirm WHOSE LinkedIn it goes out from before sending. Never starts a conversation (no conversation → 404). Dripify pauses the lead's running campaign when this is used. Call ONLY when the user has seen this exact text and said to send it — never from a scheduled run on its own initiative.`,
        inputSchema: z.object({ account: accountArg(), lead_id: z.string(), message: z.string().min(1).max(5000) }),
      },
      async (args) => {
        try {
          const acct = A(args);
          if (!sendAccounts().includes(acct)) throw new Error(`Sending is not enabled for account '${acct}' (SEND_ACCOUNTS: ${sendAccounts().join(", ")}).`);
          const r = await sendMessage(acct, args.lead_id, args.message);
          return ok({ sent: true, account: acct, lead_id: args.lead_id, event_id: r.eventId ?? null });
        } catch (err) { return fail(err); }
      },
    );
  }
}
