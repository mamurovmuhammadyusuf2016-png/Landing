# Lead relay

A Cloudflare Worker that takes an enquiry from the site's form and files it
in two places: a lead in Bitrix24, in the **Yangi Lead** column, assigned to
the next operator in the rota; and a message in the Telegram chat the team
already watches.

It exists because both the Bitrix webhook URL and the Telegram bot token are
credentials, and the site is a static public page. A credential in the page
is a credential given away — and the Bitrix one carries the `crm` scope, so
anyone reading the source could write junk leads into the pipeline and read
the real ones back out. The worker holds both; the page holds neither.

Running on the site's own domain has a second benefit: `api.telegram.org` is
blocked on a fair number of networks in Uzbekistan, and visitors on one of
those used to fall through to the manual copy-and-paste panel.

The free Cloudflare plan is enough. No card is needed.

---

## 1. The Bitrix webhook

In Bitrix24: **Настройки → Разработчикам → Другое → Входящий вебхук**

- Permissions (`scope`): **CRM** only. Nothing else.
- Copy the URL it gives you. It looks like
  `https://arabic-academy.bitrix24.kz/rest/1/xxxxxxxxxxxx/`

**Treat that URL as a password.** It goes into Cloudflare in step 3 and
nowhere else — not into this repository, not into a chat message, not into
the page.

## 2. Operator ids

The rota needs Bitrix user ids, not names. Open **Сотрудники**, click an
operator, and read the number at the end of the address bar:
`/company/personal/user/**12**/`

## 3. Deploy

### Through the dashboard (no terminal)

1. <https://dash.cloudflare.com> → **Workers & Pages** → **Create** →
   **Start with Hello World!** → name it `aoa-form` → **Deploy**
2. **Edit code**, replace everything with the contents of `worker.js`,
   **Deploy**
3. **Settings → Variables and Secrets**:

   | Name | Type | Value |
   |---|---|---|
   | `BITRIX_WEBHOOK` | Secret | the URL from step 1 |
   | `BOT_TOKEN` | Secret | the Telegram bot token |
   | `BOT_CHAT_ID` | Secret | `1290205717` |
   | `OPERATOR_IDS` | Text | the ids from step 2, e.g. `11,12` |

4. Copy the worker's URL — `https://aoa-form.<subdomain>.workers.dev`

### Through wrangler

```sh
npx wrangler deploy
npx wrangler secret put BITRIX_WEBHOOK
npx wrangler secret put BOT_TOKEN
npx wrangler secret put BOT_CHAT_ID
```

`OPERATOR_IDS` lives in `wrangler.toml` under `[vars]` — it is not a secret.

## 4. Point the site at it

Put the worker's URL in `CONFIG.formEndpoint` in `js/main.js`, rebuild, and
send a test enquiry. Once a lead appears in **Yangi Lead**, delete
`botToken` and `botChatId` from `js/main.js` and revoke the old token in
[@BotFather](https://t.me/BotFather) — the page no longer needs either, and
the one that shipped in the page should be treated as burnt.

---

## The rota

`OPERATOR_IDS` is a comma-separated list of Bitrix user ids, used in order.
A third operator joining is one edited variable, no code change. Leave it
empty and the worker sets no owner, which hands the decision to Bitrix's own
assignment rules.

The counter wants somewhere to live between requests. Without one the worker
spreads leads by the clock — even enough, but not a queue. To make it a real
queue:

```sh
npx wrangler kv namespace create ROTA
```

then uncomment the `kv_namespaces` block in `wrangler.toml` with the id it
prints (or, in the dashboard, **Settings → Bindings → KV namespace**, with
the variable name `ROTA`).

## The target column

`TARGET_STAGE_NAME` in `worker.js` is the name as it appears on the kanban,
`Yangi Lead`. Bitrix identifies stages by an opaque id, and this one was made
by hand, so the worker looks the id up by name on first use and caches it.
Rename the column in Bitrix and that constant is the only thing to change.
If no stage matches, the lead still lands — in Bitrix's own first column —
rather than being refused.

## What the page is told

`{ ok, crm, chat }`. `ok` is true when **either** route succeeded: a Bitrix
outage must not cost the team the Telegram copy, and an enquiry that reached
the CRM is delivered even if Telegram is having a bad minute. Neither
service's own reply is passed back, since those name the chat, the bot and
the portal.
