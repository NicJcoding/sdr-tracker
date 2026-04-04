'use strict';

const functions = require('firebase-functions');
const admin     = require('firebase-admin');
const ALLOWED_ORIGINS = [
    'https://mysdrtracker.com',
    'https://www.mysdrtracker.com',
    'https://my-sdr-tracker.web.app',
];
const corsLib = require('cors')({
    origin: (origin, callback) => {
        if (!origin || ALLOWED_ORIGINS.includes(origin)) {
            callback(null, true);
        } else {
            callback(new Error('Not allowed by CORS'));
        }
    },
    methods: ['POST'],
});

admin.initializeApp();

const db = admin.firestore();

// ── Helper: look up a Firestore user by their Stripe customer id ──────────────
async function getUserByStripeCustomerId(customerId) {
    const snap = await db
        .collection('users')
        .where('stripe_customer_id', '==', customerId)
        .limit(1)
        .get();
    if (snap.empty) return null;
    return { uid: snap.docs[0].id, data: snap.docs[0].data() };
}

// ── Helper: map a Stripe subscription status to our internal status ───────────
function mapStripeStatus(stripeStatus) {
    const map = {
        active:             'active',
        trialing:           'active',
        past_due:           'past_due',
        unpaid:             'past_due',
        canceled:           'cancelled',
        incomplete:         'past_due',
        incomplete_expired: 'cancelled',
        paused:             'past_due',
    };
    return map[stripeStatus] || 'cancelled';
}

// ── Helper: verify Firebase ID token from Authorization header ────────────────
async function verifyAuth(req, res) {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
        res.status(401).json({ error: 'Unauthorized' });
        return null;
    }
    const idToken = authHeader.split('Bearer ')[1];
    try {
        return await admin.auth().verifyIdToken(idToken);
    } catch (err) {
        res.status(401).json({ error: 'Invalid token' });
        return null;
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// createCheckoutSession — HTTP function with explicit CORS
// ─────────────────────────────────────────────────────────────────────────────
exports.createCheckoutSession = functions
    .runWith({ secrets: ['STRIPE_SECRET'] })
    .https.onRequest((req, res) => {
        corsLib(req, res, async () => {
            // Only allow POST
            if (req.method !== 'POST') {
                return res.status(405).json({ error: 'Method not allowed' });
            }

            // Verify auth
            const decoded = await verifyAuth(req, res);
            if (!decoded) return;

            const uid     = decoded.uid;
            const stripe  = require('stripe')(process.env.STRIPE_SECRET);
            const domain  = process.env.APP_DOMAIN;
            const priceId = process.env.STRIPE_PRICE_ID;

            const userRef  = db.collection('users').doc(uid);
            const userSnap = await userRef.get();

            if (!userSnap.exists) {
                return res.status(404).json({ error: 'User not found' });
            }

            const userData = userSnap.data();
            const email    = userData.email;

            // Get or create Stripe customer
            let stripeCustomerId = userData.stripe_customer_id;
            if (!stripeCustomerId) {
                const existing = await stripe.customers.list({ email, limit: 1 });
                if (existing.data.length > 0) {
                    stripeCustomerId = existing.data[0].id;
                } else {
                    const customer = await stripe.customers.create({
                        email,
                        metadata: { firebase_uid: uid }
                    });
                    stripeCustomerId = customer.id;
                }
                await userRef.update({ stripe_customer_id: stripeCustomerId });
            }

            // Calculate remaining trial days
            const trialStart = userData.trial_start ? userData.trial_start.toDate() : null;
            let trialPeriodDays;
            if (trialStart && !userData.stripe_subscription_id) {
                const elapsedDays = (Date.now() - trialStart.getTime()) / (1000 * 60 * 60 * 24);
                const remaining   = Math.ceil(5 - elapsedDays);
                if (remaining > 0) trialPeriodDays = remaining;
            }

            const sessionParams = {
                mode:                  'subscription',
                customer:              stripeCustomerId,
                allow_promotion_codes: true,
                line_items: [{ price: priceId, quantity: 1 }],
                success_url: `${domain}/?success=true`,
                cancel_url:  `${domain}/?cancelled=true`,
            };

            if (trialPeriodDays) {
                sessionParams.subscription_data = { trial_period_days: trialPeriodDays };
            }

            try {
                const session = await stripe.checkout.sessions.create(sessionParams);
                return res.status(200).json({ url: session.url });
            } catch (err) {
                console.error('Stripe error:', err);
                return res.status(500).json({ error: err.message });
            }
        });
    });

// ─────────────────────────────────────────────────────────────────────────────
// createPortalSession — redirects user to the Stripe Customer Portal
// ─────────────────────────────────────────────────────────────────────────────
exports.createPortalSession = functions
    .runWith({ secrets: ['STRIPE_SECRET'] })
    .https.onRequest((req, res) => {
        corsLib(req, res, async () => {
            if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

            const decoded = await verifyAuth(req, res);
            if (!decoded) return;

            const uid = decoded.uid;
            const stripe = require('stripe')(process.env.STRIPE_SECRET);
            const domain = process.env.APP_DOMAIN;

            const userSnap = await db.collection('users').doc(uid).get();
            if (!userSnap.exists) return res.status(404).json({ error: 'User not found' });

            const userData = userSnap.data();
            const stripeCustomerId = userData.stripe_customer_id;

            if (!stripeCustomerId) {
                return res.status(400).json({ error: 'No billing account found' });
            }

            try {
                const session = await stripe.billingPortal.sessions.create({
                    customer: stripeCustomerId,
                    return_url: `${domain}/index.html?tab=settings`,
                });
                return res.status(200).json({ url: session.url });
            } catch (err) {
                console.error('Stripe portal error:', err);
                return res.status(500).json({ error: err.message });
            }
        });
    });

// ─────────────────────────────────────────────────────────────────────────────
// stripeWebhook — Stripe posts events here
// ─────────────────────────────────────────────────────────────────────────────
exports.stripeWebhook = functions
    .runWith({ secrets: ['STRIPE_SECRET', 'STRIPE_WEBHOOK_SECRET'] })
    .https.onRequest(async (req, res) => {
        const stripe = require('stripe')(process.env.STRIPE_SECRET);
        const sig    = req.headers['stripe-signature'];
        let event;

        try {
            event = stripe.webhooks.constructEvent(
                req.rawBody,
                sig,
                process.env.STRIPE_WEBHOOK_SECRET
            );
        } catch (err) {
            console.error('Webhook signature verification failed:', err.message);
            return res.status(400).send(`Webhook Error: ${err.message}`);
        }

        try {
            switch (event.type) {
                case 'customer.subscription.created': {
                    const sub        = event.data.object;
                    const userRecord = await getUserByStripeCustomerId(sub.customer);
                    if (userRecord) {
                        await db.collection('users').doc(userRecord.uid).update({
                            subscription_status:    'active',
                            stripe_subscription_id: sub.id,
                        });
                    }
                    break;
                }
                case 'customer.subscription.updated': {
                    const sub        = event.data.object;
                    const userRecord = await getUserByStripeCustomerId(sub.customer);
                    if (userRecord) {
                        await db.collection('users').doc(userRecord.uid).update({
                            subscription_status:    mapStripeStatus(sub.status),
                            stripe_subscription_id: sub.id,
                        });
                    }
                    break;
                }
                case 'customer.subscription.deleted': {
                    const sub        = event.data.object;
                    const userRecord = await getUserByStripeCustomerId(sub.customer);
                    if (userRecord) {
                        await db.collection('users').doc(userRecord.uid).update({
                            subscription_status: 'cancelled',
                        });
                    }
                    break;
                }
                case 'charge.failed': {
                    const charge     = event.data.object;
                    const userRecord = await getUserByStripeCustomerId(charge.customer);
                    if (userRecord) {
                        await db.collection('users').doc(userRecord.uid).update({
                            subscription_status: 'past_due',
                        });
                    }
                    break;
                }
                default:
                    break;
            }
        } catch (err) {
            console.error(`Error handling event ${event.type}:`, err);
        }

        res.status(200).json({ received: true });
    });
