// Thin client for the Dripify Open API (LinkedIn automation).
// Docs: https://api.dripify.com/  —  base https://api.dripify.com/v1/open-api, header X-Api-Key.
// Limits per key: 60 requests/minute, 5,000/day. Cursor pagination (nextCursor → cursor), limit 1–100.
//
// One Dripify account, one key: DRIPIFY_API_KEY. The key never leaves the server.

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

export function apiKey(): string {
  const k = (process.env.DRIPIFY_API_KEY ?? "").trim();
  if (!k) throw new Error("DRIPIFY_API_KEY is not set on the server.");
  return k;
}
export const accountLabel = () => (process.env.DRIPIFY_ACCOUNT_LABEL ?? "").trim() || null;

/** Per-process counters so a tool can report how often it had to wait. Reset by resetRateLimitWaits(). */
export const rateLimitWaits = { count: 0, ms: 0 };
export const resetRateLimitWaits = () => { rateLimitWaits.count = 0; rateLimitWaits.ms = 0; };
/** Last seen X-RateLimit-Remaining (per process; indicative only). */
export const rateLimitState: { remaining: number | null; limit: number | null } = { remaining: null, limit: null };

export async function call<T>(
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  opts: { query?: Record<string, string | number | boolean | undefined>; body?: unknown } = {},
  attempt = 0,
): Promise<T> {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    method,
    headers: { "X-Api-Key": apiKey(), "Content-Type": "application/json", Accept: "application/json" },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    cache: "no-store",
  });
  const rem = Number(res.headers.get("x-ratelimit-remaining") ?? "");
  const lim = Number(res.headers.get("x-ratelimit-limit") ?? "");
  if (Number.isFinite(rem) && res.headers.has("x-ratelimit-remaining")) rateLimitState.remaining = rem;
  if (Number.isFinite(lim) && res.headers.has("x-ratelimit-limit")) rateLimitState.limit = lim;
  const text = await res.text();
  if (!res.ok) {
    const ra = Number(res.headers.get("retry-after") ?? "");
    const retryAfter = Number.isFinite(ra) ? ra : undefined;
    // 60 requests/minute rolling: on 429 wait what Dripify asks (capped) and retry, up to 3 times, inside the function's time budget.
    if (res.status === 429 && attempt < 3) {
      const waitMs = Math.min(Math.max((retryAfter ?? 5) * 1000 + 500, 1000), 30000);
      rateLimitWaits.count++; rateLimitWaits.ms += waitMs;
      await new Promise((r) => setTimeout(r, waitMs));
      return call<T>(method, path, opts, attempt + 1);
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
export const listLeads = (q: { campaignId?: string; leadListId?: string; status?: string; tagId?: string; cursor?: string; limit?: number }) =>
  call<Page<LeadListItem>>("GET", "/leads", { query: { ...q, limit: lim(q.limit, 100) } });
export const getLead = (id: string) => call<Lead>("GET", `/leads/${e(id)}`);
export const searchLeads = (body: { email?: string; linkedinUrl?: string }) => call<Lead[] | Page<Lead>>("POST", "/leads/search", { body });
export const getActivity = (id: string, cursor?: string, limit = 25) =>
  call<Page<{ leadInUserId?: string; campaignId?: string; campaignName?: string; sequenceEventType?: string; error?: string; createdAt?: string }>>("GET", `/leads/${e(id)}/activity`, { query: { cursor, limit } });
export const getConversation = (leadId: string) => call<Conversation>("GET", `/leads/${e(leadId)}/conversation`);
export const listMessages = (conversationId: string, cursor?: string) => call<Page<Message>>("GET", `/conversations/${e(conversationId)}/messages`, { query: { cursor } });
export const sendMessage = (leadId: string, message: string) => call<{ eventId?: string }>("POST", `/leads/${e(leadId)}/messages`, { body: { message } });
export const blacklistLead = (leadId: string, on: boolean) => call<unknown>(on ? "PUT" : "DELETE", `/leads/${e(leadId)}/blacklist`);
export const resumeLead = (leadId: string) => call<unknown>("POST", `/leads/${e(leadId)}/resume`);

// Custom fields
export const listCustomFields = () => call<Array<{ id: string; name: string }> | Page<{ id: string; name: string }>>("GET", "/custom-lead-fields");
export const setCustomField = (leadId: string, fieldId: string, value: string) => call<unknown>("PUT", `/leads/${e(leadId)}/custom-fields/${e(fieldId)}`, { body: { value } });
export const clearCustomField = (leadId: string, fieldId: string) => call<unknown>("DELETE", `/leads/${e(leadId)}/custom-fields/${e(fieldId)}`);

// Tags
export const listTags = (cursor?: string) => call<Page<{ id: string; name: string; colorId?: number }>>("GET", "/tags", { query: { cursor, limit: 100 } });
export const createTag = (name: string) => call<{ id: string; name: string }>("POST", "/tags", { body: { name } });
export const tagLeads = (leadIds: string[], addTagIds: string[]) => call<unknown>("PUT", "/leads/tags", { body: { leadInUserIds: leadIds, addTagIds } });
export const untagLeads = (leadIds: string[], removeTagIds: string[]) => call<unknown>("DELETE", "/leads/tags", { body: { leadInUserIds: leadIds, removeTagIds } });

// Campaigns and lead lists
export const listCampaigns = (cursor?: string) => call<Page<{ id: string; name: string; status?: string; locked?: boolean; createdAt?: string }>>("GET", "/campaigns", { query: { cursor, limit: 100 } });
export const campaignStats = (id: string) => call<Record<string, unknown>>("GET", `/campaigns/${e(id)}/statistics`);
export const listLeadLists = (campaignId: string, cursor?: string, limit?: number) => call<Page<LeadList>>("GET", `/campaigns/${e(campaignId)}/lead-lists`, { query: { cursor, limit: lim(limit, 100) } });
export const addLeadsToCampaign = (campaignId: string, leads: NewLead[], name?: string) =>
  call<{ leadList?: LeadList; acceptedCount?: number; duplicateCount?: number }>("POST", `/campaigns/${e(campaignId)}/leads`, { body: { ...(name ? { name } : {}), leads } });
export const addLeadsToList = (leadListId: string, leads: NewLead[]) =>
  call<{ leadList?: LeadList; submittedCount?: number; duplicateWithinRequestCount?: number }>("POST", `/lead-lists/${e(leadListId)}/leads`, { body: { leads } });

// Teams
export const listTeams = (cursor?: string) => call<Page<{ id: string; name: string; membersCount?: number; callerRole?: string; statistics?: Record<string, unknown> }>>("GET", "/teams", { query: { cursor, limit: 100 } });
export const listTeamMembers = (teamId: string, cursor?: string) =>
  call<Page<{ userId: string; firstName?: string; lastName?: string; role?: string; lastActiveAt?: string; statistics?: Record<string, unknown> }>>("GET", `/teams/${e(teamId)}/members`, { query: { cursor, limit: 100 } });

export const fullName = (l: { firstName?: string | null; lastName?: string | null }) => [l.firstName, l.lastName].filter(Boolean).join(" ").trim() || null;
export const isLeadDirection = (d?: string) => !!d && /lead|in(bound|coming)|received/i.test(d);
