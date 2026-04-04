# SDR Tracker — Firebase + Stripe Setup Guide

Follow these steps in order. The whole process takes about 20–30 minutes.

---

## 1. Create a Firebase Project

1. Go to [https://console.firebase.google.com](https://console.firebase.google.com)
2. Click **Add project**, give it a name (e.g. `sdr-tracker`), and follow the wizard.
3. You do not need Google Analytics for this app.

---

## 2. Enable Email/Password Authentication

1. In the Firebase Console, go to **Build → Authentication**.
2. Click **Get started**.
3. Under **Sign-in providers**, click **Email/Password**, toggle it **Enabled**, and save.

---

## 3. Create a Firestore Database

1. Go to **Build → Firestore Database**.
2. Click **Create database**.
3. Choose **Start in production mode** (the security rules in `firestore.rules` will replace the defaults when you deploy).
4. Select a region close to your users and click **Enable**.

---

## 4. Register a Web App and Copy the Config

1. In the Firebase Console, go to **Project Settings** (gear icon, top-left).
2. Scroll down to **Your apps** and click the **Web** icon (`</>`).
3. Give the app a nickname (e.g. `SDR Tracker Web`) and click **Register app**.
4. Copy the `firebaseConfig` object that is displayed.
5. Open `firebase-config.js` and replace all the placeholder values with the real ones.

---

## 5. Install the Firebase CLI

```bash
npm install -g firebase-tools
```

---

## 6. Log In and Link Your Project

```bash
firebase login
firebase use --add
```

When prompted, select the Firebase project you just created. Give it the alias `default`.

---

## 7. Create a Stripe Account and Product

1. Go to [https://dashboard.stripe.com](https://dashboard.stripe.com) and create an account (or log in).
2. Navigate to **Products → Add product**.
3. Set a name (e.g. "SDR Tracker Pro"), add a price of **$4.99** with **Recurring** billing (monthly), and save.
4. Copy the **Price ID** that looks like `price_1Abc...`.

---

## 8. Set Firebase Function Environment Variables

Run the following command, replacing the placeholder values with your real keys:

```bash
firebase functions:config:set \
  stripe.secret="sk_live_YOUR_STRIPE_SECRET_KEY" \
  stripe.webhook_secret="whsec_YOUR_WEBHOOK_SECRET" \
  stripe.price_id="price_YOUR_PRICE_ID" \
  app.domain="https://YOUR_PROJECT_ID.web.app"
```

**Notes:**
- Use `sk_test_...` and `price_test_...` keys during development.
- `app.domain` must not have a trailing slash and must match the URL users visit.
- You will get the `stripe.webhook_secret` in step 11 below.

---

## 9. Install Function Dependencies

```bash
cd functions
npm install
cd ..
```

---

## 10. Deploy Cloud Functions

```bash
firebase deploy --only functions
```

After deployment, Firebase will print the function URLs. They look like:

```
createCheckoutSession: https://us-central1-YOUR_PROJECT_ID.cloudfunctions.net/createCheckoutSession
stripeWebhook:         https://us-central1-YOUR_PROJECT_ID.cloudfunctions.net/stripeWebhook
```

Copy the `stripeWebhook` URL — you need it in the next step.

---

## 11. Configure the Stripe Webhook

1. In the Stripe Dashboard, go to **Developers → Webhooks**.
2. Click **Add endpoint**.
3. Paste the `stripeWebhook` Cloud Function URL.
4. Under **Events to send**, select:
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `invoice.payment_failed`
5. Click **Add endpoint**.
6. On the endpoint detail page, reveal and copy the **Signing secret** (`whsec_...`).
7. Update your Firebase config with the real webhook secret:

```bash
firebase functions:config:set stripe.webhook_secret="whsec_YOUR_REAL_WEBHOOK_SECRET"
firebase deploy --only functions
```

---

## 12. Deploy Hosting

```bash
firebase deploy --only hosting
```

Your app is now live at `https://YOUR_PROJECT_ID.web.app`.

---

## 13. Deploy Firestore Security Rules

```bash
firebase deploy --only firestore:rules
```

This ensures users can only read and write their own data.

---

## 14. Verify Everything Works

1. Open your deployed app URL.
2. Click **Sign Up** and create a test account.
3. You should see the trial banner showing "5 days left in your free trial".
4. Click **Subscribe Now** — you should be redirected to a Stripe Checkout page.
5. Complete a test payment using Stripe test card `4242 4242 4242 4242` (any future expiry, any CVC).
6. After payment, you should be redirected back to the app with a "Subscription activated!" toast, and the banner should disappear.

---

## Environment Variable Reference

| Config key              | Where to get it                              |
|-------------------------|----------------------------------------------|
| `stripe.secret`         | Stripe Dashboard → Developers → API keys     |
| `stripe.webhook_secret` | Stripe Dashboard → Developers → Webhooks     |
| `stripe.price_id`       | Stripe Dashboard → Products → (your product) |
| `app.domain`            | Your Firebase Hosting URL                    |

---

## Local Development

To run functions locally against the emulator:

```bash
firebase emulators:start --only functions,firestore,auth
```

For Stripe webhooks during local development, use the [Stripe CLI](https://stripe.com/docs/stripe-cli):

```bash
stripe listen --forward-to localhost:5001/YOUR_PROJECT_ID/us-central1/stripeWebhook
```

The Stripe CLI will print a temporary webhook signing secret — set it as your local override:

```bash
export STRIPE_WEBHOOK_SECRET=whsec_...
```

---

## File Structure

```
sdr-tracker/
├── firebase-config.js      ← Your Firebase credentials (fill this in)
├── firebase.json           ← Firebase project config
├── firestore.rules         ← Firestore security rules
├── index.html              ← Main app (auth-guarded)
├── login.html              ← Login / signup page
├── app.js                  ← App logic (Firestore + Stripe)
├── auth.js                 ← Firebase auth + subscription helpers
├── style.css               ← Dark theme styles
└── functions/
    ├── index.js            ← Cloud Functions (checkout + webhook)
    └── package.json        ← Function dependencies
```
