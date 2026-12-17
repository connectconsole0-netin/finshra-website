# Finshra WhatsApp OTP Worker

This is a self-managed OTP service for Finshra Partner and Finshra Loan. It uses the official Meta WhatsApp Cloud API for delivery and Cloudflare Durable Objects for per-number OTP state and rate limiting.

## Important
- Meta message delivery may still incur WhatsApp authentication-template charges. This removes a separate OTP aggregator, not Meta's fees.
- Do not use unofficial WhatsApp Web automation.
- This worker verifies a phone number, but downstream payment/account/application APIs must independently validate the returned verification proof. Do not rely only on browser-side flags.
- The code stores an HMAC of the OTP, never the plaintext OTP. OTP lifetime: 5 minutes. Resend cooldown: 60 seconds. Limit: 3 sends / 10 minutes, 5 sends / 24 hours, 5 verify attempts.

## 1. Create Meta assets
1. Create a Meta Business Portfolio at https://business.facebook.com/.
2. Register at https://developers.facebook.com/ and create a Business app with the WhatsApp use case.
3. Create/connect a WhatsApp Business Account (WABA).
4. Obtain a new SIM/eSIM number that can receive SMS or voice verification. Keep it dedicated to Finshra; do not use a number currently registered to a personal WhatsApp account unless you intentionally migrate it.
5. Add and verify the number in WhatsApp Manager / API Setup. Save the Phone Number ID.
6. Create an Authentication template named `finshra_login_otp` with a COPY_CODE OTP button, security recommendation enabled, and 5-minute expiry. Add/submit both English (en_US) and Hindi (hi) language versions and wait for approval.
7. Generate a production system-user access token with `whatsapp_business_messaging` and `whatsapp_business_management` permissions.

Official start: https://developers.facebook.com/documentation/business-messaging/whatsapp/overview

## 2. Deploy to Cloudflare
Create a Cloudflare Worker named `finshra-whatsapp-otp` and upload `src/index.js`, or deploy with Wrangler from this directory.

Create a Durable Object binding:
- Variable: `OTP_SESSIONS`
- Class: `OtpSession`
- Apply migration tag `v1` as configured in `wrangler.toml`.

Set Worker variables:
- `META_PHONE_NUMBER_ID`: your registered WhatsApp Business Phone Number ID
- `META_API_VERSION`: current Graph API version supported by your Meta app (the sample config uses v27.0)
- `META_OTP_TEMPLATE`: `finshra_login_otp`
- `ALLOWED_ORIGINS`: `https://finshra.co.in,https://www.finshra.co.in`

Set secrets (never commit these):
- `META_ACCESS_TOKEN`
- `OTP_PEPPER` (random secret, at least 32 bytes)

Example:
```bash
npx wrangler secret put META_ACCESS_TOKEN
npx wrangler secret put OTP_PEPPER
npx wrangler deploy
```

Attach a workers.dev subdomain or custom domain such as `otp.finshra.co.in`.

## 3. API contract
POST `/api/otp/send`
```json
{ "phone": "9876543210", "language": "en" }
```
POST `/api/otp/verify`
```json
{ "phone": "9876543210", "otp": "123456" }
```

Successful verification returns `verified: true`, the normalized phone, timestamp and an HMAC proof. The proof is a handoff artifact only: integrate proof validation in the Partner payment/account backend and Loan application backend before enabling production onboarding. The browser must not be treated as the authority for verification.

## 4. Before production
- Confirm both language templates are approved.
- Test send, expiry, wrong-code lockout, resend cooldown, daily limit, CORS and WhatsApp delivery status.
- Add downstream proof validation to the existing payment Worker and loan application API.
- Add a fallback (SMS or voice) only if required and after user consent.
