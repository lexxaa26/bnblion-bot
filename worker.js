// BNBLION Telegram bot backend — Cloudflare Worker + KV (binding: DB)
// Secrets: BOT_TOKEN, ADMIN_KEY. Vars: MINI_APP_URL
// Referral reward: Rp1.000 credited to referrer after invitee's first mint tx is verified on BSC.

const MINT_CONTRACT = "0xcdc1fd6fab5625a84719f616e479904addc1cf0d";
const BSC_RPC = "https://bsc-dataseed.binance.org";
const REF_REWARD = 1000; // Rp
const MIN_WD = 10000; // Rp

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...cors } });

async function hmac(keyBytes, msg) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)));
}
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

// Verify Telegram Mini App initData, return user object or null.
async function verifyInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const pairs = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`);
  const secret = await hmac(new TextEncoder().encode("WebAppData"), botToken);
  const calc = hex(await hmac(secret, pairs.join("\n")));
  if (calc !== hash) return null;
  try { return JSON.parse(params.get("user")); } catch { return null; }
}

async function getUser(env, id) {
  const raw = await env.DB.get(`user:${id}`);
  return raw ? JSON.parse(raw) : { id, balance: 0, referrer: null, refCount: 0, claimed: false, wd: [] };
}
const saveUser = (env, u) => env.DB.put(`user:${u.id}`, JSON.stringify(u));

async function rpc(method, params) {
  const r = await fetch(BSC_RPC, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await r.json()).result;
}

async function tg(env, method, body) {
  return fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });

    // Telegram webhook: /start ref_<telegramId>
    if (url.pathname === "/webhook" && req.method === "POST") {
      const update = await req.json().catch(() => ({}));
      const msg = update.message;
      if (msg?.text?.startsWith("/start")) {
        const ref = msg.text.split(" ")[1]?.replace("ref_", "");
        const user = await getUser(env, msg.from.id);
        if (ref && String(ref) !== String(msg.from.id) && !user.referrer && !user.claimed) {
          user.referrer = ref;
          await saveUser(env, user);
        }
        await tg(env, "sendMessage", {
          chat_id: msg.chat.id,
          text: "🦁 BNBLION\n\nFirst share FREE for Binance Agent ID holders.\nInvite friends, earn Rp1.000 per referral.\n\nTap below to open the mini app 👇",
          reply_markup: { inline_keyboard: [[{ text: "🦁 Mint BNBLION", web_app: { url: env.MINI_APP_URL } }]] },
        });
      }
      return json({ ok: true });
    }

    if (url.pathname.startsWith("/api/") && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      const tgUser = await verifyInitData(body.initData, env.BOT_TOKEN);
      if (!tgUser) return json({ error: "invalid initData" }, 401);
      const user = await getUser(env, tgUser.id);

      if (url.pathname === "/api/state") {
        return json({
          balance: user.balance, refCount: user.refCount, claimed: user.claimed,
          refLink: `https://t.me/bnblion_mint_bot?start=ref_${tgUser.id}`,
          minWd: MIN_WD, wd: user.wd,
        });
      }

      // Invitee submits first-mint tx hash; referrer gets Rp1.000 once.
      if (url.pathname === "/api/claim-referral") {
        if (user.claimed) return json({ error: "already claimed" }, 400);
        if (!user.referrer) return json({ error: "no referrer" }, 400);
        const txHash = String(body.txHash || "").toLowerCase();
        if (!/^0x[0-9a-f]{64}$/.test(txHash)) return json({ error: "bad tx hash" }, 400);
        if (await env.DB.get(`tx:${txHash}`)) return json({ error: "tx already used" }, 400);
        const [tx, receipt] = await Promise.all([
          rpc("eth_getTransactionByHash", [txHash]),
          rpc("eth_getTransactionReceipt", [txHash]),
        ]);
        if (!tx || !receipt || receipt.status !== "0x1") return json({ error: "tx not successful" }, 400);
        if ((tx.to || "").toLowerCase() !== MINT_CONTRACT) return json({ error: "not a BNBLION mint tx" }, 400);
        await env.DB.put(`tx:${txHash}`, String(tgUser.id));
        user.claimed = true;
        await saveUser(env, user);
        const referrer = await getUser(env, user.referrer);
        referrer.balance += REF_REWARD;
        referrer.refCount += 1;
        await saveUser(env, referrer);
        return json({ ok: true, reward: REF_REWARD });
      }

      if (url.pathname === "/api/wd") {
        const amount = Math.floor(Number(body.amount));
        const method = String(body.method || "").slice(0, 20);
        const number = String(body.number || "").replace(/[^0-9+]/g, "").slice(0, 20);
        if (!method || number.length < 9) return json({ error: "bad wd details" }, 400);
        if (!amount || amount < MIN_WD) return json({ error: `min wd Rp${MIN_WD}` }, 400);
        if (amount > user.balance) return json({ error: "insufficient balance" }, 400);
        user.balance -= amount;
        const entry = { id: Date.now(), amount, method, number, status: "pending", ts: new Date().toISOString() };
        user.wd.push(entry);
        await saveUser(env, user);
        const list = JSON.parse((await env.DB.get("wd:pending")) || "[]");
        list.push({ userId: tgUser.id, ...entry });
        await env.DB.put("wd:pending", JSON.stringify(list));
        return json({ ok: true, balance: user.balance });
      }
    }

    // Admin: list + settle WD requests (header x-admin-key)
    if (url.pathname === "/admin/wd" && req.headers.get("x-admin-key") === env.ADMIN_KEY) {
      if (req.method === "GET") return json(JSON.parse((await env.DB.get("wd:pending")) || "[]"));
      if (req.method === "POST") {
        const { id, status } = await req.json().catch(() => ({}));
        let list = JSON.parse((await env.DB.get("wd:pending")) || "[]");
        const item = list.find((w) => w.id === id);
        if (!item) return json({ error: "not found" }, 404);
        list = list.filter((w) => w.id !== id);
        await env.DB.put("wd:pending", JSON.stringify(list));
        const user = await getUser(env, item.userId);
        const entry = user.wd.find((w) => w.id === id);
        if (entry) entry.status = status === "paid" ? "paid" : "rejected";
        if (status !== "paid") user.balance += item.amount; // refund on reject
        await saveUser(env, user);
        return json({ ok: true });
      }
    }

    return json({ ok: true, service: "bnblion-bot" });
  },
};
