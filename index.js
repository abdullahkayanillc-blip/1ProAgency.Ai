const SESSION_COOKIE = "pa_session";
const SESSION_DAYS = 14;
const ADMIN_EMAIL = "abdullahkayanillc@gmail.com";
// Cloudflare Workers Web Crypto PBKDF2 iteration limit.
const PBKDF2_ITERATIONS = 100000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/i;
const ORDER_STATUS = new Set([
  "awaiting_payment", "paid", "in_progress", "qa", "delivered", "completed", "cancelled"
]);
const INQUIRY_STATUS = new Set(["new", "reviewing", "replied", "closed", "spam"]);
const CATALOG = {
  "quick-win": { label: "Quick-Win Automation", choices: { "": 297 }, split: [0.4, 0.3, 0.3] },
  "n8n-only": { label: "n8n-Only Setup", choices: { "1": 800, "2": 1200, "3": 1600, "4": 2400 }, split: [0.4, 0.3, 0.3] },
  "full-project": { label: "n8n Full Project", choices: { "1": 2100, "2": 3150, "3": 4200, "4": 6300 }, split: [0.4, 0.3, 0.3] },
  "business-os": { label: "AI Business OS", choices: { starter: 4000, growth: 8500, complete: 13500 }, split: [0.5, 0.5] }
};

const enc = new TextEncoder();

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders
    }
  });
}

function cookieHeader(token, maxAge = SESSION_DAYS * 86400) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

function base64url(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomToken(bytes = 32) {
  const value = new Uint8Array(bytes);
  crypto.getRandomValues(value);
  return base64url(value);
}

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(value));
  return base64url(new Uint8Array(digest));
}

function fromB64url(s) {
  const normalized = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(normalized);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function passwordHash(password, saltB64) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt: fromB64url(saltB64),
    iterations: PBKDF2_ITERATIONS,
    hash: "SHA-256"
  }, key, 256);
  return base64url(new Uint8Array(bits));
}

function cookieValue(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const pair of raw.split(";")) {
    const i = pair.indexOf("=");
    if (i < 0) continue;
    if (pair.slice(0, i).trim() === name) return pair.slice(i + 1).trim();
  }
  return "";
}

function isSameOrigin(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try { return new URL(origin).origin === new URL(request.url).origin; } catch { return false; }
}

async function readJson(request, maxBytes = 32768) {
  const type = request.headers.get("content-type") || "";
  if (!type.toLowerCase().includes("application/json")) throw new Error("json_required");
  const raw = await request.text();
  if (raw.length > maxBytes) throw new Error("payload_too_large");
  try { return JSON.parse(raw); } catch { throw new Error("invalid_json"); }
}

function str(value, max = 2000) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function redactSensitive(value) {
  let safe = str(value, 5000);
  safe = safe.replace(/((?:password|passphrase|passcode|api[\s_-]*key|access[\s_-]*token|refresh[\s_-]*token|auth[\s_-]*token|authorization|client[\s_-]*secret|secret|token|cvv|cvc|card[\s_-]*(?:number|details)|credit[\s_-]*card|bank[\s_-]*account|routing[\s_-]*number|pin)\s*[:=]\s*)([^\r\n,;]{1,200})/gi, "$1[REDACTED]");
  safe = safe.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]");
  safe = safe.replace(/\b(?:\d[ -]?){13,19}\b/g, "[REDACTED CARD/ACCOUNT NUMBER]");
  return safe;
}

async function clientHash(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  return sha256(`${env.RATE_LIMIT_SALT || "1proagency-rate-limit-v1"}:${ip}`);
}

async function rateLimit(request, env, route, limit, windowSeconds = 600) {
  const ipHash = await clientHash(request, env);
  const start = Math.floor(Date.now() / 1000 / windowSeconds) * windowSeconds;
  await env.DB.prepare(`INSERT INTO request_limits (ip_hash, route, window_start, count)
    VALUES (?, ?, ?, 1)
    ON CONFLICT(ip_hash, route, window_start) DO UPDATE SET count = count + 1`)
    .bind(ipHash, route, start).run();
  const row = await env.DB.prepare("SELECT count FROM request_limits WHERE ip_hash=? AND route=? AND window_start=?")
    .bind(ipHash, route, start).first();
  // Delete old buckets occasionally to keep this table small.
  if (Math.random() < 0.02) {
    await env.DB.prepare("DELETE FROM request_limits WHERE window_start < ?").bind(start - 86400).run();
  }
  return { ok: (row?.count || 0) <= limit, ipHash };
}

async function currentUser(request, env) {
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token) return null;
  const hashed = await sha256(token);
  return env.DB.prepare(`SELECT u.id, u.name, u.email, u.role
    FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at>? LIMIT 1`)
    .bind(hashed, Math.floor(Date.now() / 1000)).first();
}

async function newSession(userId, env) {
  const token = randomToken(32);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("INSERT INTO sessions (token_hash,user_id,created_at,expires_at) VALUES (?,?,?,?)")
    .bind(await sha256(token), userId, now, now + SESSION_DAYS * 86400).run();
  return token;
}

async function authSuccess(user, env) {
  const token = await newSession(user.id, env);
  return json({ ok: true, user: { id: user.id, name: user.name, email: user.email, role: user.role } }, 200, {
    "set-cookie": cookieHeader(token)
  });
}

function id() { return crypto.randomUUID(); }

function spamLike(payload) {
  const name = str(payload.name, 120);
  const message = str(payload.message, 5000);
  const urls = (message.match(/https?:\/\//gi) || []).length;
  return !!(str(payload.website) || str(payload.website_url) || /<\/?script\b/i.test(message) || urls > 3 || /casino|crypto giveaway|work from home guaranteed|buy followers/i.test(message) || /https?:\/\//i.test(name));
}

async function handleContact(request, env) {
  const throttle = await rateLimit(request, env, "contact", 5, 900);
  if (!throttle.ok) return json({ error: "rate_limited" }, 429);
  const p = await readJson(request);
  if (spamLike(p)) return json({ error: "spam_rejected" }, 400);
  const name = str(p.name, 120);
  const email = str(p.email, 254).toLowerCase();
  const serviceValue = str(p.serviceValue || p.service_value, 120);
  const rawMessage = str(p.message, 5000);
  const message = redactSensitive(rawMessage);
  const consent = p.consent === true || p.consent === 1 || p.consent === "on" || p.consent === "true";
  if (name.length < 2 || !EMAIL_RE.test(email) || !serviceValue || rawMessage.length < 10 || !consent) {
    return json({ error: "invalid_input" }, 422);
  }
  const reference = `REF-${randomToken(6).slice(0, 8).toUpperCase()}`;
  const inquiryId = id();
  const inquiry = {
    id: inquiryId, name, email, country: str(p.country, 100), service: str(p.service, 160),
    serviceValue, level: str(p.level, 100),
    levelValue: str(p.levelValue || p.level_value, 80), budget: str(p.budget, 200),
    timeline: str(p.timeline || p.deadline, 120), message
  };

  // Suppress matching inquiries for 24 hours only after a prior notification was accepted.
  const duplicate = await env.DB.prepare(`SELECT id FROM inquiries
    WHERE lower(email)=? AND service=? AND service_value=? AND message=?
      AND notification_status IN ('sent','accepted')
      AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')
    ORDER BY created_at DESC LIMIT 1`)
    .bind(email, inquiry.service, inquiry.serviceValue, message).first();
  if (duplicate) {
    return json({ ok: true, duplicate: true, notification: "accepted", message: "We already received a matching inquiry recently." }, 200);
  }

  await env.DB.prepare(`INSERT INTO inquiries
    (id,name,email,country,service,service_value,level,level_value,budget,timeline,message,consent,ip_hash)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(
      inquiry.id, inquiry.name, inquiry.email, inquiry.country, inquiry.service, inquiry.serviceValue,
      inquiry.level, inquiry.levelValue, inquiry.budget, inquiry.timeline, inquiry.message, 1, throttle.ipHash
    ).run();

  // The existing Formspree endpoint is a notification path, while D1 remains the durable record.
  // Failure to notify must not discard the inquiry already saved in D1.
  let notification = "not_configured";
  let notificationError = env.FORMSPREE_ENDPOINT ? "" : "Email notification endpoint is not configured";
  if (env.FORMSPREE_ENDPOINT) {
    try {
      const notify = await fetch(env.FORMSPREE_ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json", "accept": "application/json" },
        body: JSON.stringify({
          name: inquiry.name, email: inquiry.email, _replyto: inquiry.email,
          _subject: `New 1ProAgency website inquiry ${reference}`,
          country: inquiry.country, service: inquiry.service, level: inquiry.level,
          budget: inquiry.budget, timeline: inquiry.timeline, message: inquiry.message,
          reference, source: "1ProAgency Cloudflare Worker"
        })
      });
      notification = notify.ok ? "accepted" : "failed";
      if (!notify.ok) notificationError = `Formspree HTTP ${notify.status}`;
    } catch (err) {
      notification = "failed";
      notificationError = "Formspree request failed";
    }
  }
  await env.DB.prepare("UPDATE inquiries SET notification_status=?, notification_error=? WHERE id=?")
    .bind(notification, notificationError, inquiryId).run();

  // Do not tell the visitor the inquiry completed successfully unless the email provider accepted it.
  if (notification !== "accepted") {
    return json({
      error: "notification_failed",
      reference,
      message: "We could not confirm email notification. Your inquiry may be saved; please retry shortly."
    }, 502);
  }
  return json({ ok: true, reference, notification, message: "Your brief was recorded and the email notification was accepted." }, 201);
}

async function handleNewsletter(request, env) {
  const throttle = await rateLimit(request, env, "newsletter", 8, 3600);
  if (!throttle.ok) return json({ error: "rate_limited" }, 429);
  const p = await readJson(request, 8192);
  const email = str(p.email, 254).toLowerCase();
  if (!EMAIL_RE.test(email)) return json({ error: "invalid_input" }, 422);
  await env.DB.prepare(`INSERT INTO newsletter_subscribers (id,email,status) VALUES (?,?, 'pending')
    ON CONFLICT(email) DO NOTHING`).bind(id(), email).run();
  return json({ ok: true, status: "pending", message: "Signup request recorded." }, 201);
}


const CHAT_KB = [
  { pattern: /^(hi|hello|hey)\b|good (morning|evening)/i, reply: "Hi, I am the 1PROAGENCY website assistant. I can explain our services, package prices, payments, six-stage process, and how to start a project." },
  { pattern: /297|quick-?win|launch offer|one-time/i, reply: "Quick-Win Automation is a launch offer at $297 one-time. It covers one defined n8n workflow, tested and documented, with launch support. Third-party hosting, AI usage and API charges are billed by their providers." },
  { pattern: /price|pricing|cost|how much|budget|\$/i, reply: "Current catalogue prices: Quick-Win Automation $297 one-time; n8n-Only Setup Level 1 $800, Level 2 $1,200, Level 3 $1,600, Level 4 $2,400; n8n Full Project Level 1 $2,100, Level 2 $3,150, Level 3 $4,200, Level 4 $6,300; AI Business OS Starter $4,000, Growth $8,500, Complete $13,500. Other service cards may require a quote." },
  { pattern: /pay|payment|payoneer|installment|deposit|invoice/i, reply: "Online checkout is not live yet. Choose a package and contact the team to request a payment link. The stated catalogue terms are 40/30/30 installments for catalogue projects; AI Business OS is 50% at kick-off and 50% at the agreed phase or package milestone. Confirm terms in writing before paying." },
  { pattern: /lifetime/i, reply: "Lifetime access and lifetime support terms are still being confirmed, so they are not stated as guaranteed offer terms. Please ask the team on the Contact page for the current written scope." },
  { pattern: /refund|cancel|guarantee/i, reply: "Refund and cancellation terms should be confirmed in writing before payment. Project delivery follows the signed scope; contact the team if an agreed workflow does not behave as specified." },
  { pattern: /process|six|stage|step|how .*work|how .*start/i, reply: "Our six-stage system is Capture (collect inbound data), Normalize (validate and structure), Decide (rules and classification), Act (CRM/API/email actions), Verify (retries and human escalation), and Report (logs, summaries and hand-off). The team confirms the brief, then builds, tests and documents the work." },
  { pattern: /account|sign ?up|log ?in|order|track|status/i, reply: "Use Sign Up to create an account or Log In if you already have one. My Account is intended for tracking orders and status. An order should only be treated as created when the server confirms it." },
  { pattern: /industr|clinic|law|restaurant|store|real estate|business type/i, reply: "The industry finder covers multiple business types. Select your industry to see suggested systems, then use the website contact form to begin a project brief." },
  { pattern: /amazon|fba|wholesale|private label/i, reply: "Amazon & Marketplace Commerce covers FBA, wholesale, private label, product research, sourcing, listing structure, keyword planning and Amazon SEO. Pricing is quote-based." },
  { pattern: /shopify|e-?commerce|store setup|dtc/i, reply: "Shopify & DTC Commerce covers store structure, product systems, landing pages, customer journeys, payments and marketing automation. Pricing is quote-based." },
  { pattern: /seo|ppc|google ads|meta ads|tiktok|traffic|growth/i, reply: "SEO & PPC Growth Systems cover keyword research, on-page structure, Google, Meta and TikTok advertising, and conversion tracking. Pricing is quote-based." },
  { pattern: /brand|website|landing page|logo|web design/i, reply: "Brand & Website Systems cover brand identity, web design, landing pages, UX structure, performance, SEO and maintenance. Pricing is quote-based." },
  { pattern: /ugc|creative|video|hook/i, reply: "AI UGC & Creative Systems cover hooks, scripts, UGC concepts, ad creatives, product angles and creative testing. Pricing is quote-based." },
  { pattern: /automation|n8n|workflow|agent|chatbot|crm|lead|email|whatsapp|gmail|slack/i, reply: "AI Automation & n8n Systems cover workflow automation, AI agents, triggers, branching logic, APIs, webhooks, CRM operations and notifications. Catalogue launch prices start at $800 for n8n-Only Level 1; full projects start at $2,100 for Level 1." },
  { pattern: /service|offer|what do you (do|sell)|catalog/i, reply: "The seven service lines are AI Automation & n8n Systems, Amazon & Marketplace Commerce, Shopify & DTC Commerce, SEO & PPC Growth Systems, Brand & Website Systems, AI UGC & Creative Systems, and Project Delivery & Automation." },
  { pattern: /contact|call|human|reach|email|team/i, reply: "Send your project brief using the Contact page. The team reviews briefs and replies by email. Confirm the current contact email shown on the website before sending sensitive information." }
];
const CHAT_FALLBACK = "I can help with services, package prices, payments, the six-stage process, industries, and accounts. For a question outside this FAQ, send a brief through the website Contact page.";

async function handleChat(request, env) {
  const throttle = await rateLimit(request, env, "chat", 30, 3600);
  if (!throttle.ok) return json({ error: "rate_limited" }, 429);
  const p = await readJson(request, 4096);
  const message = str(p.message, 300);
  if (!message) return json({ error: "message_required" }, 422);
  const match = CHAT_KB.find((item) => item.pattern.test(message));
  return json({ ok: true, reply: str(match?.reply || CHAT_FALLBACK, 1200), mode: "faq" });
}

async function handleSignup(request, env) {
  const throttle = await rateLimit(request, env, "auth-signup", 8, 3600);
  if (!throttle.ok) return json({ error: "rate_limited" }, 429);
  const p = await readJson(request, 8192);
  const name = str(p.name, 120);
  const email = str(p.email, 254).toLowerCase();
  const password = typeof p.password === "string" ? p.password : "";
  if (name.length < 2) return json({ error: "name_invalid" }, 422);
  if (!EMAIL_RE.test(email)) return json({ error: "email_invalid" }, 422);
  if (password.length < 8) return json({ error: "password_too_short" }, 422);
  if (password.length > 256) return json({ error: "password_too_long" }, 422);
  const exists = await env.DB.prepare("SELECT id FROM users WHERE email=? LIMIT 1").bind(email).first();
  if (exists) return json({ error: "email_taken" }, 409);
  const userId = id();
  const salt = randomToken(16);
  const hash = await passwordHash(password, salt);
  try {
    await env.DB.prepare("INSERT INTO users (id,name,email,password_hash,password_salt,role) VALUES (?,?,?,?,?,'customer')")
      .bind(userId, name, email, hash, salt).run();
  } catch (err) {
    if (String(err).toLowerCase().includes("unique")) return json({ error: "email_taken" }, 409);
    throw err;
  }
  return authSuccess({ id: userId, name, email, role: "customer" }, env);
}

async function handleLogin(request, env) {
  const throttle = await rateLimit(request, env, "auth-login", 15, 900);
  if (!throttle.ok) return json({ error: "rate_limited" }, 429);
  const p = await readJson(request, 8192);
  const email = str(p.email, 254).toLowerCase();
  const password = typeof p.password === "string" ? p.password : "";
  const user = await env.DB.prepare("SELECT id,name,email,role,password_hash,password_salt FROM users WHERE email=? LIMIT 1")
    .bind(email).first();
  if (!user || !password || (await passwordHash(password, user.password_salt)) !== user.password_hash) {
    return json({ error: "invalid_login" }, 401);
  }
  return authSuccess(user, env);
}

async function handleLogout(request, env) {
  const token = cookieValue(request, SESSION_COOKIE);
  if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?").bind(await sha256(token)).run();
  return json({ ok: true }, 200, { "set-cookie": cookieHeader("", 0) });
}

function orderSpec(product, choice) {
  const item = CATALOG[product];
  if (!item || !Object.prototype.hasOwnProperty.call(item.choices, String(choice ?? ""))) return null;
  const total = item.choices[String(choice ?? "")];
  const split = item.split;
  const amount = Math.round(total * split[0] * 100) / 100;
  let option = "";
  if (product === "n8n-only" || product === "full-project") option = `Level ${choice}`;
  if (product === "business-os") option = `${String(choice).slice(0,1).toUpperCase()}${String(choice).slice(1)}`;
  return { product, choice: String(choice ?? ""), label: item.label + (option ? ` — ${option}` : ""), total, installment: 1, amount_due: amount };
}

async function handleOrders(request, env, user) {
  if (request.method === "GET") {
    const rows = await env.DB.prepare(`SELECT id,user_id,product,choice,label,total,installment,amount_due,status,payment_link,created_at,updated_at
      FROM orders WHERE user_id=? ORDER BY created_at DESC LIMIT 100`).bind(user.id).all();
    const orders = rows.results || [];
    if (!orders.length) return json({ orders: [] });
    const events = await env.DB.prepare(`SELECT e.id,e.order_id,e.status,e.note,e.created_at FROM order_events e
      JOIN orders o ON o.id=e.order_id WHERE o.user_id=? ORDER BY e.created_at ASC LIMIT 500`).bind(user.id).all();
    const byOrder = new Map();
    for (const ev of (events.results || [])) {
      if (!byOrder.has(ev.order_id)) byOrder.set(ev.order_id, []);
      byOrder.get(ev.order_id).push({ status: ev.status, note: ev.note, created_at: ev.created_at });
    }
    return json({ orders: orders.map(o => ({ ...o, events: byOrder.get(o.id) || [] })) });
  }
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const p = await readJson(request, 8192);
  const spec = orderSpec(str(p.product, 40), str(p.choice, 40));
  if (!spec) return json({ error: "invalid_order" }, 422);
  const recent = await env.DB.prepare(`SELECT * FROM orders WHERE user_id=? AND product=? AND choice=?
    AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-5 minutes') ORDER BY created_at DESC LIMIT 1`)
    .bind(user.id, spec.product, spec.choice).first();
  if (recent) return json({ ok: true, order: recent, duplicate: true });
  const orderId = id();
  await env.DB.prepare(`INSERT INTO orders (id,user_id,product,choice,label,total,installment,amount_due,status,payment_link)
    VALUES (?,?,?,?,?,?,1,?,'awaiting_payment','')`)
    .bind(orderId, user.id, spec.product, spec.choice, spec.label, spec.total, spec.amount_due).run();
  await env.DB.prepare("INSERT INTO order_events (id,order_id,status,note) VALUES (?,?,'awaiting_payment',?)")
    .bind(id(), orderId, "Order request created. Payment not yet collected.").run();
  const order = await env.DB.prepare("SELECT * FROM orders WHERE id=?").bind(orderId).first();
  return json({ ok: true, order }, 201);
}

async function requireAdmin(user) {
  return !!user && user.role === "admin";
}

async function bootstrapAdmin(request, env, user) {
  if (!user) return json({ error: "login_required" }, 401);
  if (user.email.toLowerCase() !== ADMIN_EMAIL) return json({ error: "admin_email_required" }, 403);
  const state = await env.DB.prepare("SELECT value FROM site_settings WHERE key='admin_bootstrapped'").first();
  if (state?.value === "1") return json({ error: "admin_already_bootstrapped" }, 409);
  const p = await readJson(request, 4096);
  if (!env.ADMIN_SETUP_KEY || typeof p.key !== "string" || p.key.length < 16 || p.key !== env.ADMIN_SETUP_KEY) {
    return json({ error: "invalid_setup_key" }, 403);
  }
  await env.DB.prepare("UPDATE users SET role='admin' WHERE id=? AND email=?").bind(user.id, ADMIN_EMAIL).run();
  await env.DB.prepare("UPDATE site_settings SET value='1' WHERE key='admin_bootstrapped'").run();
  return json({ ok: true, user: { ...user, role: "admin" } });
}

async function adminData(env) {
  const [inquiries, subscribers, orders] = await Promise.all([
    env.DB.prepare(`SELECT id,name,email,country,service,service_value,level,level_value,budget,timeline,message,status,notification_status,notification_error,created_at
      FROM inquiries ORDER BY created_at DESC LIMIT 150`).all(),
    env.DB.prepare("SELECT id,email,status,created_at FROM newsletter_subscribers ORDER BY created_at DESC LIMIT 150").all(),
    env.DB.prepare(`SELECT o.id,o.product,o.choice,o.label,o.total,o.installment,o.amount_due,o.status,o.payment_link,o.created_at,o.updated_at,u.name,u.email
      FROM orders o JOIN users u ON u.id=o.user_id ORDER BY o.created_at DESC LIMIT 150`).all()
  ]);
  return json({ inquiries: inquiries.results || [], subscribers: subscribers.results || [], orders: orders.results || [] });
}

async function updateAdminOrder(request, env) {
  const p = await readJson(request, 8192);
  const orderId = str(p.order_id, 80);
  const status = str(p.status, 40);
  const paymentLink = str(p.payment_link, 1000);
  const note = str(p.note, 500);
  if (!orderId || !ORDER_STATUS.has(status)) return json({ error: "invalid_order_update" }, 422);
  if (paymentLink) {
    let u;
    try { u = new URL(paymentLink); } catch { return json({ error: "payment_link_invalid" }, 422); }
    const host = u.hostname.toLowerCase();
    if (u.protocol !== "https:" || !(host === "link.payoneer.com" || host.endsWith(".payoneer.com"))) {
      return json({ error: "payment_link_must_be_payoneer_https" }, 422);
    }
  }
  const found = await env.DB.prepare("SELECT id FROM orders WHERE id=?").bind(orderId).first();
  if (!found) return json({ error: "order_not_found" }, 404);
  await env.DB.prepare("UPDATE orders SET status=?, payment_link=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?")
    .bind(status, paymentLink, orderId).run();
  await env.DB.prepare("INSERT INTO order_events (id,order_id,status,note) VALUES (?,?,?,?)")
    .bind(id(), orderId, status, note || (paymentLink ? "Payment link/status updated by admin." : "Order status updated by admin.")).run();
  return json({ ok: true });
}

async function updateAdminInquiry(request, env) {
  const p = await readJson(request, 8192);
  const inquiryId = str(p.inquiry_id, 80);
  const status = str(p.status, 40);
  if (!inquiryId || !INQUIRY_STATUS.has(status)) return json({ error: "invalid_inquiry_update" }, 422);
  const r = await env.DB.prepare("UPDATE inquiries SET status=? WHERE id=?").bind(status, inquiryId).run();
  if (!r.meta?.changes) return json({ error: "inquiry_not_found" }, 404);
  return json({ ok: true });
}

async function apiRoute(request, env, url) {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (request.method === "GET" && path === "/api/health") {
    const row = await env.DB.prepare("SELECT 1 AS ok").first();
    return json({ ok: row?.ok === 1, service: "1ProAgency API", storage: "Cloudflare D1", n8n: "not configured" });
  }
  if (request.method === "POST" && !isSameOrigin(request)) return json({ error: "origin_not_allowed" }, 403);
  if (request.method === "POST" && path === "/api/contact") return handleContact(request, env);
  if (request.method === "POST" && path === "/api/newsletter") return handleNewsletter(request, env);
  if (request.method === "POST" && path === "/api/chat") return handleChat(request, env);
  if (request.method === "POST" && path === "/api/auth/signup") return handleSignup(request, env);
  if (request.method === "POST" && path === "/api/auth/login") return handleLogin(request, env);
  if (request.method === "POST" && path === "/api/auth/logout") return handleLogout(request, env);
  if (path === "/api/me" && request.method === "GET") {
    const user = await currentUser(request, env);
    if (!user) return json({ error: "unauthorized" }, 401);
    return json({ user });
  }
  if (path === "/api/orders") {
    const user = await currentUser(request, env);
    if (!user) return json({ error: "login_required" }, 401);
    return handleOrders(request, env, user);
  }
  if (path === "/api/admin/bootstrap" && request.method === "POST") {
    return bootstrapAdmin(request, env, await currentUser(request, env));
  }
  if (path.startsWith("/api/admin/")) {
    const user = await currentUser(request, env);
    if (!(await requireAdmin(user))) return json({ error: "admin_required" }, 403);
    if (path === "/api/admin/data" && request.method === "GET") return adminData(env);
    if (path === "/api/admin/orders/update" && request.method === "POST") return updateAdminOrder(request, env);
    if (path === "/api/admin/inquiries/update" && request.method === "POST") return updateAdminInquiry(request, env);
  }
  return json({ error: "not_found" }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/admin" || url.pathname === "/admin/") {
        const assetUrl = new URL("/admin.html", url);
        return env.ASSETS.fetch(new Request(assetUrl, request));
      }
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        return await apiRoute(request, env, url);
      }
      return await env.ASSETS.fetch(request);
    } catch (err) {
      console.error("1ProAgency request failed", err?.message || "unknown");
      if (url.pathname.startsWith("/api/")) {
        const error = String(err?.message || "internal_error");
        if (error === "json_required" || error === "invalid_json") return json({ error }, 400);
        if (error === "payload_too_large") return json({ error }, 413);
        return json({ error: "internal_error" }, 500);
      }
      return new Response("Service temporarily unavailable. Please refresh or email 1proagency.ai@gmail.com.", {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }
      });
    }
  }
};
