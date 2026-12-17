/**
 * Finshra WhatsApp OTP API
 * Cloudflare Worker + Durable Objects.
 *
 * Required secrets:
 *   META_ACCESS_TOKEN, OTP_PEPPER
 * Required vars:
 *   META_PHONE_NUMBER_ID, META_API_VERSION, META_OTP_TEMPLATE
 *   ALLOWED_ORIGINS, OTP_TEMPLATE_LANGUAGE (optional)
 */
const json = (data, status = 200, origin = "*") => new Response(JSON.stringify(data), {
  status,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "vary": "Origin"
  }
});

function allowedOrigin(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "https://finshra.co.in,https://www.finshra.co.in")
    .split(",").map(x => x.trim()).filter(Boolean);
  return allowed.includes(origin) ? origin : null;
}

function normalizePhone(value) {
  const digits = String(value || "").replace(/[^0-9]/g, "");
  if (/^[6-9][0-9]{9}$/.test(digits)) return "91" + digits;
  if (/^91[6-9][0-9]{9}$/.test(digits)) return digits;
  return null;
}

async function hmacHex(secret, value) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return [...new Uint8Array(signature)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function makeOtp() {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return String(bytes[0] % 1000000).padStart(6, "0");
}

export default {
  async fetch(request, env) {
    const origin = allowedOrigin(request, env);
    if (request.method === "OPTIONS") {
      if (!origin) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "86400",
        "vary": "Origin"
      }});
    }
    if (!origin) return json({ success: false, message: "Origin not allowed." }, 403, "null");
    if (request.method !== "POST") return json({ success: false, message: "Method not allowed." }, 405, origin);
    if (!env.OTP_SESSIONS || !env.OTP_PEPPER || !env.META_ACCESS_TOKEN || !env.META_PHONE_NUMBER_ID) {
      return json({ success: false, message: "OTP service is not configured." }, 503, origin);
    }

    let body;
    try { body = await request.json(); } catch { return json({ success: false, message: "Invalid request." }, 400, origin); }
    const phone = normalizePhone(body.phone);
    if (!phone) return json({ success: false, message: "Enter a valid Indian mobile number." }, 400, origin);

    const id = env.OTP_SESSIONS.idFromName(phone);
    const stub = env.OTP_SESSIONS.get(id);
    const path = new URL(request.url).pathname;

    if (path === "/api/otp/send") {
      const otp = makeOtp();
      const response = await stub.fetch("https://otp-session/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          phone, otp, pepper: env.OTP_PEPPER,
          token: env.META_ACCESS_TOKEN,
          phoneNumberId: env.META_PHONE_NUMBER_ID,
          apiVersion: env.META_API_VERSION || "v27.0",
          template: env.META_OTP_TEMPLATE || "finshra_login_otp",
          language: body.language === "hi" ? "hi" : "en_US"
        })
      });
      return new Response(response.body, { status: response.status, headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "access-control-allow-origin": origin,
        "vary": "Origin"
      }});
    }

    if (path === "/api/otp/verify") {
      const code = String(body.otp || "").trim();
      if (!/^\\d{6}$/.test(code)) return json({ success: false, message: "Enter the 6-digit OTP." }, 400, origin);
      const response = await stub.fetch("https://otp-session/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ phone, code, pepper: env.OTP_PEPPER })
      });
      return new Response(response.body, { status: response.status, headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "access-control-allow-origin": origin,
        "vary": "Origin"
      }});
    }
    return json({ success: false, message: "Not found." }, 404, origin);
  }
};

export class OtpSession {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }

  async fetch(request) {
    const url = new URL(request.url);
    const data = await request.json();

    if (url.pathname === "/send") {
      const now = Date.now();
      const state = await this.ctx.storage.get("state") || {};
      const sentTimes = (state.sentTimes || []).filter(t => now - t < 86400000);
      const recent = sentTimes.filter(t => now - t < 600000);
      if (state.lastSentAt && now - state.lastSentAt < 60000) {
        return Response.json({ success: false, message: "Please wait 60 seconds before requesting another OTP." }, { status: 429 });
      }
      if (recent.length >= 3 || sentTimes.length >= 5) {
        return Response.json({ success: false, message: "OTP request limit reached. Please try again later." }, { status: 429 });
      }

      const hash = await hmacHex(data.pepper, data.phone + ":" + data.otp);
      // Persist the rate-limit reservation before the network call so concurrent
      // requests cannot bypass the per-number cooldown.
      await this.ctx.storage.put("state", {
        otpHash: hash,
        expiresAt: now + 300000,
        attempts: 0,
        lastSentAt: now,
        sentTimes: [...sentTimes, now]
      });
      const apiUrl = `https://graph.facebook.com/${data.apiVersion}/${data.phoneNumberId}/messages`;
      const payload = {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: data.phone,
        type: "template",
        template: {
          name: data.template,
          language: { code: data.language },
          components: [
            { type: "body", parameters: [{ type: "text", text: data.otp }] },
            { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: data.otp }] }
          ]
        }
      };
      let metaResponse, metaData;
      try {
        metaResponse = await fetch(apiUrl, {
          method: "POST",
          headers: { "authorization": "Bearer " + data.token, "content-type": "application/json" },
          body: JSON.stringify(payload)
        });
        metaData = await metaResponse.json();
      } catch {
        await this.ctx.storage.put("state", { lastSentAt: now, sentTimes: [...sentTimes, now] });
        return Response.json({ success: false, message: "WhatsApp delivery service could not be reached." }, { status: 502 });
      }
      if (!metaResponse.ok) {
        console.error("Meta WhatsApp API error", metaData);
        await this.ctx.storage.put("state", { lastSentAt: now, sentTimes: [...sentTimes, now] });
        return Response.json({ success: false, message: "WhatsApp could not send the OTP. Please try again later." }, { status: 502 });
      }
      return Response.json({ success: true, message: "OTP sent to your WhatsApp. It expires in 5 minutes." });
    }

    if (url.pathname === "/verify") {
      const state = await this.ctx.storage.get("state");
      if (!state?.otpHash || !state.expiresAt || Date.now() > state.expiresAt) {
        await this.ctx.storage.delete("state");
        return Response.json({ success: false, message: "OTP expired. Request a new code." }, { status: 400 });
      }
      if (state.attempts >= 5) {
        await this.ctx.storage.delete("state");
        return Response.json({ success: false, message: "Too many incorrect attempts. Request a new OTP." }, { status: 429 });
      }
      const submittedHash = await hmacHex(data.pepper, data.phone + ":" + data.code);
      if (submittedHash !== state.otpHash) {
        state.attempts += 1;
        await this.ctx.storage.put("state", state);
        return Response.json({ success: false, message: "Incorrect OTP. Please check and try again." }, { status: 400 });
      }
      await this.ctx.storage.delete("state");
      const verifiedAt = Date.now();
      const proof = await hmacHex(data.pepper, data.phone + ":verified:" + verifiedAt);
      return Response.json({
        success: true,
        verified: true,
        phone: data.phone,
        verifiedAt,
        proof,
        message: "WhatsApp number verified."
      });
    }
    return new Response("Not found", { status: 404 });
  }
}
