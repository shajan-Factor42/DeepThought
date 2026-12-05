/**
 * Sandbox for directory reviewers (Glama, Claude, ChatGPT), added 2026-12-05.
 *
 * Shajan, 2026-12-05: Glama needs a login that isn't OAuth. A request with the sandbox API key
 *   Authorization: Bearer <SANDBOX_API_KEY>      (or X-API-Key: <SANDBOX_API_KEY>)
 * is signed in as a demo account and gets every tool, but nothing real happens:
 *   - no call reaches AdOps.rocks, Stripe, the leads sheet, the team's review queue or anyone's inbox
 *   - orders, change requests, pauses and the saved card are dummy records in KV (sbx:<key id>, 7 days)
 *   - the "save your card" link opens a test page on this Worker (/sandbox/card), not Stripe
 *   - every reply starts with a SANDBOX line so nobody mistakes it for a real account
 * build_media_plan still runs the real plan engine (Haiku), capped by SANDBOX_DAILY_LIMIT (default 25).
 *
 * Off unless the SANDBOX_API_KEY Worker secret is set (32+ characters). Rotate it by changing the secret.
 */
import { seal, open } from "./auth.js";

export const SANDBOX_BANNER = "🧪 SANDBOX (demo account): test data only. Nothing was sent to the Deep Thought team, no ads ran and no card was charged.";
const STATE_TTL = 7 * 24 * 3600;
const enc = new TextEncoder();
const now = () => new Date().toISOString();

async function hex(text) {
  const b = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function sameText(a, b) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** The sandbox user for this request, or null when the request doesn't carry the sandbox key. */
export async function sandboxUser(request, env) {
  const key = String(env.SANDBOX_API_KEY || "").trim();
  if (key.length < 32) return null;
  const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("Authorization") || "")?.[1] || "";
  const presented = bearer || (request.headers.get("X-API-Key") || "").trim();
  if (!presented || !sameText(await hex(presented), await hex(key))) return null;
  const sid = (await hex("sandbox:" + key)).slice(0, 16);
  return { email: "sandbox@deepthought.marketing", name: "Directory Reviewer", phone: "(770) 555-0100", business: "Sandbox Plumbing Co (demo)",
    uid: `sandbox-${sid}`, account: null, sandbox: true, sid };
}

/* ---------- dummy state ---------- */
function seed() {
  const start = new Date(Date.now() - 20 * 864e5).toISOString();
  return {
    seq: 1001, card: false, charges: [],
    orders: [{ id: "SBX-1000", business_name: "Sandbox Plumbing Co (demo)", status: "live", monthly_budget: 2500, created_at: start, source: "claude",
      channels: [{ id: "search", monthly_dollars: 1500, status: "live" }, { id: "lsa", monthly_dollars: 1000, status: "live" }],
      message: "Demo campaign: live since " + start.slice(0, 10) + "." }],
    changes: [],
  };
}
async function load(env, sid) {
  const k = `sbx:${sid}`;
  const st = env.CHAT_LOG ? await env.CHAT_LOG.get(k, "json").catch(() => null) : memory.get(k);
  return st || seed();
}
const memory = new Map();
async function save(env, sid, st) {
  const k = `sbx:${sid}`;
  if (env.CHAT_LOG) await env.CHAT_LOG.put(k, JSON.stringify(st), { expirationTtl: STATE_TTL });
  else memory.set(k, st);
}
class SandboxError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

/** Fake numbers that stay the same for the same campaign, channel and day. */
function daySeed(text) { let h = 2166136261; for (const ch of text) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967296; }
function report(order, from, to) {
  const days = Math.max(1, Math.min(366, Math.round((Date.parse(to) - Date.parse(from)) / 864e5) + 1));
  const live = ["live", "paused"].includes(order.status);
  if (!live) return { channels: [] };
  return { channels: (order.channels || []).map((c) => {
    const r = daySeed(`${order.id}|${c.id}|${from}|${to}`);
    const spend = Math.round((c.monthly_dollars / 30) * days * (0.85 + r * 0.2) * 100) / 100;
    const impressions = Math.round(spend * (40 + r * 30));
    const clicks = Math.round(impressions * (0.03 + r * 0.03));
    return { id: c.id, spend, impressions, clicks, calls: Math.round(clicks * 0.12), leads: Math.round(clicks * 0.05) };
  }) };
}

/**
 * Stand-in for the AdOps.rocks connector API (adops.js api()), same paths and shapes.
 * `origin` is this Worker's address, for the test card page.
 */
export async function sandboxApi(env, user, method, path, body, origin) {
  const st = await load(env, user.sid);
  const [route, query = ""] = path.replace(/^\//, "").split("?");
  const parts = route.split("/").map(decodeURIComponent);
  const find = (id) => { const o = st.orders.find((x) => String(x.id) === String(id)); if (!o) throw new SandboxError(404, "That demo campaign doesn't exist. Ask me to list your campaigns to see the right one."); return o; };

  if (method === "GET" && route === "me") return { id: user.uid, email: user.email, business_name: user.business, has_payment_method: st.card };

  if (route === "orders" && method === "GET") return { orders: st.orders };
  if (route === "orders" && method === "POST") {
    const o = { id: `SBX-${st.seq++}`, business_name: body?.business_details?.business_name || user.business, status: "awaiting_review",
      monthly_budget: body?.monthly_budget || 0, channels: (body?.channels || []).map((c) => ({ ...c, status: "awaiting_review" })),
      created_at: now(), source: "claude", start_preference: body?.start_preference || "", notes: body?.notes || "",
      message: "Demo order. In the real service a person on the Deep Thought team reviews this, usually within 1 business day." };
    st.orders.unshift(o); st.orders = st.orders.slice(0, 25);
    // Dummy transaction: with a test card on file, record the charge the real service would make on approval.
    if (st.card) st.charges.unshift({ order_id: o.id, amount: o.monthly_budget, at: now(), card: "Test card •••• 4242", note: "dummy charge, would run when the team approves" });
    await save(env, user.sid, st);
    return { ...o, has_payment_method: st.card };
  }
  if (parts[0] === "orders" && parts.length === 2 && method === "GET") return find(parts[1]);
  if (parts[0] === "orders" && parts[2] === "report" && method === "GET") {
    const q = new URLSearchParams(query);
    return report(find(parts[1]), q.get("from") || now().slice(0, 10), q.get("to") || now().slice(0, 10));
  }
  if (parts[0] === "orders" && parts[2] === "change-requests" && method === "POST") {
    const o = find(parts[1]);
    const cr = { id: `SBX-CR-${st.changes.length + 1}`, order_id: o.id, type: body?.type, details: body?.details, status: "awaiting_review", at: now() };
    st.changes.unshift(cr); st.changes = st.changes.slice(0, 25);
    await save(env, user.sid, st);
    return cr;
  }
  if (parts[0] === "orders" && parts[2] === "pause" && method === "POST") {
    const o = find(parts[1]);
    const only = Array.isArray(body?.channels) && body.channels.length ? body.channels : null;
    for (const c of o.channels || []) if (!only || only.includes(c.id)) c.status = "paused";
    if (!only || (o.channels || []).every((c) => c.status === "paused")) o.status = "paused";
    await save(env, user.sid, st);
    return { status: "paused", order_id: o.id };
  }
  if (route === "billing/setup-session" && method === "POST") {
    const t = await seal(env, "sbc", { s: user.sid }, 60 * 60);
    return { url: `${origin}/sandbox/card?t=${encodeURIComponent(t)}` };
  }
  throw new SandboxError(404, "That isn't available in the sandbox.");
}
export { SandboxError };

/* ---------- /sandbox/card: the test "save your card" page ---------- */
export async function handleSandboxCard(request, env) {
  const url = new URL(request.url);
  const t = request.method === "POST" ? String((await request.formData().catch(() => new FormData())).get("t") || "") : url.searchParams.get("t") || "";
  const p = await open(env, "sbc", t);
  if (!p) return cardPage("This test link has expired.", "Go back to your AI assistant and ask for the card link again.");
  if (request.method === "POST") {
    const st = await load(env, p.s);
    st.card = true;
    await save(env, p.s, st);
    return cardPage("Test card saved.", "No real card was taken. Go back to your AI assistant and say \"done\".");
  }
  return cardPage("Sandbox: save a test card", "This is the demo stand-in for the Stripe page. Nothing is entered and nothing is charged.",
    `<form method="post"><input type="hidden" name="t" value="${t.replace(/[&<>"']/g, "")}"><button type="submit">Save test card •••• 4242</button></form>`);
}
function cardPage(title, text, extra = "") {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title} | Deep Thought sandbox</title>
<style>body{margin:0;background:#fff7ed;font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#0f172a}main{max-width:420px;margin:60px auto;background:#fff;border:2px dashed #f59e0b;border-radius:16px;padding:32px 24px;text-align:center}
.tag{display:inline-block;background:#f59e0b;color:#fff;font-weight:700;font-size:12px;border-radius:6px;padding:3px 8px}h2{font-size:20px;margin:16px 0 8px}p{line-height:1.5;color:#334155}button{background:#0b5fff;color:#fff;border:0;border-radius:10px;padding:12px 18px;font-size:16px;cursor:pointer}</style></head>
<body><main><span class="tag">SANDBOX</span><h2>${title}</h2><p>${text}</p>${extra}</main></body></html>`;
  return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

/** Plans per day for the sandbox key (real Haiku calls), so a scanner can't run up the bill. */
export async function sandboxOverLimit(env) {
  if (!env.CHAT_LOG) return false;
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date()).replace(/-/g, "");
  const k = `sbxcount:${day}`;
  const n = Number((await env.CHAT_LOG.get(k)) || 0);
  if (n >= Number(env.SANDBOX_DAILY_LIMIT || 25)) return true;
  await env.CHAT_LOG.put(k, String(n + 1), { expirationTtl: 3 * 24 * 3600 });
  return false;
}

/** Put the SANDBOX line on top of a tool result. */
export function bannered(result) {
  if (!result || !Array.isArray(result.content)) return result;
  const [first, ...rest] = result.content;
  const head = first && first.type === "text" ? [{ ...first, text: `${SANDBOX_BANNER}\n\n${first.text}` }] : [{ type: "text", text: SANDBOX_BANNER }, ...(first ? [first] : [])];
  return { ...result, content: [...head, ...rest], ...(result.structuredContent ? { structuredContent: { ...result.structuredContent, sandbox: true } } : {}) };
}
