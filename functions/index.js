'use strict';

const { onRequest }         = require('firebase-functions/v2/https');
const { onSchedule }        = require('firebase-functions/v2/scheduler');
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { defineSecret }      = require('firebase-functions/params');
const admin                 = require('firebase-admin');
const { Resend }            = require('resend');

const RESEND_API_KEY = defineSecret('RESEND_API_KEY');

admin.initializeApp();

const db = admin.firestore();

const ALLOWED_ORIGINS = [
    'https://mysdrtracker.com',
    'https://www.mysdrtracker.com',
    'https://my-sdr-tracker.web.app',
];

// ── Helper: look up a Firestore user by their Stripe customer id ──────────────
async function getUserByStripeCustomerId(customerId) {
    // First try: look up by stripe_customer_id field in Firestore
    const snap = await db
        .collection('users')
        .where('stripe_customer_id', '==', customerId)
        .limit(1)
        .get();
    if (!snap.empty) return { uid: snap.docs[0].id, data: snap.docs[0].data() };

    // Fallback: fetch customer from Stripe and use firebase_uid metadata
    try {
        const stripe = require('stripe')(process.env.STRIPE_SECRET);
        const customer = await stripe.customers.retrieve(customerId);
        const uid = customer.metadata && customer.metadata.firebase_uid;
        if (uid) {
            const docSnap = await db.collection('users').doc(uid).get();
            if (docSnap.exists) return { uid, data: docSnap.data() };
        }
    } catch (e) {
        console.error('Stripe customer lookup failed:', e.message);
    }
    return null;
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
// createCheckoutSession
// ─────────────────────────────────────────────────────────────────────────────
exports.createCheckoutSession = onRequest(
    {
        secrets:        ['STRIPE_SECRET'],
        timeoutSeconds: 30,
        memory:         '256MiB',
        cors:           ALLOWED_ORIGINS,
    },
    async (req, res) => {
        if (req.method !== 'POST') {
            return res.status(405).json({ error: 'Method not allowed' });
        }

        const decoded = await verifyAuth(req, res);
        if (!decoded) return;

        const uid     = decoded.uid;
        const stripe  = require('stripe')(process.env.STRIPE_SECRET);
        const domain  = process.env.APP_DOMAIN;
        const plan    = ['annual', 'founder'].includes(req.body.plan) ? req.body.plan : 'monthly';
        const priceId = plan === 'annual'
            ? process.env.STRIPE_PRICE_ID_ANNUAL
            : plan === 'founder'
                ? process.env.STRIPE_PRICE_ID_FOUNDER
                : process.env.STRIPE_PRICE_ID;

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
                console.log(`Found existing Stripe customer ${stripeCustomerId} for uid ${uid}`);
            } else {
                const customer = await stripe.customers.create({
                    email,
                    metadata: { firebase_uid: uid }
                });
                stripeCustomerId = customer.id;
                console.log(`Created new Stripe customer ${stripeCustomerId} for uid ${uid}`);
            }
            await userRef.update({ stripe_customer_id: stripeCustomerId });
            console.log(`Saved stripe_customer_id ${stripeCustomerId} to Firestore for uid ${uid}`);
        }

        const sessionParams = {
            mode:                  plan === 'founder' ? 'payment' : 'subscription',
            customer:              stripeCustomerId,
            allow_promotion_codes: true,
            line_items: [{ price: priceId, quantity: 1 }],
            success_url: `${domain}/app.html?subscribed=true&plan=${plan}`,
            cancel_url:  `${domain}/app.html?cancelled=true`,
        };

        try {
            const session = await stripe.checkout.sessions.create(sessionParams);
            return res.status(200).json({ url: session.url });
        } catch (err) {
            console.error('Stripe error:', err);
            return res.status(500).json({ error: 'Could not create checkout session.' });
        }
    }
);

// ─────────────────────────────────────────────────────────────────────────────
// createPortalSession
// ─────────────────────────────────────────────────────────────────────────────
exports.createPortalSession = onRequest(
    {
        secrets:        ['STRIPE_SECRET'],
        timeoutSeconds: 30,
        memory:         '256MiB',
        cors:           ALLOWED_ORIGINS,
    },
    async (req, res) => {
        if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

        const decoded = await verifyAuth(req, res);
        if (!decoded) return;

        const uid    = decoded.uid;
        const stripe = require('stripe')(process.env.STRIPE_SECRET);
        const domain = process.env.APP_DOMAIN;

        const userSnap = await db.collection('users').doc(uid).get();
        if (!userSnap.exists) return res.status(404).json({ error: 'User not found' });

        const userData         = userSnap.data();
        const stripeCustomerId = userData.stripe_customer_id;

        if (!stripeCustomerId) {
            return res.status(400).json({ error: 'No billing account found' });
        }

        try {
            const session = await stripe.billingPortal.sessions.create({
                customer:   stripeCustomerId,
                return_url: `${domain}/index.html?tab=settings`,
            });
            return res.status(200).json({ url: session.url });
        } catch (err) {
            console.error('Stripe portal error:', err);
            return res.status(500).json({ error: 'Could not open billing portal.' });
        }
    }
);

// ─────────────────────────────────────────────────────────────────────────────
// stripeWebhook — Stripe posts signed events here
// ─────────────────────────────────────────────────────────────────────────────
exports.stripeWebhook = onRequest(
    {
        secrets:        ['STRIPE_SECRET', 'STRIPE_WEBHOOK_SECRET'],
        timeoutSeconds: 30,
        memory:         '256MiB',
    },
    async (req, res) => {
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
                case 'customer.subscription.created':
                case 'customer.subscription.updated': {
                    const sub        = event.data.object;
                    const userRecord = await getUserByStripeCustomerId(sub.customer);
                    if (userRecord) {
                        const plan     = sub.plan || (sub.items && sub.items.data[0] && sub.items.data[0].price) || {};
                        const interval = plan.interval || 'month';
                        const amount   = plan.amount || plan.unit_amount || 0;

                        // Next renewal: billing_cycle_anchor + 1 interval
                        let renewalDate = null;
                        if (sub.billing_cycle_anchor) {
                            const anchor = new Date(sub.billing_cycle_anchor * 1000);
                            if (interval === 'year') {
                                anchor.setFullYear(anchor.getFullYear() + 1);
                            } else {
                                anchor.setMonth(anchor.getMonth() + 1);
                            }
                            renewalDate = anchor.toISOString().split('T')[0]; // YYYY-MM-DD
                        }

                        await db.collection('users').doc(userRecord.uid).update({
                            subscription_status:    mapStripeStatus(sub.status),
                            stripe_subscription_id: sub.id,
                            plan_interval:          interval,
                            plan_amount:            amount,
                            ...(renewalDate ? { renewal_date: renewalDate } : {}),
                        });
                        console.log(`Updated subscription for uid ${userRecord.uid}: ${sub.status}, renews ${renewalDate}`);

                        // Notify owner on new subscription only
                        if (event.type === 'customer.subscription.created') {
                            const userData  = (await db.collection('users').doc(userRecord.uid).get()).data() || {};
                            const userEmail = userData.email || 'unknown';
                            const planLabel = interval === 'year' ? 'Annual ($99)' : 'Monthly ($11.99)';
                            const resend    = new Resend(RESEND_API_KEY.value());
                            resend.emails.send({
                                from:    'SDR Tracker <support@mysdrtracker.com>',
                                to:      ['support@mysdrtracker.com'],
                                subject: `New Subscriber — ${userEmail}`,
                                text:    `New subscription!\n\nEmail: ${userEmail}\nPlan: ${planLabel}\nRenews: ${renewalDate || 'unknown'}`,
                            }).catch(err => console.error('New sub notification failed:', err));
                        }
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
                // Founding Member — one-time payment via Stripe Payment Link
                case 'checkout.session.completed': {
                    const session = event.data.object;
                    // Only handle one-time payments (not subscription checkouts)
                    if (session.mode !== 'payment') break;
                    const userRecord = await getUserByStripeCustomerId(session.customer);
                    if (userRecord) {
                        const userData = (await db.collection('users').doc(userRecord.uid).get()).data() || {};
                        await db.collection('users').doc(userRecord.uid).update({
                            subscription_status: 'active',
                            plan_interval:       'founder',
                            plan_amount:         5000,
                        });
                        console.log(`Founding Member activated for uid ${userRecord.uid}`);

                        const resend = new Resend(RESEND_API_KEY.value());
                        const buyerEmail = session.customer_details?.email || userData.email;
                        const firstName  = userData.first_name || buyerEmail;

                        // Welcome email to buyer
                        if (buyerEmail) {
                            resend.emails.send({
                                from:    'SDR Tracker <support@mysdrtracker.com>',
                                to:      [buyerEmail],
                                subject: 'Welcome, Founding Member!',
                                html: `<p>Hey ${firstName},</p>
<p>You're officially a Founding Member of SDR Tracker. Thank you — this means a lot.</p>
<p>You now have <strong>lifetime access</strong> to everything SDR Tracker offers. No renewals, no price hikes, ever.</p>
<p>Your account is already upgraded. Sign in and you'll see your Founding Member status in Settings.</p>
<p>If you have questions or feedback, just reply to this email — it goes straight to me.</p>
<p>— Nic</p>`,
                                text: `Hey ${firstName},\n\nYou're officially a Founding Member of SDR Tracker. Thank you — this means a lot.\n\nYou now have lifetime access to everything SDR Tracker offers. No renewals, no price hikes, ever.\n\nYour account is already upgraded. Sign in and you'll see your Founding Member status in Settings.\n\nIf you have questions, just reply to this email.\n\n— Nic`,
                            }).catch(err => console.error('Founder welcome email failed:', err));
                        }

                        // Notification to owner
                        resend.emails.send({
                            from:     'SDR Tracker <support@mysdrtracker.com>',
                            to:       ['support@mysdrtracker.com'],
                            reply_to: buyerEmail || 'unknown',
                            subject:  `New Founding Member — ${buyerEmail || 'unknown'}`,
                            text:     `Someone just bought the Founding Member plan!\n\nEmail: ${buyerEmail || 'unknown'}\nName: ${firstName}\nAmount: $50`,
                        }).catch(err => console.error('Founder owner notification failed:', err));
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
    }
);

// ─────────────────────────────────────────────────────────────────────────────
// sendContactEmail
// ─────────────────────────────────────────────────────────────────────────────
exports.sendContactEmail = onRequest(
    {
        secrets:        ['RESEND_API_KEY'],
        timeoutSeconds: 30,
        cors:           ALLOWED_ORIGINS,
    },
    async (req, res) => {
        if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

        const decoded = await verifyAuth(req, res);
        if (!decoded) return;

        const { name, email, subject, message } = req.body;
        if (!name || !email || !message) {
            return res.status(400).json({ error: 'Missing required fields' });
        }

        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(email)) {
            return res.status(400).json({ error: 'Invalid email address' });
        }

        function esc(str) {
            return String(str || '')
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;');
        }

        const safeName    = esc(name);
        const safeEmail   = esc(email);
        const safeSubject = esc(subject || 'General');
        const safeMessage = esc(message).replace(/\n/g, '<br/>');

        const resend = new Resend(RESEND_API_KEY.value());

        try {
            await resend.emails.send({
                from:     'SDR Tracker <support@mysdrtracker.com>',
                to:       ['support@mysdrtracker.com'],
                reply_to: email,
                subject:  `Contact: ${subject || 'General'} — from ${name}`,
                text:     `Name: ${name}\nEmail: ${email}\nTopic: ${subject || 'General'}\n\n${message}`,
                html:     `<p><strong>Name:</strong> ${safeName}</p><p><strong>Email:</strong> ${safeEmail}</p><p><strong>Topic:</strong> ${safeSubject}</p><hr/><p>${safeMessage}</p>`,
            });
            return res.status(200).json({ success: true });
        } catch (err) {
            console.error('Email send error:', err);
            return res.status(500).json({ error: 'Failed to send email' });
        }
    }
);

// ─────────────────────────────────────────────────────────────────────────────
// sendFeedbackEmail — called when a user submits in-app feedback
// ─────────────────────────────────────────────────────────────────────────────
exports.sendFeedbackEmail = onRequest(
    {
        secrets:        ['RESEND_API_KEY'],
        timeoutSeconds: 30,
        cors:           ALLOWED_ORIGINS,
    },
    async (req, res) => {
        if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

        const decoded = await verifyAuth(req, res);
        if (!decoded) return;

        const { text } = req.body;
        if (!text || typeof text !== 'string' || text.trim().length === 0) {
            return res.status(400).json({ error: 'Feedback text is required' });
        }
        if (text.length > 5000) {
            return res.status(400).json({ error: 'Feedback too long' });
        }

        const userSnap  = await db.collection('users').doc(decoded.uid).get();
        const userEmail = userSnap.exists
            ? (userSnap.data().email || decoded.email || 'unknown')
            : (decoded.email || 'unknown');

        function esc(str) {
            return String(str || '')
                .replace(/&/g, '&amp;').replace(/</g, '&lt;')
                .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        }

        const safeEmail   = esc(userEmail);
        const safeMessage = esc(text.trim()).replace(/\n/g, '<br/>');

        const resend = new Resend(RESEND_API_KEY.value());

        try {
            await resend.emails.send({
                from:     'SDR Tracker <support@mysdrtracker.com>',
                to:       ['support@mysdrtracker.com'],
                reply_to: userEmail,
                subject:  `Feedback from ${userEmail}`,
                text:     `From: ${userEmail}\n\n${text.trim()}`,
                html:     `<p><strong>From:</strong> <a href="mailto:${safeEmail}">${safeEmail}</a></p><hr/><p>${safeMessage}</p>`,
            });
            return res.status(200).json({ success: true });
        } catch (err) {
            console.error('Feedback email error:', err);
            return res.status(500).json({ error: 'Failed to send feedback email' });
        }
    }
);

// ─────────────────────────────────────────────────────────────────────────────
// sendDailyReminders — runs every hour, emails users whose reminder time matches
// their current local hour. Skips weekends and users who already logged today.
// ─────────────────────────────────────────────────────────────────────────────
exports.sendDailyReminders = onSchedule(
    {
        schedule:       '0 * * * *', // top of every hour, UTC
        timeZone:       'UTC',
        secrets:        ['RESEND_API_KEY'],
        timeoutSeconds: 120,
    },
    async () => {
        const now       = new Date();
        const usersSnap = await db.collection('users')
            .where('reminder_enabled', '==', true)
            .get();

        if (usersSnap.empty) return;

        const resend = new Resend(RESEND_API_KEY.value());
        const sends  = [];

        for (const doc of usersSnap.docs) {
            const user = doc.data();
            if (!user.email || !user.reminder_time || !user.reminder_timezone) continue;

            let userHour;
            try {
                const fmt = new Intl.DateTimeFormat('en-US', {
                    timeZone: user.reminder_timezone,
                    hour:     'numeric',
                    hour12:   false,
                });
                userHour = parseInt(fmt.format(now), 10);
            } catch {
                continue;
            }

            const [reminderHour] = user.reminder_time.split(':').map(Number);
            if (userHour !== reminderHour) continue;

            const weekday = new Intl.DateTimeFormat('en-US', {
                timeZone: user.reminder_timezone,
                weekday:  'long',
            }).format(now);
            if (weekday === 'Saturday' || weekday === 'Sunday') continue;

            const todayStr = new Intl.DateTimeFormat('en-CA', {
                timeZone: user.reminder_timezone,
            }).format(now);

            const todayLogSnap = await db
                .collection('users').doc(doc.id)
                .collection('logs').where('date', '==', todayStr)
                .limit(1).get();
            if (!todayLogSnap.empty) continue;

            const firstName = user.first_name || user.email.split('@')[0];
            const fmtTime   = user.reminder_time.replace(/^(\d+):(\d+)$/, (_, h, m) => {
                const hr = parseInt(h, 10);
                return `${hr % 12 || 12}:${m} ${hr >= 12 ? 'PM' : 'AM'}`;
            });

            sends.push(
                resend.emails.send({
                    from:    'SDR Tracker <support@mysdrtracker.com>',
                    to:      [user.email],
                    subject: `Log today before you forget, ${firstName}`,
                    html: `
<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="padding:40px 20px">
<tr><td align="center">
<table width="520" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08)">
  <tr><td style="background:linear-gradient(135deg,#4f9cf9,#a78bfa);padding:32px 40px">
    <p style="margin:0;font-size:22px;font-weight:700;color:#ffffff">SDR Tracker</p>
  </td></tr>
  <tr><td style="padding:36px 40px">
    <p style="margin:0 0 8px;font-size:20px;font-weight:700;color:#0f172a">Hey ${firstName},</p>
    <p style="margin:0 0 24px;font-size:16px;color:#475569;line-height:1.6">
      Your daily reminder is firing. You haven't logged today's activity yet — take 30 seconds to capture it before the day slips away.
    </p>
    <p style="margin:0 0 24px;font-size:14px;color:#64748b;line-height:1.6">
      The best reps always know their numbers. Keep yours up to date.
    </p>
    <a href="https://mysdrtracker.com/app.html" style="display:inline-block;background:#4f9cf9;color:#ffffff;font-size:15px;font-weight:600;padding:14px 32px;border-radius:8px;text-decoration:none">
      Log Today's Activity
    </a>
    <p style="margin:28px 0 0;font-size:12px;color:#94a3b8">
      You set this reminder for ${fmtTime} on weekdays.
      To turn it off, go to <a href="https://mysdrtracker.com/app.html#settings" style="color:#4f9cf9">Settings</a>.
    </p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`,
                    text: `Hey ${firstName}, you haven't logged today's activity yet. Log now at https://mysdrtracker.com/app.html\n\nTo disable this reminder, visit Settings in the app.`,
                }).catch(err => console.error(`Reminder failed for ${user.email}:`, err))
            );
        }

        await Promise.all(sends);
        console.log(`Sent ${sends.length} reminder emails at ${now.toISOString()}`);
    }
);

// ─────────────────────────────────────────────────────────────────────────────
// newsletterSignup — saves email to Firestore and sends a welcome email
// ─────────────────────────────────────────────────────────────────────────────
exports.newsletterSignup = onRequest(
    {
        secrets:        ['RESEND_API_KEY'],
        timeoutSeconds: 30,
        cors:           [...ALLOWED_ORIGINS, 'https://mysdrtracker.com'],
    },
    async (req, res) => {
        if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

        const { email } = req.body;
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ error: 'Valid email required' });
        }

        const emailKey = email.toLowerCase().trim();

        const existing = await db.collection('newsletter').doc(emailKey).get();
        if (existing.exists) {
            return res.status(200).json({ success: true, duplicate: true });
        }

        await db.collection('newsletter').doc(emailKey).set({
            email:      emailKey,
            signedUpAt: admin.firestore.FieldValue.serverTimestamp(),
            source:     'landing_page',
        });

        const resend = new Resend(RESEND_API_KEY.value());

        // Notify Nicolas
        resend.emails.send({
            from:    'SDR Tracker <support@mysdrtracker.com>',
            to:      ['support@mysdrtracker.com'],
            subject: `📧 Newsletter signup — ${emailKey}`,
            text:    `New newsletter signup:\nEmail: ${emailKey}\nTime: ${new Date().toISOString()}`,
        }).catch(err => console.error('Owner notification failed:', err));

        // Welcome email to subscriber
        resend.emails.send({
            from:    'SDR Tracker <support@mysdrtracker.com>',
            to:      [emailKey],
            subject: "You're on the list",
            html: `
<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="padding:40px 20px">
<tr><td align="center">
<table width="520" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08)">
  <tr><td style="background:linear-gradient(135deg,#4f9cf9,#a78bfa);padding:32px 40px">
    <p style="margin:0;font-size:22px;font-weight:700;color:#ffffff">SDR Tracker</p>
  </td></tr>
  <tr><td style="padding:36px 40px">
    <p style="margin:0 0 16px;font-size:20px;font-weight:700;color:#0f172a">You're on the list.</p>
    <p style="margin:0 0 24px;font-size:16px;color:#475569;line-height:1.6">
      We'll let you know whenever we ship something new. No spam — just product updates when they matter.
    </p>
    <p style="margin:0 0 24px;font-size:15px;color:#475569;line-height:1.6">
      In the meantime, if you haven't tried SDR Tracker yet — it's free for 7 days, no card required.
    </p>
    <a href="https://mysdrtracker.com/login.html?signup=true" style="display:inline-block;background:#4f9cf9;color:#ffffff;font-size:15px;font-weight:600;padding:14px 32px;border-radius:8px;text-decoration:none">
      Start Free Trial
    </a>
    <p style="margin:28px 0 0;font-size:12px;color:#94a3b8">
      You're receiving this because you signed up at mysdrtracker.com.
      <a href="mailto:support@mysdrtracker.com?subject=Unsubscribe" style="color:#94a3b8">Unsubscribe</a>
    </p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`,
            text: `You're on the list.\n\nWe'll let you know when we ship new features. No spam.\n\nTry SDR Tracker free: https://mysdrtracker.com/login.html?signup=true\n\nTo unsubscribe, reply with "unsubscribe".`,
        }).catch(err => console.error('Welcome email failed:', err));

        return res.status(200).json({ success: true });
    }
);

// ─────────────────────────────────────────────────────────────────────────────
// notifyNewSignup — fires when a new user doc is created in Firestore
// ─────────────────────────────────────────────────────────────────────────────
exports.notifyNewSignup = onDocumentCreated(
    {
        document:       'users/{uid}',
        secrets:        ['RESEND_API_KEY'],
        timeoutSeconds: 30,
    },
    async (event) => {
        const data = event.data && event.data.data();
        if (!data) return;

        const email     = data.email      || 'unknown';
        const firstName = data.first_name || '';
        const role      = data.role       || '';
        const signedUp  = new Date().toLocaleString('en-US', { timeZone: 'America/New_York' });

        const resend = new Resend(RESEND_API_KEY.value());

        await resend.emails.send({
            from:     'SDR Tracker <support@mysdrtracker.com>',
            to:       ['support@mysdrtracker.com'],
            reply_to: email,
            subject:  `🆕 New signup — ${email}`,
            text: [
                `New user just signed up!`,
                ``,
                `Email:     ${email}`,
                `Name:      ${firstName || '(not set)'}`,
                `Role:      ${role || '(not set)'}`,
                `Time (ET): ${signedUp}`,
                ``,
                `Reply directly to this email to reach them.`,
            ].join('\n'),
        }).catch(err => console.error('New signup notification failed:', err));
    }
);
