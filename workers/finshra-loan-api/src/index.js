const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const ALLOWED_ORIGINS = new Set(["https://finshra.co.in", "https://www.finshra.co.in"]);
let cachedAccessToken = null;
let cachedAccessTokenExpiry = 0;
function json(data, status = 200, origin = "") {
  const headers = new Headers(JSON_HEADERS);
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers.set("access-control-allow-origin", origin); headers.set("vary", "Origin");
    headers.set("access-control-allow-headers", "content-type, authorization");
    headers.set("access-control-allow-methods", "GET, POST, OPTIONS");
  }
  return new Response(JSON.stringify(data), { status, headers });
}
function clean(value, max = 200) { return typeof value === "string" ? value.trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, max) : ""; }
function validEmail(value) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value) && value.length <= 160; }
function base64url(bytes) { let s = ""; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, ""); }
function encodeJson(value) { return base64url(new TextEncoder().encode(JSON.stringify(value))); }
async function googleAccessToken(env) {
  if (cachedAccessToken && Date.now() < cachedAccessTokenExpiry) return cachedAccessToken;
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON || "{}");
  if (!sa.client_email || !sa.private_key || !sa.project_id) throw new Error("Firebase service-account secret is not configured.");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = encodeJson({ alg: "RS256", typ: "JWT" }) + "." + encodeJson({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600
  });
  const pem = sa.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const keyBytes = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", keyBytes, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: unsigned + "." + base64url(signature) })
  });
  const data = await response.json();
  if (!response.ok || !data.access_token) throw new Error("Could not authenticate with Firebase.");
  cachedAccessToken = data.access_token;
  cachedAccessTokenExpiry = Date.now() + Math.max(60, Number(data.expires_in || 3600) - 120) * 1000;
  return cachedAccessToken;
}
async function verifyFirebasePhoneToken(idToken, env) {
  if (!idToken || !env.FIREBASE_API_KEY) throw new Error("Phone verification is required.");
  const response = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(env.FIREBASE_API_KEY), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken })
  });
  const data = await response.json(); const user = data.users && data.users[0];
  if (!response.ok || !user || !user.phoneNumber || user.disabled) throw new Error("Phone verification could not be confirmed. Please verify your number again.");
  return { uid: user.localId, phone: user.phoneNumber };
}
async function rateLimit(request, env) {
  if (!env.RATE_LIMIT) throw new Error("Rate-limit storage is not configured.");
  const ip = request.headers.get("CF-Connecting-IP") || "unknown"; const key = "loan-submit:" + ip;
  const current = Number(await env.RATE_LIMIT.get(key) || 0);
  if (current >= 5) return false;
  await env.RATE_LIMIT.put(key, String(current + 1), { expirationTtl: 3600 }); return true;
}
function firestoreValue(value) {
  if (typeof value === "number") return { integerValue: String(value) };
  if (typeof value === "boolean") return { booleanValue: value };
  return { stringValue: String(value) };
}
async function saveApplication(env, id, record) {
  const token = await googleAccessToken(env); const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  const fields = {}; for (const [key, value] of Object.entries(record)) fields[key] = firestoreValue(value);
  fields.createdAt = { timestampValue: new Date().toISOString() };
  const endpoint = "https://firestore.googleapis.com/v1/projects/" + encodeURIComponent(sa.project_id) +
    "/databases/(default)/documents/loanApplications/" + encodeURIComponent(id);
  const response = await fetch(endpoint, {
    method: "PATCH", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ fields })
  });
  if (!response.ok) throw new Error("Firestore write failed: " + (await response.text()).slice(0, 300));
}
async function listApplications(env) {
  const token = await googleAccessToken(env); const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  const endpoint = "https://firestore.googleapis.com/v1/projects/" + encodeURIComponent(sa.project_id) + "/databases/(default)/documents:runQuery";
  const response = await fetch(endpoint, {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId: "loanApplications" }],
      orderBy: [{ field: { fieldPath: "createdAt" }, direction: "DESCENDING" }], limit: 50 } })
  });
  if (!response.ok) throw new Error("Firestore query failed.");
  const rows = await response.json();
  return rows.filter(x => x.document).map(x => {
    const out = {}; for (const [k, v] of Object.entries(x.document.fields || {}))
      out[k] = v.stringValue ?? v.integerValue ?? v.booleanValue ?? v.timestampValue ?? null;
    return out;
  });
}
async function handle(request, env) {
  const url = new URL(request.url); const origin = request.headers.get("Origin") || "";
  if (request.method === "OPTIONS") {
    if (!ALLOWED_ORIGINS.has(origin)) return new Response(null, { status: 403 });
    return new Response(null, { status: 204, headers: {
      "access-control-allow-origin": origin, "access-control-allow-headers": "content-type, authorization",
      "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-max-age": "86400", vary: "Origin"
    }});
  }
  if (origin && !ALLOWED_ORIGINS.has(origin)) return json({ success: false, message: "Origin not allowed." }, 403, origin);
  if (url.pathname === "/health" && request.method === "GET") return json({ success: true, service: "finshra-loan-api", status: "healthy" }, 200, origin);
  if (url.pathname === "/api/loan-applications" && request.method === "POST") {
    let data; try { data = await request.json(); } catch { return json({ success: false, message: "Invalid request body." }, 400, origin); }
    if (clean(data.website, 200)) return json({ success: true, reference: "FIN-" + crypto.randomUUID().slice(0, 8).toUpperCase(), emailSent: false }, 200, origin);
    let allowed; try { allowed = await rateLimit(request, env); } catch { return json({ success: false, message: "Application service is not configured yet." }, 503, origin); }
    if (!allowed) return json({ success: false, message: "Too many attempts. Please try again later." }, 429, origin);
    const fullName = clean(data.fullName, 90), email = clean(data.email, 160).toLowerCase();
    const city = clean(data.city, 90), amount = Number(data.loanAmount), tenure = Number(data.tenureMonths);
    const age = Number(data.age), phone = clean(data.phone, 20), purpose = clean(data.purpose, 80);
    const employment = clean(data.employment, 50), income = clean(data.income, 50);
    const loanType = clean(data.loanType, 30), preferredContact = clean(data.preferredContact, 20);
    if (fullName.length < 2 || !validEmail(email) || !/^\+91[6-9]\d{9}$/.test(phone) || city.length < 2 ||
      !Number.isInteger(age) || age < 18 || age > 100 || !Number.isFinite(amount) || amount < 10000 || amount > 5000000 ||
      !Number.isInteger(tenure) || tenure < 3 || tenure > 84 || !purpose || !employment || !income ||
      !["personal", "business"].includes(loanType) || !["Email", "Phone call"].includes(preferredContact) || data.consent !== true)
      return json({ success: false, message: "Please check all required details and confirm the consent." }, 400, origin);
    let verified; try { verified = await verifyFirebasePhoneToken(clean(data.firebaseIdToken, 5000), env); }
    catch (error) { return json({ success: false, message: error.message }, 401, origin); }
    if (verified.phone !== phone) return json({ success: false, message: "Verified mobile number does not match the application." }, 401, origin);
    const reference = "FIN-" + new Date().getUTCFullYear() + "-" + crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
    const record = { reference, status: "RECEIVED", fullName, email, phone, city, age, loanType, loanAmount: amount,
      tenureMonths: tenure, purpose, employment, income, preferredContact, message: clean(data.message, 300),
      firebaseUid: verified.uid, consentVersion: "loan-intake-v1", consentedAt: new Date().toISOString(),
      source: "finshra.co.in/loan/apply", lenderSharing: "NOT_AUTHORIZED" };
    try {
      await saveApplication(env, reference, record);
      return json({ success: true, reference, emailSent: false, message: "Your application request has been received." }, 201, origin);
    } catch { return json({ success: false, message: "We could not save your application securely. Please try again later." }, 503, origin); }
  }
  if (url.pathname === "/api/admin/applications" && request.method === "GET") {
    if (!env.ADMIN_API_TOKEN || (request.headers.get("Authorization") || "") !== "Bearer " + env.ADMIN_API_TOKEN)
      return json({ success: false, message: "Unauthorized." }, 401, origin);
    try { return json({ success: true, applications: await listApplications(env) }, 200, origin); }
    catch { return json({ success: false, message: "Could not load applications." }, 503, origin); }
  }
  return json({ success: false, message: "Not found." }, 404, origin);
}
export default { async fetch(request, env) {
  try { return await handle(request, env); }
  catch { return json({ success: false, message: "Unexpected service error." }, 500, request.headers.get("Origin") || ""); }
} };