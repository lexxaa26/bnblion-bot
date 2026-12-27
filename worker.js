// BNBLION Telegram bot backend — Cloudflare Worker + KV (binding: DB)
// Secrets: BOT_TOKEN, ADMIN_KEY. Vars: MINI_APP_URL
// Referral reward: Rp1.000 credited to referrer when a new user opens the bot via their ref link.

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


    // One-time setup: registers webhook + commands + description using the secret token.
    if (url.pathname === "/setup") {
      const base = `https://api.telegram.org/bot${env.BOT_TOKEN}`;
      const call = async (m, body) => (await fetch(`${base}/${m}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body) })).json();
      const me = await call("getMe", {});
      const hook = await call("setWebhook", { url: `${url.origin}/webhook` });
      await call("setMyCommands", { commands: [
        { command: "start", description: "Open BNBLION" },
        { command: "saldo", description: "Balance + referral link" },
        { command: "wd", description: "Withdraw balance" },
      ]});
      await call("setMyDescription", { description:
        "🦁 BNBLION — mint with your Binance Agent ID\n\n" +
        "First share FREE (gas only): 1,000,000 BNBLION\n" +
        "Paid shares: 0.002 BNB each = 5,000,000 BNBLION\n" +
        "Max 10 shares per Agent ID\n\n" +
        "🎁 Referral: invite a friend with your link, when they do their first mint " +
        "you earn Rp1.000 in your bot balance. Withdraw min Rp10.000 to DANA/OVO/GoPay.\n\n" +
        "Transfers unlock at 1,000 paid shares, then the owner adds the PancakeSwap pool " +
        "with the 2 BNB collected.\n\nTap Mint BNBLION below to start 👇" });
      await call("setMyShortDescription", { short_description:
        "🦁 BNBLION mint bot. First share free for Binance Agent ID holders. " +
        "Referral earns Rp1.000. Tap Mint BNBLION to start." });
      return json({ ok: true, bot: me.result?.username, webhook: hook.description || hook.ok });
    }

    // Telegram webhook: /start ref_<telegramId>
    if (url.pathname === "/webhook" && req.method === "POST") {
      const update = await req.json().catch(() => ({}));
      const msg = update.message;
      if (msg?.text?.startsWith("/start")) {
        const ref = msg.text.split(" ")[1]?.replace("ref_", "");
        const user = await getUser(env, msg.from.id);
        if (ref && String(ref) !== String(msg.from.id) && !user.referrer && !user.refRewarded) {
          user.referrer = ref;
          user.refRewarded = true;
          await saveUser(env, user);
          const referrer = await getUser(env, ref);
          referrer.balance += REF_REWARD;
          referrer.refCount += 1;
          await saveUser(env, referrer);
          await tg(env, "sendMessage", { chat_id: Number(ref),
            text: `🎁 Referral reward +Rp1.000!\nBalance: Rp${referrer.balance.toLocaleString("id-ID")}` }).catch(() => {});
        }
        await tg(env, "sendMessage", {
          chat_id: msg.chat.id,
          text: "🦁 BNBLION\n\nFirst share FREE for Binance Agent ID holders.\nInvite friends, earn Rp1.000 per referral.\n\nCommands:\n/saldo — balance + referral link\n/wd DANA 08xxxxxxxxxx 10000 — withdraw (min Rp10.000)\n\nTap below to open the mini app 👇",
          reply_markup: { inline_keyboard: [[{ text: "🦁 Mint BNBLION", web_app: { url: env.MINI_APP_URL } }]] },
        });
      } else if (msg?.text?.startsWith("/saldo") || msg?.text?.startsWith("/referral")) {
        const user = await getUser(env, msg.from.id);
        await tg(env, "sendMessage", { chat_id: msg.chat.id,
          text: `💰 Balance: Rp${user.balance.toLocaleString("id-ID")}\n👥 Referrals: ${user.refCount}\n\nYour referral link:\nhttps://t.me/bnblion_mint_bot?start=ref_${msg.from.id}\n\nEach friend who opens the bot from your link = Rp1.000 for you.` });
      } else if (msg?.text?.startsWith("/claim") || /^0x[0-9a-fA-F]{64}$/.test(msg?.text?.trim() || "")) {
        const user = await getUser(env, msg.from.id);
        const txHash = msg.text.trim().split(/\s+/).pop().toLowerCase();
        let reply;
        if (user.claimed) reply = "✅ Your first mint is already verified.";
        else if (!user.referrer) reply = "❌ No referrer on your account. Open the bot from a referral link first.";
        else if (!/^0x[0-9a-f]{64}$/.test(txHash)) reply = "Send it like this:\n/claim 0x<your first mint tx hash>";
        else if (await env.DB.get(`tx:${txHash}`)) reply = "❌ That tx was already used.";
        else {
          const [tx, receipt] = await Promise.all([
            rpc("eth_getTransactionByHash", [txHash]),
            rpc("eth_getTransactionReceipt", [txHash])]);
          if (!tx || !receipt || receipt.status !== "0x1") reply = "❌ Tx not successful on BSC yet. Try again in a minute.";
          else if ((tx.to || "").toLowerCase() !== MINT_CONTRACT) reply = "❌ That is not a BNBLION mint tx.";
          else {
            await env.DB.put(`tx:${txHash}`, String(msg.from.id));
            user.claimed = true;
            await saveUser(env, user);
            reply = "✅ First mint verified!";
          }
        }
        await tg(env, "sendMessage", { chat_id: msg.chat.id, text: reply });
      } else if (msg?.text?.startsWith("/wd")) {
        const user = await getUser(env, msg.from.id);
        const parts = msg.text.trim().split(/\s+/);
        let reply;
        if (parts.length !== 4) {
          reply = "Format:\n/wd DANA 08xxxxxxxxxx 10000\nMin withdraw Rp10.000. Methods: DANA, OVO, GoPay.";
        } else {
          const method = parts[1].toUpperCase();
          const number = parts[2].replace(/[^0-9+]/g, "");
          const amount = /^\d+$/.test(parts[3]) ? Number(parts[3]) : 0;
          if (!["DANA", "OVO", "GOPAY"].includes(method) || number.length < 9)
            reply = "❌ Method must be DANA, OVO or GoPay, with a valid number.";
          else if (amount < MIN_WD)
            reply = `❌ Min withdraw is Rp10.000. Your balance: Rp${user.balance.toLocaleString("id-ID")}`;
          else if (amount > user.balance)
            reply = `❌ Balance not enough. Your balance: Rp${user.balance.toLocaleString("id-ID")}`;
          else {
            user.balance -= amount;
            const entry = { id: Date.now(), amount, method, number, status: "pending", ts: new Date().toISOString() };
            user.wd.push(entry);
            await saveUser(env, user);
            const list = JSON.parse((await env.DB.get("wd:pending")) || "[]");
            list.push({ userId: msg.from.id, ...entry });
            await env.DB.put("wd:pending", JSON.stringify(list));
            reply = `✅ Withdraw Rp${amount.toLocaleString("id-ID")} to ${method} ${number} requested.\nAdmin pays manually, please wait.`;
          }
        }
        await tg(env, "sendMessage", { chat_id: msg.chat.id, text: reply });
      } else if (msg?.text?.startsWith("/cekwd") && String(msg.from.id) === "8999199877") {
        const list = JSON.parse((await env.DB.get("wd:pending")) || "[]");
        const pending = list.filter((w) => w.status === "pending");
        await tg(env, "sendMessage", { chat_id: msg.chat.id,
          text: pending.length
            ? "💸 WD pending:\n\n" + pending.map((w) =>
                `#${w.id}\nUser: ${w.userId}\nRp${w.amount.toLocaleString("id-ID")} → ${w.method} ${w.number}\n${w.ts}`).join("\n\n") +
              "\n\nSudah dibayar? Ketik:\n/bayar <nomor id>"
            : "✅ Nggak ada WD pending." });
      } else if (msg?.text?.startsWith("/bayar") && String(msg.from.id) === "8999199877") {
        const id = Number(msg.text.trim().split(/\s+/)[1]);
        const list = JSON.parse((await env.DB.get("wd:pending")) || "[]");
        const entry = list.find((w) => w.id === id && w.status === "pending");
        if (!entry) {
          await tg(env, "sendMessage", { chat_id: msg.chat.id, text: "❌ ID WD nggak ketemu / sudah dibayar." });
        } else {
          entry.status = "paid";
          await env.DB.put("wd:pending", JSON.stringify(list));
          await tg(env, "sendMessage", { chat_id: msg.chat.id,
            text: `✅ WD #${id} ditandai sudah dibayar: Rp${entry.amount.toLocaleString("id-ID")} ke ${entry.method} ${entry.number}` });
          await tg(env, "sendMessage", { chat_id: Number(entry.userId),
            text: `✅ Withdraw Rp${entry.amount.toLocaleString("id-ID")} ke ${entry.method} ${entry.number} sudah dibayar admin. Terima kasih!` }).catch(() => {});
        }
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
        return json({ ok: true });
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
