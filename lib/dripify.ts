// Thin client for the Dripify Open API (LinkedIn automation).
// Docs: https://api.dripify.com/  —  base https://api.dripify.com/v1/open-api, header X-Api-Key.
// Limits per key: 60 requests/minute, 5,000/day. Cursor pagination (nextCursor → cursor), limit 1–100.
//
// Several Dripify accounts, one key each (each key is one person's LinkedIn):
//   DRIPIFY_ACCOUNTS = {"james": "<key>", "laurent": "<key>"}
// Fallback for a single account: DRIPIFY_API_KEY (+ optional DRIPIFY_ACCOUNT_LABEL as its name).
// Every API function takes the account name first. Keys never leave the server.

const BASE = "https://api.dripify.com/v1/open-api";

export class DripifyError extends Error {
  constructor(
    public status: number,
    public body: string,
    public path: string,
    public retryAfter?: number,
  ) {
    super(`Dripify ${status} on ${path}: ${body.slice(0, 300)}`);
  }
}

export function accounts(): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = (process.env.DRIPIFY_ACCOUNTS ?? "").trim();
  if (raw) {
    let obj: unknown;
    try { obj = JSON.parse(raw); } catch { throw new Error('DRIPIFY_ACCOUNTS is not valid JSON (expected {"name": "api key", ...})'); }
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) if (typeof v === "string" && v.trim()) out[k.trim().toLowerCase()] = v.trim();
  }
  const single = (process.env.DRIPIFY_API_KEY ?? "").trim();
  if (single) {
    const name = ((process.env.DRIPIFY_ACCOUNT_LABEL ?? "").trim() || "default").toLowerCase();
    if (!out[name]) out[name] = single;
  }
  return out;
}
export const accountNames = (): string[] => Object.keys(accounts()).sort();

/** Resolve an optional account argument: required when several accounts are configured, implied when there is one. */
export function resolveAccount(account?: string): string {
  const names = accountNames();
  if (!names.length) throw new Error("No Dripify key configured (set DRIPIFY_ACCOUNTS or DRIPIFY_API_KEY).");
  if (!account || !account.trim()) {
    if (names.length === 1) return names[0];
    throw new Error(`Several Dripify accounts are configured — pass account (one of: ${names.join(", ")}).`);
  }
  const a = account.trim().toLowerCase();
  if (!names.includes(a)) throw new Error(`Unknown Dripify account '${account}'. Configured: ${names.join(", ")}`);
  return a;
}
function keyFor(account: string): string { return accounts()[resolveAccount(account)]; }

/** Per-process counters so a tool can report how often it had to wait. Reset by resetRateLimitWaits(). */
export const rateLimitWaits = { count: 0, ms: 0 };
export const resetRateLimitWaits = () => { rateLimitWaits.count = 0; rateLimitWaits.ms = 0; };
/** Last seen X-RateLimit-Remaining per account (per process; indicative only). */
export const rateLimitState: Record<string, { remaining: number | null; limit: number | null }> = {};

export async function call<T>(
  account: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  opts: { query?: Record<string, string | number | boolean | undefined>; body?: unknown; /** A team member to act for (X-User-Id). Needs a team Owner's or Manager's key. */ actAs?: string } = {},
  attempt = 0,
): Promise<T> {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    method,
    headers: { "X-Api-Key": keyFor(account), "Content-Type": "application/json", Accept: "application/json", ...(opts.actAs ? { "X-User-Id": opts.actAs } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    cache: "no-store",
  });
  const rem = Number(res.headers.get("x-ratelimit-remaining") ?? "");
  const lim = Number(res.headers.get("x-ratelimit-limit") ?? "");
  const st = (rateLimitState[account] ??= { remaining: null, limit: null });
  if (Number.isFinite(rem) && res.headers.has("x-ratelimit-remaining")) st.remaining = rem;
  if (Number.isFinite(lim) && res.headers.has("x-ratelimit-limit")) st.limit = lim;
  const text = await res.text();
  if (!res.ok) {
    const ra = Number(res.headers.get("retry-after") ?? "");
    const retryAfter = Number.isFinite(ra) ? ra : undefined;
    // 60 requests/minute rolling: on 429 wait what Dripify asks (capped) and retry, up to 3 times, inside the function's time budget.
    if (res.status === 429 && attempt < 3) {
      const waitMs = Math.min(Math.max((retryAfter ?? 5) * 1000 + 500, 1000), 30000);
      rateLimitWaits.count++; rateLimitWaits.ms += waitMs;
      await new Promise((r) => setTimeout(r, waitMs));
      return call<T>(account, method, path, opts, attempt + 1);
    }
    throw new DripifyError(res.status, text, path, retryAfter);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

// ---- Types (documented subset; undocumented enums are kept as strings) ----

export interface LeadListItem {
  id: string; linkedinProfileUrl?: string | null; publicId?: string | null; firstName?: string | null; lastName?: string | null;
  pictureUrl?: string | null; occupation?: string | null; location?: string | null; blacklisted?: boolean;
  lastAction?: { sequenceEventType?: string; createdAt?: string } | null;
  tags?: Array<{ id: string; name: string }>;
}
export interface Lead extends LeadListItem {
  title?: string | null; company?: string | null; city?: string | null; country?: string | null; website?: string | null;
  email?: string | null; emailAlternative?: string | null; emailManual?: string | null; phone?: string | null; updatedAt?: string | null;
  leadInCampaigns?: Array<{ campaignId: string; campaignName: string; leadInCampaignStatus: string }>;
}
export interface Conversation {
  conversationId: string; leadInUserId?: string; updatedAt?: string; read?: boolean; unreadCount?: number; starred?: boolean; archived?: boolean;
  participants?: Array<{ firstName?: string; lastName?: string; pictureUrl?: string }>;
  lastMessage?: { direction?: string; createdAt?: string } | null;
}
export interface Message {
  eventId: string; conversationId: string; direction?: string; message?: string | null; subject?: string | null; createdAt?: string; editedAt?: string | null;
  attachments?: Array<{ name?: string; reference?: string; mediaType?: string; byteSize?: number }>;
}
export interface LeadList { id: string; name: string; createdAt?: string; totalLeadsCount?: number; leadsNumberToCollect?: number; searchStatus?: string }
export interface Page<T> { items: T[]; nextCursor?: string | null; limit?: number }
export interface NewLead { linkedinUrl?: string; publicId?: string; customFields?: Array<{ customLeadFieldId: string; value: string }> }

export const LEAD_STATUSES = ["READY_FOR_PROCESSING", "PROCESSING_PAUSED", "PROCESSING_ENDED", "PROCESS_CORRUPTED"] as const;
const lim = (n: number | undefined, d = 25) => Math.min(Math.max(n ?? d, 1), 100);
const e = encodeURIComponent;

// Leads
export const listLeads = (a: string, q: { campaignId?: string; leadListId?: string; status?: string; tagId?: string; cursor?: string; limit?: number }) =>
  call<Page<LeadListItem>>(a, "GET", "/leads", { query: { ...q, limit: lim(q.limit, 100) } });
export const getLead = (a: string, id: string) => call<Lead>(a, "GET", `/leads/${e(id)}`);
export const searchLeads = (a: string, body: { email?: string; linkedinUrl?: string }) => call<Lead[] | Page<Lead>>(a, "POST", "/leads/search", { body });
export const getActivity = (a: string, id: string, cursor?: string, limit = 25) =>
  call<Page<{ leadInUserId?: string; campaignId?: string; campaignName?: string; sequenceEventType?: string; error?: string; createdAt?: string }>>(a, "GET", `/leads/${e(id)}/activity`, { query: { cursor, limit } });
export const getConversation = (a: string, leadId: string) => call<Conversation>(a, "GET", `/leads/${e(leadId)}/conversation`);
export const listMessages = (a: string, conversationId: string, cursor?: string) => call<Page<Message>>(a, "GET", `/conversations/${e(conversationId)}/messages`, { query: { cursor } });
export const sendMessage = (a: string, leadId: string, message: string) => call<{ eventId?: string }>(a, "POST", `/leads/${e(leadId)}/messages`, { body: { message } });
export const blacklistLead = (a: string, leadId: string, on: boolean) => call<unknown>(a, on ? "PUT" : "DELETE", `/leads/${e(leadId)}/blacklist`);
export const resumeLead = (a: string, leadId: string) => call<unknown>(a, "POST", `/leads/${e(leadId)}/resume`);

// Custom fields
export const listCustomFields = (a: string) => call<Array<{ id: string; name: string }> | Page<{ id: string; name: string }>>(a, "GET", "/custom-lead-fields");
export const setCustomField = (a: string, leadId: string, fieldId: string, value: string) => call<unknown>(a, "PUT", `/leads/${e(leadId)}/custom-fields/${e(fieldId)}`, { body: { value } });
export const clearCustomField = (a: string, leadId: string, fieldId: string) => call<unknown>(a, "DELETE", `/leads/${e(leadId)}/custom-fields/${e(fieldId)}`);

// Tags
export const listTags = (a: string, cursor?: string) => call<Page<{ id: string; name: string; colorId?: number }>>(a, "GET", "/tags", { query: { cursor, limit: 100 } });
export const createTag = (a: string, name: string) => call<{ id: string; name: string }>(a, "POST", "/tags", { body: { name } });
export const tagLeads = (a: string, leadIds: string[], addTagIds: string[]) => call<unknown>(a, "PUT", "/leads/tags", { body: { leadInUserIds: leadIds, addTagIds } });
export const untagLeads = (a: string, leadIds: string[], removeTagIds: string[]) => call<unknown>(a, "DELETE", "/leads/tags", { body: { leadInUserIds: leadIds, removeTagIds } });

// Campaigns and lead lists
export const listCampaigns = (a: string, cursor?: string, actAs?: string) => call<Page<{ id: string; name: string; status?: string; locked?: boolean; createdAt?: string }>>(a, "GET", "/campaigns", { query: { cursor, limit: 100 }, actAs });
export const campaignStats = (a: string, id: string, actAs?: string) => call<Record<string, unknown>>(a, "GET", `/campaigns/${e(id)}/statistics`, { actAs });
export const listLeadLists = (a: string, campaignId: string, cursor?: string, limit?: number) => call<Page<LeadList>>(a, "GET", `/campaigns/${e(campaignId)}/lead-lists`, { query: { cursor, limit: lim(limit, 100) } });
export const addLeadsToCampaign = (a: string, campaignId: string, leads: NewLead[], name?: string) =>
  call<{ leadList?: LeadList; acceptedCount?: number; duplicateCount?: number }>(a, "POST", `/campaigns/${e(campaignId)}/leads`, { body: { ...(name ? { name } : {}), leads } });
export const addLeadsToList = (a: string, leadListId: string, leads: NewLead[]) =>
  call<{ leadList?: LeadList; submittedCount?: number; duplicateWithinRequestCount?: number }>(a, "POST", `/lead-lists/${e(leadListId)}/leads`, { body: { leads } });

// Teams
export const listTeams = (a: string, cursor?: string) => call<Page<{ id: string; name: string; membersCount?: number; callerRole?: string; statistics?: Record<string, unknown> }>>(a, "GET", "/teams", { query: { cursor, limit: 100 } });
export const listTeamMembers = (a: string, teamId: string, cursor?: string) =>
  call<Page<{ userId: string; firstName?: string; lastName?: string; role?: string; lastActiveAt?: string; statistics?: Record<string, unknown> }>>(a, "GET", `/teams/${e(teamId)}/members`, { query: { cursor, limit: 100 } });

export const fullName = (l: { firstName?: string | null; lastName?: string | null }) => [l.firstName, l.lastName].filter(Boolean).join(" ").trim() || null;
export const isLeadDirection = (d?: string) => !!d && /lead|in(bound|coming)|received/i.test(d);
