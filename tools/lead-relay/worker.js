/**
 * Enquiry relay for academy-of-arabic.uz
 *
 * Takes the enquiry the site's form collects and puts it where the centre
 * actually works: a lead in Bitrix24, in the "Yangi Lead" column, assigned
 * to whichever operator is next in the rota. Telegram still gets a copy,
 * because that is where the team watches for enquiries today and a CRM row
 * nobody has noticed yet is not a notification.
 *
 * Why a worker at all, rather than the page calling the two services:
 *
 *   Both the Bitrix webhook URL and the Telegram bot token are credentials.
 *   The page is static and public, so a credential in it is a credential
 *   given away. The Bitrix one is the serious half: the webhook carries the
 *   crm scope, so a stranger reading the page source could write junk leads
 *   into the pipeline and read the real ones — names, phone numbers, every
 *   enquiry the centre has ever taken — straight back out. This worker holds
 *   both and is the only thing that talks to either service.
 *
 *   It also sits on the site's own domain, which matters beyond the secrets:
 *   api.telegram.org is blocked on a fair number of networks in Uzbekistan,
 *   and every visitor on one of those used to drop into the manual fallback.
 *
 * Deploy: see README.md in this folder.
 */

/* Only these origins may post. A stranger can still call the worker, but
   not from a page pretending to be the site. */
const ALLOWED_ORIGINS = [
  "https://academy-of-arabic.uz",
  "https://www.academy-of-arabic.uz",
];

/* An enquiry is a few hundred characters. Anything much larger is not a
   person filling in the form. */
const MAX_BYTES = 4000;

/* Per-IP ceiling, refilled by the window. Telegram and Bitrix would both
   keep up, but a flood would bury real enquiries. */
const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 60_000;

/* The kanban column new website enquiries belong in. Bitrix identifies
   stages by an opaque id (UC_7KQ3F1 and the like), not by the name on the
   board, and the centre made this one themselves — so the id is whatever
   Bitrix handed out that day, and nobody should have to go digging for it.
   Look it up by the name instead, once, and cache it. Rename the column in
   Bitrix and this constant is the only thing to change. */
const TARGET_STAGE_NAME = "Yangi Lead";

/* Bitrix's own first column, used only if the lookup finds no match —
   better a lead in the wrong column than an enquiry refused. */
const FALLBACK_STAGE_ID = "NEW";

const hits = new Map();

/* Resolved once per isolate. Bitrix stage ids do not change under us, and
   a failed lookup is not cached, so a Bitrix hiccup does not pin the
   fallback in place for the life of the worker. */
let cachedStageId = null;

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function rateLimited(ip) {
  const now = Date.now();
  const seen = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  seen.push(now);
  hits.set(ip, seen);

  /* the map lives as long as the isolate; drop stale keys as we go */
  if (hits.size > 5000) {
    for (const [key, times] of hits) {
      if (!times.some((t) => now - t < RATE_WINDOW_MS)) hits.delete(key);
    }
  }
  return seen.length > RATE_LIMIT;
}

/* One Bitrix REST call. env.BITRIX_WEBHOOK is the full base, ending in a
   slash: https://<portal>.bitrix24.kz/rest/<user>/<token>/ */
async function bitrix(env, method, params) {
  const base = env.BITRIX_WEBHOOK.endsWith("/")
    ? env.BITRIX_WEBHOOK
    : env.BITRIX_WEBHOOK + "/";

  const res = await fetch(base + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  return res.json();
}

async function stageId(env) {
  if (cachedStageId) return cachedStageId;
  try {
    const data = await bitrix(env, "crm.status.list", {
      filter: { ENTITY_ID: "STATUS" },
    });
    const wanted = TARGET_STAGE_NAME.trim().toLowerCase();
    const match = (data.result || []).find(
      (s) => String(s.NAME || "").trim().toLowerCase() === wanted
    );
    if (match) {
      cachedStageId = match.STATUS_ID;
      return cachedStageId;
    }
  } catch {
    /* fall through — the enquiry matters more than the column */
  }
  return FALLBACK_STAGE_ID;
}

/* Round robin across the operators named in OPERATOR_IDS, a comma-separated
   list of Bitrix user ids. The rota lives in configuration, not in code, so
   a third operator joining is one edited variable and no deploy of logic.
   Leave the variable unset and the field is omitted entirely, which hands
   the decision back to Bitrix's own assignment rules.
   The counter needs somewhere to live between requests: with no KV
   namespace bound, fall back to the clock, which still spreads leads
   roughly evenly without pretending to be a queue. */
async function nextOperator(env) {
  const ids = String(env.OPERATOR_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!ids.length) return null;
  if (ids.length === 1) return ids[0];

  if (env.ROTA) {
    try {
      const n = Number((await env.ROTA.get("next")) || 0);
      await env.ROTA.put("next", String((n + 1) % 1_000_000));
      return ids[n % ids.length];
    } catch {
      /* KV unavailable — fall through to the clock */
    }
  }
  return ids[Math.floor(Date.now() / 1000) % ids.length];
}

/* The enquiry as Bitrix wants it. Everything the form asked for has a home:
   the identifying fields in their own columns so they are searchable and
   dialable, and the rest — which ad, which keyword, which landing page —
   in the UTM fields Bitrix reports on, with a readable copy in the comment
   for whoever opens the card. */
async function createLead(env, lead, attribution, text) {
  const a = attribution || {};
  const phone = [lead.dialCode, lead.phone].filter(Boolean).join(" ").trim();

  const fields = {
    TITLE: lead.course
      ? `Sayt: ${lead.name} — ${lead.course}`
      : `Sayt: ${lead.name}`,
    NAME: lead.name,
    STATUS_ID: await stageId(env),
    SOURCE_ID: "WEB",
    SOURCE_DESCRIPTION: a.source || "academy-of-arabic.uz",
    COMMENTS: text,
    OPENED: "Y",
  };

  if (phone) fields.PHONE = [{ VALUE: phone, VALUE_TYPE: "MOBILE" }];
  if (lead.telegram) {
    fields.IM = [{ VALUE: "@" + lead.telegram, VALUE_TYPE: "TELEGRAM" }];
  }

  if (a.utm_source) fields.UTM_SOURCE = a.utm_source;
  if (a.utm_medium) fields.UTM_MEDIUM = a.utm_medium;
  if (a.utm_campaign) fields.UTM_CAMPAIGN = a.utm_campaign;
  if (a.utm_content) fields.UTM_CONTENT = a.utm_content;
  if (a.utm_term) fields.UTM_TERM = a.utm_term;

  /* A paid click has no utm_source of its own — Google puts a gclid on the
     URL and nothing else — so name the channel here rather than leave the
     column empty on exactly the leads the centre is paying for. */
  if (!fields.UTM_SOURCE && (a.gclid || a.gbraid || a.wbraid)) {
    fields.UTM_SOURCE = "google";
    fields.UTM_MEDIUM = fields.UTM_MEDIUM || "cpc";
  }

  const assigned = await nextOperator(env);
  if (assigned) fields.ASSIGNED_BY_ID = assigned;

  const data = await bitrix(env, "crm.lead.add", {
    fields,
    params: { REGISTER_SONET_EVENT: "Y" },
  });
  return Boolean(data && data.result);
}

async function sendTelegram(env, text) {
  if (!env.BOT_TOKEN || !env.BOT_CHAT_ID) return false;
  const res = await fetch(
    `https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.BOT_CHAT_ID, text }),
    }
  );
  const data = await res.json();
  return Boolean(data && data.ok);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowed = ALLOWED_ORIGINS.includes(origin);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: allowed ? 204 : 403,
        headers: allowed ? corsHeaders(origin) : {},
      });
    }

    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    if (!allowed) {
      return new Response("Forbidden", { status: 403 });
    }

    const headers = { ...corsHeaders(origin), "Content-Type": "application/json" };

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (rateLimited(ip)) {
      return new Response(JSON.stringify({ ok: false, error: "rate_limited" }), {
        status: 429,
        headers,
      });
    }

    let text;
    let lead;
    let attribution;
    try {
      const payload = await request.json();
      text = typeof payload.text === "string" ? payload.text.trim() : "";
      lead = payload.lead && typeof payload.lead === "object" ? payload.lead : null;
      attribution =
        payload.attribution && typeof payload.attribution === "object"
          ? payload.attribution
          : null;
    } catch {
      return new Response(JSON.stringify({ ok: false, error: "bad_json" }), {
        status: 400,
        headers,
      });
    }

    if (!text || new TextEncoder().encode(text).length > MAX_BYTES) {
      return new Response(JSON.stringify({ ok: false, error: "bad_text" }), {
        status: 400,
        headers,
      });
    }

    /* Both routes are tried, and neither is allowed to sink the other: a
       Bitrix outage must not cost the centre the Telegram copy, and an
       enquiry that reached the CRM is delivered even if Telegram is having
       a bad minute. The page is told yes when either landed. */
    const [crm, chat] = await Promise.all([
      lead && lead.name && env.BITRIX_WEBHOOK
        ? createLead(env, lead, attribution, text).catch(() => false)
        : Promise.resolve(false),
      sendTelegram(env, text).catch(() => false),
    ]);

    const ok = crm || chat;

    /* Telegram's and Bitrix's own replies can name the chat, the bot and
       the portal, so report the outcome only — the page needs nothing else
       to decide what to show. */
    return new Response(JSON.stringify({ ok, crm, chat }), {
      status: ok ? 200 : 502,
      headers,
    });
  },
};
