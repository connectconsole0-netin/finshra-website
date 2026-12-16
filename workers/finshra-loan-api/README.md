# Finshra Loan API — Cloudflare Workers + Firebase

This is a dedicated Worker for loan application intake. Do not replace or edit the existing finshra-payment-api Worker used by partner payments.

## Routes
- GET /health — health check.
- POST /api/loan-applications — validates an adult applicant, verifies a Firebase Phone Auth ID token, applies a KV-backed IP limit, and writes the intake record to Firestore.
- GET /api/admin/applications — returns the latest 50 applications and requires a server-side bearer token.

The intake endpoint does not perform credit scoring, sanction loans, initiate lender sharing, or send email. It does not collect Aadhaar, PAN, bank statements, OTPs, passwords, or bank credentials.

## Firebase setup
1. Use Firebase project finshra-da9ae, already used by the Finshra partner site.
2. Enable Phone sign-in in Firebase Authentication and add finshra.co.in to authorised domains.
3. Enable Cloud Firestore in Native mode.
4. Create a dedicated service account for this Worker and grant the Cloud Datastore User role (roles/datastore.user) on this project.
5. Store the service-account JSON as a Cloudflare Worker secret named FIREBASE_SERVICE_ACCOUNT_JSON. Never commit it or expose it in browser code.
6. Set FIREBASE_API_KEY in wrangler.toml to the Firebase Web API key. This key is already public website configuration; it is used by Identity Toolkit to validate Firebase ID tokens.
7. Set Worker secret ADMIN_API_TOKEN to a long random value. Keep it out of the website and source control.
8. Create a Cloudflare KV namespace and replace REPLACE_WITH_KV_NAMESPACE_ID in wrangler.toml.

## Deploy
From this directory, authenticate Wrangler to the correct Cloudflare account, then run:

    npx wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON
    npx wrangler secret put ADMIN_API_TOKEN
    npx wrangler deploy

After deployment the URL will be https://finshra-loan-api.<your-workers-subdomain>.workers.dev.

## Connect the website
In loan/apply/index.html replace the LOAN_API_BASE placeholder with the deployed Worker URL. The page uses the existing Firebase web config for Firebase Phone Auth; phone verification is required before the Worker accepts an application.

## Firestore and data access
The Worker uses a dedicated service account to write through the Firestore REST API. Do not grant broad project Owner access. The admin endpoint is protected by ADMIN_API_TOKEN; never put this token in public browser code. The service account has database access, so protect its secret and restrict Cloudflare account access.

## Before public launch
- Complete the legal operator identity, registered address, support/privacy contact, retention schedule and complaint-handling details on the loan privacy and terms pages.
- Verify Firebase Phone Auth billing/quota, SMS region policy, reCAPTCHA and authorised domains.
- Deploy the Worker and test health, OTP, valid intake, invalid intake, rate limiting and admin access.
- Configure email separately if acknowledgement emails are required. The API deliberately returns emailSent=false until a real mail provider is configured.
- Create an authenticated admin experience only after deciding who may access applicant personal data.

This is an application-intake system, not a lending decision engine. Any lender integration requires an executed arrangement, lender-specific consent and compliant data-sharing controls.