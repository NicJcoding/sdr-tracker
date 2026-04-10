// ─────────────────────────────────────────────────────────────────────────────
// auth.js
// Initialises Firebase, exposes auth/db/functions handles, and provides
// helpers for subscription/trial status checks used by both login.html and
// app.html.
// ─────────────────────────────────────────────────────────────────────────────

// firebase-config.js must be loaded before this file (it defines firebaseConfig)
firebase.initializeApp(firebaseConfig);

const auth      = firebase.auth();
const db        = firebase.firestore();
const functions = firebase.functions();

// Require sign-in on every new browser session (don't stay logged in after closing)
auth.setPersistence(firebase.auth.Auth.Persistence.SESSION);

// ── Constants ─────────────────────────────────────────────────────────────────
const TRIAL_DAYS = 7;

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Returns the Firestore user document for the given uid.
 * Resolves to null if the document does not exist.
 */
async function getUserDoc(uid) {
    const snap = await db.collection('users').doc(uid).get();
    return snap.exists ? snap.data() : null;
}

/**
 * Creates the Firestore user document for a brand-new signup.
 *
 * If the email has a used_trials record:
 *   - Was on an active paid plan → expired immediately (must re-subscribe)
 *   - Was mid-trial → restore original trial_start so remaining days carry over
 *   - Trial was already expired → expired immediately
 * Otherwise → fresh 7-day trial.
 */
async function createUserDoc(uid, email) {
    const emailKey      = (email || '').toLowerCase();
    const usedTrialSnap = emailKey
        ? await db.collection('used_trials').doc(emailKey).get()
        : null;

    let trialStart = firebase.firestore.FieldValue.serverTimestamp();
    let status     = 'trial';

    if (usedTrialSnap && usedTrialSnap.exists) {
        const prev = usedTrialSnap.data();

        if (prev.subscription_status === 'active') {
            // Was a paid subscriber — no free trial on re-signup
            status = 'expired';
        } else if (prev.subscription_status === 'trial' && prev.trial_start) {
            // Still had trial days — restore original start date so remaining days carry over
            trialStart = prev.trial_start;
            status     = 'trial';
        } else {
            // Trial was already expired when they deleted
            status = 'expired';
        }
    }

    await db.collection('users').doc(uid).set({
        email,
        trial_start:         trialStart,
        subscription_status: status,
    });
}

/**
 * Computes how many full days of trial remain.
 * Returns a negative number if the trial has expired.
 * Returns TRIAL_DAYS if trial_start is null/missing (safe fallback).
 */
function trialDaysRemaining(userData) {
    if (!userData || !userData.trial_start) return TRIAL_DAYS;
    const startMs  = userData.trial_start.toDate().getTime();
    const nowMs    = Date.now();
    const elapsed  = (nowMs - startMs) / (1000 * 60 * 60 * 24); // days
    return Math.ceil(TRIAL_DAYS - elapsed);
}

/**
 * Returns one of three states for the current user:
 *   'active'  – paid subscriber, full access
 *   'trial'   – within the free trial window
 *   'expired' – trial ended and not subscribed
 */
function getAccessState(userData) {
    if (!userData) return 'expired';

    const status = userData.subscription_status;

    if (status === 'active') return 'active';

    // past_due / cancelled still blocks after trial
    const daysLeft = trialDaysRemaining(userData);
    if (daysLeft > 0) return 'trial';

    return 'expired';
}

/**
 * Sign out the current user and redirect to login.html.
 */
async function signOut() {
    await auth.signOut();
    window.location.href = 'login.html';
}

/**
 * Sign in with Google popup. Creates user doc if first time.
 */
async function signInWithGoogle() {
    const provider = new firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    const cred = await auth.signInWithPopup(provider);
    const user = cred.user;
    // Create user doc if it doesn't exist yet
    const existing = await getUserDoc(user.uid);
    if (!existing) {
        await createUserDoc(user.uid, user.email);
    }
    return user;
}
