// ─────────────────────────────────────────────────────────────────────────────
// app.js
// Main application logic. Requires auth.js (and therefore firebase-config.js)
// to be loaded first so that `auth`, `db`, and `functions` are available.
// ─────────────────────────────────────────────────────────────────────────────

// ── Theme ─────────────────────────────────────────────────────────────────────
function applyTheme(pref) {
    const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const useDark = pref === 'dark' || (pref === 'system' && systemDark);
    document.documentElement.setAttribute('data-theme', useDark ? 'dark' : 'light');

    document.querySelectorAll('.theme-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.themeVal === pref);
    });

    // Destroy charts so they get rebuilt with new colors on next updateDashboard call
    if (typeof funnelChart !== 'undefined' && funnelChart)   { funnelChart.destroy();   funnelChart = null; }
    if (typeof activityChart !== 'undefined' && activityChart) { activityChart.destroy(); activityChart = null; }
    const dashboardView = document.getElementById('dashboard');
    if (dashboardView && dashboardView.classList.contains('active') && typeof updateDashboard === 'function') {
        updateDashboard();
    }
}

function initTheme() {
    const saved = localStorage.getItem('sdr-theme') || 'dark';
    applyTheme(saved);
}

document.querySelectorAll('.theme-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        const val = btn.dataset.themeVal;
        localStorage.setItem('sdr-theme', val);
        applyTheme(val);
    });
});

// Listen for system theme changes
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    const saved = localStorage.getItem('sdr-theme') || 'dark';
    if (saved === 'system') applyTheme('system');
});

// ── State (must be before initTheme so applyTheme can reference these) ────────
let logs           = [];
let editingId      = null;
let activePeriod   = 'week';
let currentUid      = null;
let currentUserData = null;
let tutorialQueued   = false;   // ensures tutorial fires at most once per session
let tutorialRunning  = false;   // true while tutorial overlay is visible
let logsUnsubscribe    = null;
let funnelChart        = null;
let activityChart      = null;
let journalUnsubscribe = null;
let journalEntries     = [];
let journalDisplayLimit = 25;
let editingJournalId   = null;
let selectedTags       = [];
let userCustomTags     = [];   // [{name, color}] — saved to Firestore
let hiddenPresets      = [];   // preset names hidden by user — saved to Firestore
let activeFilter       = 'all';
let userQuota          = { calls: 0, sals: 0, sqos: 0 };
let currentMonthData      = null;    // doc from users/{uid}/months/{YYYY-MM}
let monthDataLoaded       = false;   // true after first months onSnapshot fires
let monthPromptShownThisSession = false; // only auto-prompt once per page load
let monthArchive      = [];      // past month docs (loaded once)
let monthsUnsubscribe = null;

initTheme();

// ── Helpers ───────────────────────────────────────────────────────────────────
function todayISO() {
    return new Date().toISOString().slice(0, 10);
}

function formatDate(iso) {
    const [y, m, d] = iso.split('-');
    return `${m}/${d}/${y}`;
}

function currentMonthKey() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function getWeekdaysInMonth(year, month) {
    const daysInMonth = new Date(year, month, 0).getDate();
    let count = 0;
    for (let d = 1; d <= daysInMonth; d++) {
        const day = new Date(year, month - 1, d).getDay();
        if (day >= 1 && day <= 5) count++;
    }
    return count;
}

function getWeekdaysPassed(year, month) {
    const today = new Date();
    const todayDate = (today.getFullYear() === year && today.getMonth() + 1 === month)
        ? today.getDate() - 1   // days before today
        : new Date(year, month, 0).getDate(); // past month: all days
    let count = 0;
    for (let d = 1; d <= todayDate; d++) {
        const day = new Date(year, month - 1, d).getDay();
        if (day >= 1 && day <= 5) count++;
    }
    return count;
}

function getWeekdaysRemaining(year, month) {
    const today = new Date();
    const daysInMonth = new Date(year, month, 0).getDate();
    let count = 0;
    for (let d = today.getDate(); d <= daysInMonth; d++) {
        if (today.getFullYear() !== year || today.getMonth() + 1 !== month) break;
        const day = new Date(year, month - 1, d).getDay();
        if (day >= 1 && day <= 5) count++;
    }
    return count;
}

function getPaceNeeded(goal, logged, prior, daysRemaining) {
    if (daysRemaining <= 0) return 0;
    return Math.max(0, (goal - logged - prior) / daysRemaining);
}

function getCurrentPace(logged, prior, daysPassed) {
    return (logged + prior) / Math.max(1, daysPassed);
}

function paceStatus(needed, actual) {
    if (actual >= needed)        return 'green';
    if (actual >= needed * 0.85) return 'yellow';
    if (actual >= needed * 0.65) return 'orange';
    return 'red';
}

function getMonthLogs(year, month) {
    const prefix = `${year}-${String(month).padStart(2, '0')}`;
    return logs.filter(l => l.date.startsWith(prefix));
}

function getFilteredLogs(period) {
    if (period === 'all') return logs;
    const now = new Date();
    let cutoff;
    if (period === 'week') {
        const day = now.getDay();
        cutoff = new Date(now);
        cutoff.setDate(now.getDate() - day);
        cutoff.setHours(0, 0, 0, 0);
    } else {
        cutoff = new Date(now.getFullYear(), now.getMonth(), 1);
    }
    return logs.filter(l => new Date(l.date) >= cutoff);
}

function num(val) {
    return parseInt(val, 10) || 0;
}

function toast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    setTimeout(() => el.classList.remove('show'), 2500);
}

function escapeHtml(str) {
    return (str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── Personal Best Detection ───────────────────────────────────────────────────
function checkPersonalBests(newLog) {
    if (!newLog || editingId) return; // skip on edits
    const prevLogs = logs; // snapshot before this log is added
    if (prevLogs.length === 0) return;

    const messages = [];
    const calls    = num(newLog.calls);
    const connects = num(newLog.connects);
    const sals     = num(newLog.sals);

    const bestCalls    = Math.max(...prevLogs.map(l => num(l.calls)));
    const bestConnects = Math.max(...prevLogs.map(l => num(l.connects)));
    const bestSals     = Math.max(...prevLogs.map(l => num(l.sals ?? l.meetings)));

    if (calls > 0    && calls    > bestCalls)    messages.push(`New personal best: ${calls} calls!`);
    if (connects > 0 && connects > bestConnects) messages.push(`New personal best: ${connects} connects!`);
    if (sals > 0     && sals     > bestSals)     messages.push(`New personal best: ${sals} SALs in a day!`);

    if (messages.length > 0) {
        setTimeout(() => {
            messages.forEach((msg, i) => setTimeout(() => toast(msg), i * 800));
        }, 600);
    }
}

// ── Subscription UI ───────────────────────────────────────────────────────────

/**
 * Called once per auth state change (and once on snapshot update if needed).
 * Shows/hides the trial banner and paywall overlay based on the user's
 * subscription state.
 */
// ── Welcome / Onboarding ──────────────────────────────────────────────────────

function showWelcomeScreen() {
    document.getElementById('welcome-overlay').style.display = 'flex';

    let selectedRole = null;

    // ── Step navigation ───────────────────────────────────────────────────────
    function goToStep(n) {
        document.querySelectorAll('.ob-step').forEach(s => s.style.display = 'none');
        document.getElementById(`ob-step-${n}`).style.display = 'block';
        document.querySelectorAll('.ob-dot').forEach(d => {
            const stepNum = parseInt(d.dataset.step);
            d.classList.toggle('ob-dot--active', stepNum === n);
            d.classList.toggle('ob-dot--done', stepNum < n);
        });
    }

    // ── Step 1: Terms + Name ──────────────────────────────────────────────────
    const checkbox = document.getElementById('terms-checkbox');
    const next1    = document.getElementById('ob-next-1');
    function updateNext1() {
        next1.disabled = !checkbox.checked;
    }
    checkbox.addEventListener('change', updateNext1);
    next1.addEventListener('click', () => goToStep(2));

    // ── Step 2: Role ──────────────────────────────────────────────────────────
    document.querySelectorAll('.ob-role-card').forEach(card => {
        card.addEventListener('click', () => {
            document.querySelectorAll('.ob-role-card').forEach(c => c.classList.remove('ob-role-card--selected'));
            card.classList.add('ob-role-card--selected');
            selectedRole = card.dataset.role;
            document.getElementById('ob-next-2').disabled = false;

            // Adjust quota labels for AE
            if (selectedRole === 'ae') {
                document.getElementById('ob-label-primary').textContent   = 'Deals Closed Target';
                document.getElementById('ob-label-secondary').textContent = 'Revenue Target ($)';
                document.getElementById('ob-quota-primary').placeholder   = 'e.g. 8';
                document.getElementById('ob-quota-secondary').placeholder = 'e.g. 50000';
            } else {
                document.getElementById('ob-label-primary').textContent   = 'SAL Target';
                document.getElementById('ob-label-secondary').textContent = 'SQO Target';
                document.getElementById('ob-quota-primary').placeholder   = 'e.g. 20';
                document.getElementById('ob-quota-secondary').placeholder = 'e.g. 10';
            }
        });
    });
    document.getElementById('ob-next-2').addEventListener('click', () => goToStep(3));

    // ── Step 3: Quota ─────────────────────────────────────────────────────────
    document.getElementById('ob-next-3').addEventListener('click',  () => goToStep(4));
    document.getElementById('ob-skip-3').addEventListener('click',  () => goToStep(4));

    // ── Step 4: Finish ────────────────────────────────────────────────────────
    document.getElementById('ob-finish').addEventListener('click', async () => {
        const btn = document.getElementById('ob-finish');
        btn.disabled    = true;
        btn.textContent = 'Setting up your tracker…';

        const firstName = (document.getElementById('ob-name-input').value || '').trim();

        const quota = {
            sals: num(document.getElementById('ob-quota-primary').value),
            sqos: num(document.getElementById('ob-quota-secondary').value),
        };

        const trackedKpis = Array.from(
            document.querySelectorAll('.ob-kpi-item input:checked')
        ).map(cb => cb.value);

        try {
            await db.collection('users').doc(currentUid).update({
                onboarding_complete: true,
                role:                selectedRole,
                first_name:          firstName,
                quota,
                tracked_kpis:        trackedKpis,
            });
            userQuota = quota;
            document.getElementById('welcome-overlay').style.display = 'none';
            updateQuotaBars();
            // Force tutorial after onboarding — clear any stale localStorage flag first
            localStorage.removeItem(TUT_KEY);
            tutorialQueued = true;
            setTimeout(() => startTutorial(true), 600);
        } catch (err) {
            console.error('Onboarding error:', err);
            toast('Could not save your setup. Please try again.');
            btn.disabled    = false;
            btn.textContent = 'Get Started';
        }
    });

    // ── Modals ────────────────────────────────────────────────────────────────
    document.getElementById('show-terms-btn').addEventListener('click', () => {
        document.getElementById('terms-modal').style.display = 'flex';
    });
    document.getElementById('show-terms-btn-2').addEventListener('click', () => {
        document.getElementById('terms-modal').style.display = 'flex';
    });
    document.getElementById('close-terms').addEventListener('click', () => {
        document.getElementById('terms-modal').style.display = 'none';
    });
    document.getElementById('accept-terms').addEventListener('click', () => {
        document.getElementById('terms-modal').style.display = 'none';
    });
    document.getElementById('show-privacy-btn').addEventListener('click', () => {
        document.getElementById('privacy-modal').style.display = 'flex';
    });
    document.getElementById('close-privacy').addEventListener('click', () => {
        document.getElementById('privacy-modal').style.display = 'none';
    });
    document.getElementById('accept-privacy').addEventListener('click', () => {
        document.getElementById('privacy-modal').style.display = 'none';
    });
}

function applyAccessUI(userData) {
    const state = getAccessState(userData);

    // Show welcome screen on first login
    if (!userData.onboarding_complete) {
        showWelcomeScreen();
        return;
    }

    // Show tutorial for users who finished onboarding but never saw the tour
    // Check Firestore flag first (persists across devices); fall back to localStorage
    if (!tutorialQueued && !userData.tutorial_done && !localStorage.getItem(TUT_KEY)) {
        tutorialQueued = true;
        setTimeout(() => startTutorial(false), 800);
    }

    const banner  = document.getElementById('trial-banner');
    const overlay = document.getElementById('paywall-overlay');

    if (state === 'active') {
        banner.style.display  = 'none';
        overlay.style.display = 'none';
        return;
    }

    if (state === 'trial') {
        const days = trialDaysRemaining(userData);

        // Urgency-scaled banner message
        let bannerMsg;
        if (days <= 1) {
            bannerMsg = 'Last day of your trial. Keep everything you\'ve built';
        } else if (days <= 2) {
            bannerMsg = '2 days left — don\'t let your record disappear';
        } else if (days <= 3) {
            bannerMsg = '3 days left. Build the habit before your trial ends.';
        } else {
            bannerMsg = `${days} days left in your free trial`;
        }
        document.getElementById('trial-banner-text').textContent = bannerMsg;

        // Shift banner color as deadline approaches
        banner.classList.remove('trial-banner--warn', 'trial-banner--urgent');
        if (days <= 1) banner.classList.add('trial-banner--urgent');
        else if (days <= 3) banner.classList.add('trial-banner--warn');

        // Only show banner if not dismissed this session
        const dismissed = sessionStorage.getItem('trial-banner-dismissed');
        banner.style.display  = dismissed ? 'none' : 'flex';
        overlay.style.display = 'none';
        return;
    }

    // expired — loss-aversion paywall framing
    const trialStart = userData.trial_start ? userData.trial_start.toDate() : null;
    const daysBuilt  = trialStart
        ? Math.max(1, Math.round((Date.now() - trialStart.getTime()) / (1000 * 60 * 60 * 24)))
        : 5;
    const paywallSubtitle = document.getElementById('paywall-subtitle');
    if (paywallSubtitle) {
        paywallSubtitle.textContent =
            `You've built ${daysBuilt} day${daysBuilt === 1 ? '' : 's'} of your career record. Subscribe to keep full access. Your data isn't going anywhere.`;
    }
    banner.style.display  = 'none';
    overlay.style.display = 'flex';
}

/**
 * Calls the createCheckoutSession Cloud Function and redirects to Stripe.
 */
async function startCheckout(buttonEl) {
    buttonEl.disabled    = true;
    buttonEl.textContent = 'Connecting to Stripe…';
    // Show progressive message after 2s so user knows it's not frozen
    const msgTimer = setTimeout(() => {
        if (buttonEl.disabled) buttonEl.textContent = 'Almost there…';
    }, 2000);

    try {
        const idToken = await auth.currentUser.getIdToken();
        const response = await fetch(
            'https://us-central1-my-sdr-tracker.cloudfunctions.net/createCheckoutSession',
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${idToken}`
                },
                body: JSON.stringify({ plan: buttonEl.dataset.plan || 'monthly' })
            }
        );
        clearTimeout(msgTimer);
        const data = await response.json();
        if (data.url) {
            buttonEl.textContent = 'Redirecting…';
            window.location.href = data.url;
        } else {
            throw new Error(data.error || 'Unknown error');
        }
    } catch (err) {
        clearTimeout(msgTimer);
        console.error('Checkout error:', err);
        toast('Could not start checkout. Please try again.');
        buttonEl.disabled    = false;
        buttonEl.textContent = buttonEl.dataset.originalText || 'Subscribe';
    }
}

// ── Greeting & Today Snapshot ─────────────────────────────────────────────────
function calculateStreak() {
    if (logs.length === 0) return 0;
    const logDates = new Set(logs.map(l => l.date));
    const check = new Date();
    let streak = 0;

    function isWeekend(date) {
        const day = date.getDay(); // 0 = Sunday, 6 = Saturday
        return day === 0 || day === 6;
    }

    // If today has no log yet, start checking from yesterday
    if (!logDates.has(check.toISOString().slice(0, 10))) {
        check.setDate(check.getDate() - 1);
    }

    while (true) {
        const iso = check.toISOString().slice(0, 10);
        if (logDates.has(iso)) {
            // Day has a log — count it and keep going back
            streak++;
            check.setDate(check.getDate() - 1);
        } else if (isWeekend(check)) {
            // Weekend with no log — skip it, don't break the streak
            check.setDate(check.getDate() - 1);
        } else {
            // Weekday with no log — streak is broken
            break;
        }
    }
    return streak;
}

function updateGreeting(userData) {
    const hour   = new Date().getHours();
    const period = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';

    // Priority: saved first_name → Google displayName first word → nothing
    let name = '';
    if (userData && userData.first_name) {
        name = userData.first_name;
    } else if (auth.currentUser && auth.currentUser.displayName) {
        name = auth.currentUser.displayName.split(' ')[0];
    }

    document.getElementById('greeting-text').textContent = name ? `${period}, ${name}` : period;

    const dateStr = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
    document.getElementById('greeting-date').textContent = dateStr;

    const streak = calculateStreak();
    const streakEl = document.getElementById('greeting-streak');
    if (streak > 1) {
        document.getElementById('streak-count').textContent = streak;
        streakEl.style.display = 'flex';
    } else {
        streakEl.style.display = 'none';
    }

    // Days logged chip in greeting
    const daysLoggedEl = document.getElementById('greeting-days-logged');
    const daysIconEl   = document.getElementById('greeting-days-icon');
    if (daysLoggedEl) {
        daysLoggedEl.style.display = logs.length > 0 ? 'flex' : 'none';
        if (daysIconEl) daysIconEl.textContent = '';
    }
}

function updateTodaySnapshot() {
    const todayLog = logs.find(l => l.date === todayISO());
    const el = document.getElementById('today-snapshot');
    if (!todayLog) { el.style.display = 'none'; return; }

    el.style.display = 'flex';
    document.getElementById('today-calls').textContent    = num(todayLog.calls);
    document.getElementById('today-connects').textContent = num(todayLog.connects);
    document.getElementById('today-emails').textContent   = num(todayLog.emails);
    document.getElementById('today-sals').textContent     = num(todayLog.sals ?? todayLog.meetings);
}

// ── Dashboard ─────────────────────────────────────────────────────────────────
function updateDashboard() {
    updateGreeting(currentUserData);
    updateTodaySnapshot();

    const filtered = getFilteredLogs(activePeriod);
    const empty = document.getElementById('dashboard-empty');

    empty.style.display = filtered.length === 0 ? 'block' : 'none';

    const totals = { calls: 0, connects: 0, emails: 0, linkedin: 0, sals: 0, sqos: 0, pipeline: 0, deals: 0, revenue: 0 };
    filtered.forEach(l => {
        totals.calls    += num(l.calls);
        totals.connects += num(l.connects);
        totals.emails   += num(l.emails);
        totals.linkedin += num(l.linkedin);
        totals.sals     += num(l.sals ?? l.meetings);
        totals.sqos     += num(l.sqos);
        totals.pipeline += num(l.pipelineCreated);
        totals.deals    += num(l.dealsClosed);
        totals.revenue  += num(l.revenueClosed);
    });

    const days = filtered.length || 1;
    const avg  = v => Math.round(v / days);

    const fmtMoney = n => n === 0 ? '$0' : n >= 1000000
        ? '$' + Math.round(n / 1000000) + 'M'
        : n >= 1000 ? '$' + Math.round(n / 1000) + 'K'
        : '$' + n.toLocaleString();

    document.getElementById('stat-calls').textContent    = totals.calls;
    document.getElementById('stat-connects').textContent = totals.connects;
    document.getElementById('stat-emails').textContent   = totals.emails;
    document.getElementById('stat-linkedin').textContent = totals.linkedin;
    document.getElementById('stat-sals').textContent     = totals.sals;
    document.getElementById('stat-sqos').textContent     = totals.sqos;
    document.getElementById('stat-days').textContent     = filtered.length;
    const grDaysEl = document.getElementById('greeting-days-logged');
    if (grDaysEl) grDaysEl.style.display = filtered.length > 0 ? 'flex' : 'none';
    document.getElementById('stat-pipeline').textContent = fmtMoney(totals.pipeline);
    document.getElementById('stat-deals-closed').textContent = `${totals.deals} deal${totals.deals !== 1 ? 's' : ''} closed`;
    document.getElementById('stat-revenue').textContent  = fmtMoney(totals.revenue);

    document.getElementById('stat-calls-avg').textContent    = `${avg(totals.calls)} avg/day`;
    document.getElementById('stat-connects-avg').textContent = `${avg(totals.connects)} avg/day`;
    document.getElementById('stat-emails-avg').textContent   = `${avg(totals.emails)} avg/day`;
    document.getElementById('stat-linkedin-avg').textContent = `${avg(totals.linkedin)} avg/day`;
    document.getElementById('stat-sals-avg').textContent     = `${avg(totals.sals)} avg/day`;
    document.getElementById('stat-sqos-avg').textContent     = `${avg(totals.sqos)} avg/day`;

    // Real funnel: Calls → Connects → SALs → SQOs
    const connectRate = totals.calls    > 0 ? Math.round((totals.connects / totals.calls)    * 100) + '%' : '—';
    const salRate     = totals.connects > 0 ? Math.round((totals.sals     / totals.connects) * 100) + '%' : '—';
    const sqoRate     = totals.sals     > 0 ? Math.round((totals.sqos     / totals.sals)     * 100) + '%' : '—';
    const totalTouches = totals.calls + totals.emails + totals.linkedin;

    document.getElementById('conv-connect-rate').textContent  = connectRate;
    document.getElementById('conv-sal-rate').textContent      = salRate;
    document.getElementById('conv-sqo-rate').textContent      = sqoRate;
    document.getElementById('conv-total-touches').textContent = totalTouches;

    // Update connect rate KPI card
    const connectRateKpi = totals.calls > 0 ? Math.round((totals.connects / totals.calls) * 100) + '%' : '—';
    document.getElementById('stat-connect-rate').textContent = connectRateKpi;

    // Rebuild charts
    buildFunnelChart(totals);
    buildActivityChart(logs);

    updateQuotaBars();
}

// ── Quota Progress Bars ───────────────────────────────────────────────────────
function updateQuotaBars() {
    const section = document.getElementById('quota-section');
    const barsEl  = document.getElementById('quota-bars');
    if (!section || !barsEl) return;

    const { calls: qCalls, sals: qSals, sqos: qSqos } = userQuota;
    if (!qCalls && !qSals && !qSqos) {
        section.style.display = 'none';
        return;
    }

    // Get this month's totals
    const monthLogs = getFilteredLogs('month');
    const mCalls = monthLogs.reduce((s,l) => s + num(l.calls), 0);
    const mSals  = monthLogs.reduce((s,l) => s + num(l.sals ?? l.meetings), 0);
    const mSqos  = monthLogs.reduce((s,l) => s + num(l.sqos), 0);

    const metrics = [
        { label: 'Calls', current: mCalls, target: qCalls, color: '#4f9cf9' },
        { label: 'SALs',  current: mSals,  target: qSals,  color: '#fb923c' },
        { label: 'SQOs',  current: mSqos,  target: qSqos,  color: '#34d399' },
    ].filter(m => m.target > 0);

    section.style.display = 'block';
    barsEl.innerHTML = metrics.map(m => {
        const pct     = Math.min(100, m.target > 0 ? Math.round((m.current / m.target) * 100) : 0);
        const label   = pct >= 100 ? 'Done!' : `${m.current} / ${m.target}`;
        return `
        <div class="quota-bar-row">
            <div class="quota-bar-label">
                <span>${m.label}</span>
                <span class="quota-bar-count ${pct >= 100 ? 'quota-done' : ''}">${label}</span>
            </div>
            <div class="quota-bar-track">
                <div class="quota-bar-fill" style="width:${pct}%;background:${m.color};"></div>
            </div>
            <span class="quota-bar-pct">${pct}%</span>
        </div>`;
    }).join('');
}

// ── Charts ────────────────────────────────────────────────────────────────────

function getChartColors() {
    const isDark = document.documentElement.getAttribute('data-theme') !== 'light';
    return {
        grid:    isDark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.06)',
        label:   isDark ? '#475569' : '#94a3b8',
        tooltip: isDark ? '#1a1a24' : '#ffffff',
    };
}

function buildFunnelChart(totals) {
    const ctx = document.getElementById('funnel-chart');
    if (!ctx) return;

    const c = getChartColors();
    const stages = ['Calls', 'Connects', 'SALs', 'SQOs'];
    const values = [totals.calls, totals.connects, totals.sals, totals.sqos];
    const colors = ['#4f9cf9', '#a78bfa', '#fb923c', '#34d399'];

    if (funnelChart) funnelChart.destroy();

    funnelChart = new Chart(ctx, {
        type: 'bar',
        data: {
            labels: stages,
            datasets: [{
                data: values,
                backgroundColor: colors.map(col => col + '33'),
                borderColor: colors,
                borderWidth: 2,
                borderRadius: 6,
                borderSkipped: false,
            }]
        },
        options: {
            indexAxis: 'y',
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                tooltip: {
                    backgroundColor: c.tooltip,
                    titleColor: '#f1f5f9',
                    bodyColor: '#94a3b8',
                    borderColor: '#2a2a3a',
                    borderWidth: 1,
                    padding: 12,
                    callbacks: {
                        label: (item) => {
                            const val = item.raw;
                            const pct = totals.calls > 0 ? Math.round((val / totals.calls) * 100) : 0;
                            return ` ${val} (${pct}% of calls)`;
                        }
                    }
                }
            },
            scales: {
                x: {
                    grid: { color: c.grid },
                    ticks: { color: c.label, font: { size: 11 } },
                    border: { display: false },
                },
                y: {
                    grid: { display: false },
                    ticks: { color: '#f1f5f9', font: { size: 13, weight: '600' } },
                    border: { display: false },
                }
            }
        }
    });
}

function buildActivityChart(allLogs) {
    const ctx = document.getElementById('activity-chart');
    if (!ctx) return;

    const c = getChartColors();

    const days = 14;
    const labels = [];
    const callsData    = [];
    const connectsData = [];
    const salsData     = [];

    for (let i = days - 1; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        const iso = d.toISOString().slice(0, 10);
        const label = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        labels.push(label);

        const log = allLogs.find(l => l.date === iso);
        callsData.push(log ? num(log.calls) : 0);
        connectsData.push(log ? num(log.connects) : 0);
        salsData.push(log ? num(log.sals ?? log.meetings) : 0);
    }

    if (activityChart) activityChart.destroy();

    activityChart = new Chart(ctx, {
        type: 'bar',
        data: {
            labels,
            datasets: [
                {
                    label: 'Calls',
                    data: callsData,
                    backgroundColor: '#4f9cf933',
                    borderColor: '#4f9cf9',
                    borderWidth: 1.5,
                    borderRadius: 4,
                },
                {
                    label: 'Connects',
                    data: connectsData,
                    backgroundColor: '#a78bfa33',
                    borderColor: '#a78bfa',
                    borderWidth: 1.5,
                    borderRadius: 4,
                },
                {
                    label: 'SALs',
                    data: salsData,
                    backgroundColor: '#fb923c33',
                    borderColor: '#fb923c',
                    borderWidth: 1.5,
                    borderRadius: 4,
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: {
                    position: 'top',
                    labels: {
                        color: c.label,
                        font: { size: 11 },
                        boxWidth: 10,
                        boxHeight: 10,
                        padding: 16,
                    }
                },
                tooltip: {
                    backgroundColor: c.tooltip,
                    titleColor: '#f1f5f9',
                    bodyColor: '#94a3b8',
                    borderColor: '#2a2a3a',
                    borderWidth: 1,
                    padding: 12,
                }
            },
            scales: {
                x: {
                    grid: { display: false },
                    ticks: { color: c.label, font: { size: 10 }, maxRotation: 45 },
                    border: { display: false },
                },
                y: {
                    grid: { color: c.grid },
                    ticks: { color: c.label, font: { size: 11 } },
                    border: { display: false },
                }
            }
        }
    });
}

// ── History Table ─────────────────────────────────────────────────────────────
function updateHistory() {
    const tbody = document.getElementById('history-body');
    const empty = document.getElementById('history-empty');
    const table = document.getElementById('history-table');

    if (logs.length === 0) {
        table.style.display = 'none';
        empty.style.display = 'block';
        return;
    }

    table.style.display = '';
    empty.style.display = 'none';

    const sorted = [...logs].sort((a, b) => b.date.localeCompare(a.date));

    tbody.innerHTML = sorted.map(log => `
        <tr>
            <td class="td-date">${formatDate(log.date)}</td>
            <td>${num(log.calls)}</td>
            <td>${num(log.connects)}</td>
            <td>${num(log.emails)}</td>
            <td>${num(log.linkedin)}</td>
            <td><strong>${num(log.sals ?? log.meetings)}</strong></td>
            <td><strong>${num(log.sqos)}</strong></td>
            <td class="td-money">${num(log.pipelineCreated) > 0 ? '$' + num(log.pipelineCreated).toLocaleString() : '—'}</td>
            <td class="td-money">${num(log.revenueClosed) > 0 ? '$' + num(log.revenueClosed).toLocaleString() : '—'}</td>
            <td class="td-notes" title="${escapeHtml(log.notes)}">${escapeHtml(log.notes) || '—'}</td>
            <td>
                <div class="td-actions">
                    <button class="btn-icon-label" data-action="edit" data-id="${escapeHtml(log.id)}">✏️ Edit</button>
                    <button class="btn-icon-label delete" data-action="delete-log" data-id="${escapeHtml(log.id)}">🗑️ Delete</button>
                </div>
            </td>
        </tr>
    `).join('');
}

// ── Recent Entries (shown in Log tab) ────────────────────────────────────────
function recentDateLabel(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function updateRecentLog() {
    const card = document.getElementById('recent-entries-card');
    const list = document.getElementById('recent-entries-list');
    if (!card || !list) return;

    if (logs.length === 0) {
        card.style.display = 'none';
        return;
    }

    card.style.display = '';
    const recent = [...logs].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 5);

    function metric(val, lbl, extraCls = '') {
        const nz = val > 0 ? ' re-nonzero' : '';
        return `<div class="re-metric ${extraCls}">
            <span class="re-val${nz}">${val}</span>
            <span class="re-lbl">${lbl}</span>
        </div>`;
    }

    list.innerHTML = recent.map(log => {
        const calls    = num(log.calls);
        const connects = num(log.connects);
        const sals     = num(log.sals ?? log.meetings);
        const sqos     = num(log.sqos);
        const emails   = num(log.emails);
        const linkedin = num(log.linkedin);

        // Always show the 4 core metrics for a consistent, clean layout
        // Emails/LinkedIn are visible when the entry is opened for editing
        const extraBadge = (emails + linkedin) > 0
            ? `<span class="re-extra">+${emails + linkedin > 0 ? [emails > 0 ? emails + ' emails' : '', linkedin > 0 ? linkedin + ' LI' : ''].filter(Boolean).join(', ') : ''}</span>`
            : '';

        return `
        <div class="re-row">
            <div class="re-date-col">
                <span class="re-date">${recentDateLabel(log.date)}</span>
                ${extraBadge}
            </div>
            <div class="re-metrics">
                ${metric(calls,    'Calls')}
                ${metric(connects, 'Connects')}
                ${metric(sals,     'SALs', 'sal')}
                ${metric(sqos,     'SQOs', 'sqo')}
            </div>
            <button class="re-edit-btn" data-action="edit" data-id="${escapeHtml(log.id)}" data-source="recent">Edit</button>
        </div>`;
    }).join('');
}

// ── Metrics Tab ───────────────────────────────────────────────────────────────
const METRIC_META = {
    calls:    { label: 'Calls',    color: 'var(--accent)' },
    connects: { label: 'Connects', color: 'var(--purple)' },
    emails:   { label: 'Emails',   color: 'var(--orange)' },
    linkedin: { label: 'LinkedIn', color: 'var(--pink)' },
    sals:     { label: 'SALs',     color: 'var(--accent)' },
    sqos:     { label: 'SQOs',     color: 'var(--green)' },
};

function updateMetricsTab() {
    const empty      = document.getElementById('metrics-empty');
    const callout    = document.getElementById('metrics-today-callout');
    const grid       = document.getElementById('metrics-progress-grid');
    const archive    = document.getElementById('metrics-archive-section');
    const setBtn     = document.getElementById('metrics-empty-set-goals-btn');
    const editBtn    = document.getElementById('metrics-set-goals-btn');
    if (!empty || !grid) return;

    if (!currentMonthData) {
        empty.style.display   = '';
        callout.style.display = 'none';
        grid.style.display    = 'none';
        if (archive)  archive.style.display = 'none';
        if (setBtn)   setBtn.style.display  = '';
        if (editBtn)  editBtn.style.display = 'none';
        return;
    }

    empty.style.display   = 'none';
    if (setBtn)  setBtn.style.display  = 'none';
    if (editBtn) editBtn.style.display = '';
    callout.style.display = '';
    grid.style.display    = '';

    renderTodayCallout();
    renderProgressCards();
    renderMetricsHistory();
}

function renderTodayCallout() {
    const gridEl = document.getElementById('metrics-today-grid');
    const dateEl = document.getElementById('metrics-today-date');
    if (!gridEl || !currentMonthData) return;

    const now   = new Date();
    const year  = now.getFullYear();
    const month = now.getMonth() + 1;
    const monthLogs  = getMonthLogs(year, month);
    const passed     = getWeekdaysPassed(year, month);
    const remaining  = getWeekdaysRemaining(year, month);
    const prior      = currentMonthData.priorActivity || {};
    const goals      = currentMonthData.goals || {};
    const enabled    = currentMonthData.enabledMetrics || [];

    if (dateEl) {
        dateEl.textContent = `${remaining} working day${remaining !== 1 ? 's' : ''} left in ${now.toLocaleString('en-US', { month: 'long' })}`;
    }

    gridEl.innerHTML = enabled.map(key => {
        const meta      = METRIC_META[key] || { label: key, color: 'var(--accent)' };
        const logged    = monthLogs.reduce((s, l) => s + num(l[key] ?? (key === 'sals' ? l.meetings : 0)), 0);
        const priorVal  = num(prior[key]);
        const goal      = num(goals[key]);
        const needed    = getPaceNeeded(goal, logged, priorVal, remaining);
        const actual    = getCurrentPace(logged, priorVal, passed);
        const status    = goal > 0 ? paceStatus(needed, actual) : 'green';
        const paceColor = status === 'green' ? 'var(--green)' : status === 'yellow' ? 'var(--yellow)' : status === 'orange' ? 'var(--orange)' : 'var(--red)';
        const neededStr = Math.round(needed);
        return `
        <div class="metrics-today-chip metrics-today-chip--${status}">
            <span class="mtc-val" style="color:${paceColor}">${neededStr}</span>
            <span class="mtc-lbl">${getMetricLabel(key)}/day</span>
        </div>`;
    }).join('');
}

function renderProgressCards() {
    const grid = document.getElementById('metrics-progress-grid');
    if (!grid || !currentMonthData) return;

    const now   = new Date();
    const year  = now.getFullYear();
    const month = now.getMonth() + 1;
    const monthLogs = getMonthLogs(year, month);
    const passed    = getWeekdaysPassed(year, month);
    const remaining = getWeekdaysRemaining(year, month);
    const prior     = currentMonthData.priorActivity || {};
    const goals     = currentMonthData.goals || {};
    const enabled   = currentMonthData.enabledMetrics || [];

    const cards = enabled.map(key => {
        const meta      = METRIC_META[key] || { label: key, color: 'var(--accent)' };
        const logged    = monthLogs.reduce((s, l) => s + num(l[key] ?? (key === 'sals' ? l.meetings : 0)), 0);
        const priorVal  = num(prior[key]);
        const goal      = num(goals[key]);
        const total     = logged + priorVal;
        const pct       = goal > 0 ? Math.min(100, Math.round((total / goal) * 100)) : 0;
        const needed    = getPaceNeeded(goal, logged, priorVal, remaining);
        const actual    = getCurrentPace(logged, priorVal, passed);
        const status    = goal > 0 ? paceStatus(needed, actual) : 'green';
        const barColor  = status === 'green' ? 'var(--green)' : status === 'yellow' ? 'var(--yellow)' : status === 'orange' ? 'var(--orange)' : 'var(--red)';
        const neededStr = Math.round(needed);
        const actualStr = Math.round(actual);

        const priorNote = priorVal > 0 ? `<span class="mpc-prior">${logged.toLocaleString()} logged + ${priorVal.toLocaleString()} prior</span>` : '';

        return { status, html: `
        <div class="metrics-progress-card metrics-pc--${status}">
            <div class="mpc-header">
                <span class="mpc-name" style="color:${meta.color}">${getMetricLabel(key)}</span>
                <span class="mpc-pct">${pct}%</span>
            </div>
            <div class="mpc-count">${total.toLocaleString()} <span class="mpc-goal">of ${goal.toLocaleString()}</span></div>
            ${priorNote}
            <div class="mpc-bar-track">
                <div class="mpc-bar-fill" style="width:${pct}%;background:${barColor}"></div>
            </div>
            <div class="mpc-pace">
                <span>${neededStr}/day needed</span>
                <span>${actualStr}/day avg</span>
            </div>
        </div>`};
    });

    grid.innerHTML = cards.map(c => c.html).join('');

    // ── Pacing summary message ─────────────────────────────────────────────────
    const msgEl = document.getElementById('metrics-pacing-message');
    if (msgEl && cards.length > 0) {
        const green  = cards.filter(c => c.status === 'green').length;
        const total  = cards.length;
        let msg = '', cls = '';
        if (green === total) {
            msg = 'You\'re pacing well across all metrics. Keep the momentum going.';
            cls = 'pm--green';
        } else if (green >= Math.ceil(total * 0.6)) {
            msg = 'Looking good overall. A few metrics need a little more attention.';
            cls = 'pm--yellow';
        } else if (green >= 1) {
            msg = 'You\'re making progress, but most metrics need a push. Time to accelerate.';
            cls = 'pm--orange';
        } else {
            msg = 'You\'re behind pace on all metrics. Refocus and make today count.';
            cls = 'pm--red';
        }
        msgEl.textContent = msg;
        msgEl.className   = `metrics-pacing-message ${cls}`;
        msgEl.style.display = '';
    } else if (msgEl) {
        msgEl.style.display = 'none';
    }
}

function renderMonthArchive() {
    const section = document.getElementById('metrics-archive-section');
    const list    = document.getElementById('metrics-archive-list');
    if (!section || !list) return;

    if (monthArchive.length === 0) {
        section.style.display = 'none';
        return;
    }
    section.style.display = '';

    list.innerHTML = monthArchive.map(m => {
        const [y, mo] = m.id.split('-').map(Number);
        const monthName = new Date(y, mo - 1, 1).toLocaleString('en-US', { month: 'long', year: 'numeric' });
        const monthLogs = getMonthLogs(y, mo);
        const goals     = m.goals || {};
        const prior     = m.priorActivity || {};
        const enabled   = m.enabledMetrics || [];

        const attainmentHTML = enabled.map(key => {
            const meta    = METRIC_META[key] || { label: key };
            const logged  = monthLogs.reduce((s, l) => s + num(l[key] ?? 0), 0);
            const total   = logged + num(prior[key]);
            const goal    = num(goals[key]);
            const pct     = goal > 0 ? Math.round((total / goal) * 100) : null;
            const color   = pct === null ? 'var(--text-muted)' : pct >= 100 ? 'var(--green)' : pct >= 75 ? 'var(--orange)' : 'var(--red)';
            return `<span class="ma-metric" style="color:${color}" title="${getMetricLabel(key)}: ${total} of ${goal}">${getMetricLabel(key).slice(0,4)} ${pct !== null ? pct + '%' : 'N/A'}</span>`;
        }).join('');

        return `
        <div class="ma-month">
            <div class="ma-month-header" onclick="this.parentElement.classList.toggle('ma-open')">
                <span class="ma-month-name">${monthName}</span>
                <div class="ma-attainment">${attainmentHTML}</div>
                <span class="ma-chevron">›</span>
            </div>
            <div class="ma-month-detail">
                ${enabled.map(key => {
                    const meta   = METRIC_META[key] || { label: key };
                    const logged = monthLogs.reduce((s, l) => s + num(l[key] ?? 0), 0);
                    const total  = logged + num(prior[key]);
                    const goal   = num(goals[key]);
                    const pct    = goal > 0 ? Math.round((total / goal) * 100) : null;
                    const color  = pct === null ? 'var(--text-muted)' : pct >= 100 ? 'var(--green)' : pct >= 75 ? 'var(--orange)' : 'var(--red)';
                    return `<div class="ma-detail-row">
                        <span class="ma-detail-label">${getMetricLabel(key)}</span>
                        <span class="ma-detail-val">${total.toLocaleString()} <span style="color:var(--text-muted)">/ ${goal.toLocaleString()}</span></span>
                        <span class="ma-detail-pct" style="color:${color}">${pct !== null ? pct + '%' : '—'}</span>
                    </div>`;
                }).join('')}
            </div>
        </div>`;
    }).join('');
}

function renderMetricsHistory() {
    const tbody = document.getElementById('metrics-history-rows');
    const empty = document.getElementById('metrics-history-empty');
    const table = document.getElementById('metrics-history-table');
    if (!tbody) return;

    if (logs.length === 0) {
        if (table) table.style.display = 'none';
        if (empty) empty.style.display = '';
        return;
    }
    if (table) table.style.display = '';
    if (empty) empty.style.display = 'none';

    const sorted = [...logs].sort((a, b) => b.date.localeCompare(a.date));
    tbody.innerHTML = sorted.map(log => `
        <tr>
            <td class="td-date">${formatDate(log.date)}</td>
            <td>${num(log.calls)}</td>
            <td>${num(log.connects)}</td>
            <td>${num(log.emails)}</td>
            <td>${num(log.linkedin)}</td>
            <td><strong>${num(log.sals ?? log.meetings)}</strong></td>
            <td><strong>${num(log.sqos)}</strong></td>
            <td class="td-money">${num(log.pipelineCreated) > 0 ? '$' + num(log.pipelineCreated).toLocaleString() : '—'}</td>
            <td class="td-money">${num(log.revenueClosed) > 0 ? '$' + num(log.revenueClosed).toLocaleString() : '—'}</td>
            <td class="td-notes" title="${escapeHtml(log.notes)}">${escapeHtml(log.notes) || '—'}</td>
            <td>
                <div class="td-actions">
                    <button class="star-btn ${starredLogs.has(log.date) ? 'starred' : ''}" data-action="star-log" data-date="${escapeHtml(log.date)}" title="Highlight this day">★</button>
                    <button class="btn-icon-label" data-action="edit" data-id="${escapeHtml(log.id)}">Edit</button>
                    <button class="btn-icon-label delete" data-action="delete-log" data-id="${escapeHtml(log.id)}">Delete</button>
                </div>
            </td>
        </tr>
    `).join('');
}

// ── CSV Export ────────────────────────────────────────────────────────────────
function exportPDF() {
    if (logs.length === 0) { toast('No data to export.'); return; }

    const sorted = [...logs].sort((a,b) => a.date.localeCompare(b.date));
    const esc = s => String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');

    const rows = sorted.map(l => `
        <tr>
            <td>${esc(l.date)}</td>
            <td>${num(l.calls)}</td>
            <td>${num(l.connects)}</td>
            <td>${num(l.emails)}</td>
            <td>${num(l.linkedin)}</td>
            <td>${num(l.sals ?? l.meetings)}</td>
            <td>${num(l.sqos)}</td>
            <td>${num(l.pipelineCreated)}</td>
            <td>${num(l.dealsClosed)}</td>
            <td>${num(l.revenueClosed)}</td>
            <td style="max-width:200px;word-break:break-word">${esc(l.notes)}</td>
        </tr>`).join('');

    const html = `<!DOCTYPE html><html><head><title>SDR Tracker Activity Log</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; font-size: 12px; color: #111; padding: 24px; }
  h1 { font-size: 18px; margin-bottom: 4px; }
  p  { color: #666; font-size: 11px; margin: 0 0 16px; }
  table { border-collapse: collapse; width: 100%; }
  th { background: #f5f5f5; text-align: left; padding: 7px 10px; font-size: 11px; border-bottom: 2px solid #ddd; white-space: nowrap; }
  td { padding: 6px 10px; border-bottom: 1px solid #eee; font-size: 11px; }
  tr:last-child td { border-bottom: none; }
  @media print { body { padding: 0; } }
</style></head><body>
<h1>SDR Tracker Activity Log</h1>
<p>Exported ${new Date().toLocaleDateString('en-US', { year:'numeric', month:'long', day:'numeric' })} &nbsp;·&nbsp; ${sorted.length} entries</p>
<table>
  <thead><tr>
    <th>Date</th><th>Calls</th><th>Connects</th><th>Emails</th><th>LinkedIn</th>
    <th>SALs</th><th>SQOs</th><th>Pipeline</th><th>Deals</th><th>Revenue</th><th>Notes</th>
  </tr></thead>
  <tbody>${rows}</tbody>
</table>
<script>window.addEventListener('load', () => { window.print(); });<\/script>
</body></html>`;

    const win = window.open('', '_blank');
    if (!win) { toast('Pop-up blocked. Please allow pop-ups and try again.'); return; }
    win.document.write(html);
    win.document.close();
    toast('Opening print dialog…');
}

document.getElementById('export-csv-btn')?.addEventListener('click', exportPDF);

// ── Firestore CRUD ────────────────────────────────────────────────────────────

function logsCollection() {
    return db.collection('users').doc(currentUid).collection('logs');
}

/**
 * Subscribe to the user's logs collection with onSnapshot so the UI
 * updates in real time across tabs/devices.
 */
function subscribeToLogs() {
    if (logsUnsubscribe) logsUnsubscribe(); // detach any previous listener

    logsUnsubscribe = logsCollection()
        .orderBy('date', 'desc')
        .onSnapshot(snapshot => {
            logs = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
            updateDashboard();
            updateHistory();
            updateRecentLog();
            updateMetricsTab();
        }, err => {
            console.error('Logs snapshot error:', err);
            toast('Error loading data. Please refresh.');
        });
}

async function addLog(data) {
    await logsCollection().add({
        ...data,
        created_at: firebase.firestore.FieldValue.serverTimestamp()
    });
}

async function updateLog(id, data) {
    await logsCollection().doc(id).update(data);
}

function deleteLog(id) {
    confirmDanger(
        'Delete this entry?',
        'This activity log will be permanently removed.',
        'Delete',
        async () => {
            try {
                await logsCollection().doc(id).delete();
                toast('Entry deleted.');
            } catch (err) {
                console.error('Delete log error:', err);
                toast('Could not delete entry. Please try again.');
            }
        }
    );
}

// ── Edit ──────────────────────────────────────────────────────────────────────
function startEdit(id) {
    const log = logs.find(l => l.id === id);
    if (!log) return;

    editingId = id;
    document.getElementById('date').value     = log.date;
    document.getElementById('calls').value    = log.calls    || '';
    document.getElementById('connects').value = log.connects || '';
    document.getElementById('emails').value   = log.emails   || '';
    document.getElementById('linkedin').value = log.linkedin || '';
    document.getElementById('sals').value             = log.sals ?? log.meetings ?? '';
    document.getElementById('sqos').value             = log.sqos             || '';
    document.getElementById('pipeline-created').value = log.pipelineCreated  || '';
    document.getElementById('deals-closed').value     = log.dealsClosed      || '';
    document.getElementById('revenue-closed').value   = log.revenueClosed    || '';
    document.getElementById('notes').value            = log.notes            || '';
    // expand revenue section if there's data
    if (log.pipelineCreated || log.dealsClosed || log.revenueClosed) {
        document.getElementById('revenue-fields').style.display = 'block';
        document.getElementById('revenue-toggle-arrow').textContent = '⌄';
    }

    document.getElementById('submit-btn').textContent    = 'Update Activity';
    document.getElementById('cancel-edit').style.display = '';

    openLogModal(true);
}

function cancelEdit() {
    editingId = null;
    document.getElementById('log-form').reset();
    document.getElementById('revenue-fields').style.display = 'none';
    document.getElementById('revenue-toggle-arrow').textContent = '›';
    document.getElementById('date').value                = todayISO();
    document.getElementById('submit-btn').textContent    = 'Save Activity';
    document.getElementById('cancel-edit').style.display = 'none';
}

// ── Form Submit ───────────────────────────────────────────────────────────────
document.getElementById('log-form').addEventListener('submit', async function(e) {
    e.preventDefault();

    const date = document.getElementById('date').value;
    if (!date) { toast('Please select a date.'); return; }

    // Prevent duplicate dates unless editing the same entry
    const existing = logs.find(l => l.date === date && l.id !== editingId);
    if (existing) {
        if (!confirm(`You already have an entry for ${formatDate(date)}. Overwrite it?`)) return;
        try {
            await logsCollection().doc(existing.id).delete();
        } catch (err) {
            console.error('Overwrite delete error:', err);
            toast('Could not overwrite entry. Please try again.');
            return;
        }
    }

    const submitBtn = document.getElementById('submit-btn');
    submitBtn.disabled    = true;
    submitBtn.textContent = editingId ? 'Updating…' : 'Saving…';

    const data = {
        date:            date,
        calls:           num(document.getElementById('calls').value),
        connects:        num(document.getElementById('connects').value),
        emails:          num(document.getElementById('emails').value),
        linkedin:        num(document.getElementById('linkedin').value),
        sals:            num(document.getElementById('sals').value),
        sqos:            num(document.getElementById('sqos').value),
        pipelineCreated: num(document.getElementById('pipeline-created').value),
        dealsClosed:     num(document.getElementById('deals-closed').value),
        revenueClosed:   num(document.getElementById('revenue-closed').value),
        notes:           document.getElementById('notes').value.trim(),
    };

    try {
        if (editingId) {
            await updateLog(editingId, data);
            toast('Entry updated!');
        } else {
            await addLog(data);
            toast('Activity saved!');
            checkPersonalBests(data);
        }
        closeLogModal();
        cancelEdit();
    } catch (err) {
        console.error('Save error:', err);
        toast('Could not save entry. Please try again.');
    } finally {
        submitBtn.disabled    = false;
        submitBtn.textContent = editingId ? 'Update Activity' : 'Save Activity';
    }
});

document.getElementById('cancel-edit').addEventListener('click', () => { cancelEdit(); closeLogModal(); });

// ── Delegated click handler for history table (replaces inline onclick) ───────
document.getElementById('history-body').addEventListener('click', e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const id = btn.dataset.id;
    if (btn.dataset.action === 'star-log') toggleStarLog(btn.dataset.date);
    if (btn.dataset.action === 'edit') startEdit(id);
    if (btn.dataset.action === 'delete-log') deleteLog(id);
});

// Recent entries edit button
document.getElementById('recent-entries-list').addEventListener('click', e => {
    const btn = e.target.closest('.re-edit-btn[data-source="recent"]');
    if (!btn) return;
    startEdit(btn.dataset.id);
    document.querySelector('.form-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

// ── Confirm Danger Modal ──────────────────────────────────────────────────────
function confirmDanger(title, body, confirmLabel, onConfirm) {
    const modal   = document.getElementById('confirm-danger-modal');
    const titleEl = document.getElementById('confirm-danger-title');
    const bodyEl  = document.getElementById('confirm-danger-body');
    const okBtn   = document.getElementById('confirm-danger-ok');
    const cancelBtn = document.getElementById('confirm-danger-cancel');

    titleEl.textContent = title;
    bodyEl.textContent  = body;
    okBtn.textContent   = confirmLabel;
    modal.style.display = 'flex';

    const close = () => { modal.style.display = 'none'; };

    const onOk = async () => {
        cleanup();
        close();
        await onConfirm();
    };
    const onCancel = () => { cleanup(); close(); };
    const onOverlay = (e) => { if (e.target === modal) { cleanup(); close(); } };

    function cleanup() {
        okBtn.removeEventListener('click', onOk);
        cancelBtn.removeEventListener('click', onCancel);
        modal.removeEventListener('click', onOverlay);
    }

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    modal.addEventListener('click', onOverlay);
}

// ── Clear All ─────────────────────────────────────────────────────────────────
async function doClearAllLogs() {
    try {
        const batch = db.batch();
        const snap  = await logsCollection().get();
        snap.docs.forEach(doc => batch.delete(doc.ref));
        await batch.commit();
        toast('All activity logs cleared.');
    } catch (err) {
        console.error('Clear all error:', err);
        toast('Could not clear data. Please try again.');
    }
}

document.getElementById('clear-all-btn').addEventListener('click', () => {
    const count = logs.length;
    confirmDanger(
        'Clear All Activity?',
        `This will permanently delete all ${count} activity log${count !== 1 ? 's' : ''}. This cannot be undone.`,
        'Delete All',
        doClearAllLogs
    );
});

// ── Metrics Tab Events ────────────────────────────────────────────────────────
document.getElementById('metrics-set-goals-btn')?.addEventListener('click', () => {
    showNewMonthModal(currentMonthData ? { ...currentMonthData.goals, enabledMetrics: currentMonthData.enabledMetrics } : null);
});
document.getElementById('metrics-empty-set-goals-btn')?.addEventListener('click', () => showNewMonthModal());

document.getElementById('nm-confirm-btn')?.addEventListener('click', saveNewMonthGoals);
document.getElementById('nm-skip-btn')?.addEventListener('click', () => {
    monthPromptShownThisSession = true;
    localStorage.setItem('goals-prompt-skipped', '1');
    document.getElementById('new-month-modal').style.display = 'none';
});

document.getElementById('metrics-history-toggle')?.addEventListener('click', () => {
    const body  = document.getElementById('metrics-history-body');
    const arrow = document.getElementById('metrics-history-arrow');
    const open  = body.style.display !== 'none';
    body.style.display  = open ? 'none' : '';
    if (arrow) arrow.textContent = open ? '›' : '⌄';
});

document.getElementById('metrics-export-csv-btn')?.addEventListener('click', exportPDF);

document.getElementById('metrics-clear-all-btn')?.addEventListener('click', () => {
    const count = logs.length;
    confirmDanger(
        'Clear All Activity?',
        `This will permanently delete all ${count} activity log${count !== 1 ? 's' : ''}. This cannot be undone.`,
        'Delete All',
        doClearAllLogs
    );
});

// Click handler for history table inside metrics tab
document.getElementById('metrics-history-rows')?.closest('table')?.closest('.table-wrap')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const id = btn.dataset.id;
    if (btn.dataset.action === 'edit') startEdit(id);
    if (btn.dataset.action === 'delete-log') deleteLog(id);
});

// ── Tab Navigation ────────────────────────────────────────────────────────────
const TAB_LABELS = {
    dashboard: 'Dashboard',
    metrics:   'Monthly Metrics',
    journal:   'Journal',
    report:    'Report',
    settings:  'Settings',
};

function switchTab(tabName) {
    // Update views
    document.querySelectorAll('.view').forEach(v =>
        v.classList.toggle('active', v.id === tabName));
    // Update drawer items
    document.querySelectorAll('.nav-drawer-item').forEach(item =>
        item.classList.toggle('active', item.dataset.tab === tabName));
    // Update desktop tab buttons
    document.querySelectorAll('.desktop-tabs .tab').forEach(btn =>
        btn.classList.toggle('active', btn.dataset.tab === tabName));
    // Update header label (mobile)
    const labelEl = document.getElementById('header-current-tab');
    if (labelEl) labelEl.textContent = TAB_LABELS[tabName] || tabName;
    // Tab-specific updates
    if (tabName === 'report')  { loadReportNarrative(); updateReport(); }
    if (tabName === 'metrics') { updateMetricsTab(); renderMonthArchive(); }
}

// Desktop tab click handlers
document.querySelectorAll('.desktop-tabs .tab').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

// ── Log Activity Modal ────────────────────────────────────────────────────────
function openLogModal(editMode) {
    const modal   = document.getElementById('log-modal');
    const titleEl = document.getElementById('log-modal-title');
    if (!modal) return;
    if (titleEl) titleEl.textContent = editMode ? 'Edit Entry' : 'Log Activity';
    modal.style.display = 'flex';
    document.body.style.overflow = 'hidden';
    // Focus the date field if new entry
    if (!editMode) {
        const dateEl = document.getElementById('date');
        if (dateEl) setTimeout(() => dateEl.focus(), 80);
    }
}

function closeLogModal() {
    const modal = document.getElementById('log-modal');
    if (modal) modal.style.display = 'none';
    document.body.style.overflow = '';
    if (editingId) cancelEdit();
}

document.getElementById('log-modal-close')?.addEventListener('click', closeLogModal);
document.getElementById('log-modal')?.addEventListener('click', e => {
    if (e.target === e.currentTarget) closeLogModal();
});
document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && document.getElementById('log-modal')?.style.display !== 'none') {
        closeLogModal();
    }
});

function showDashLogPanel() {
    switchTab('dashboard');
    openLogModal(false);
}

document.getElementById('dash-log-toggle')?.addEventListener('click', () => {
    const today    = new Date().toISOString().slice(0, 10);
    const todayLog = logs.find(l => l.date === today);
    if (todayLog) {
        startEdit(todayLog.id);
    } else {
        openLogModal(false);
    }
});

document.querySelectorAll('.dash-log-toggle-btn').forEach(btn => {
    btn.addEventListener('click', showDashLogPanel);
});

// ── Dashboard Customization ───────────────────────────────────────────────────
const DASH_LAYOUT_KEY = 'sdr-dash-layout';
const DASH_DEFAULT_LAYOUT = {
    activity:   { visible: true,  label: 'Activity' },
    results:    { visible: true,  label: 'Results' },
    revenue:    { visible: true,  label: 'Revenue' },
    quota:      { visible: true,  label: 'Quota Progress' },
    conversion: { visible: true,  label: 'Conversion Rates' },
    charts:     { visible: true,  label: 'Activity Charts' },
};

let dashCustomizeMode = false;
let dashLayout = (() => {
    try { return JSON.parse(localStorage.getItem(DASH_LAYOUT_KEY)) || DASH_DEFAULT_LAYOUT; }
    catch(e) { return DASH_DEFAULT_LAYOUT; }
})();

function applyDashLayout() {
    const hiddenBar = document.getElementById('dash-hidden-bar');
    const hiddenSections = [];
    for (const [key, cfg] of Object.entries(dashLayout)) {
        const section  = document.getElementById(`dash-section-${key}`);
        const titleEl  = document.getElementById(`dash-title-${key}`);
        if (section) section.dataset.hidden = cfg.visible ? 'false' : 'true';
        if (titleEl)  titleEl.textContent = cfg.label;
        if (!cfg.visible) hiddenSections.push({ key, label: cfg.label });
    }
    // Rebuild hidden bar
    if (hiddenBar) {
        if (dashCustomizeMode && hiddenSections.length > 0) {
            hiddenBar.style.display = 'flex';
            hiddenBar.innerHTML = `<span class="dash-hidden-bar-label">Hidden:</span>` +
                hiddenSections.map(s =>
                    `<button class="dash-restore-btn" data-restore="${s.key}">${s.label}</button>`
                ).join('');
            hiddenBar.querySelectorAll('.dash-restore-btn').forEach(btn => {
                btn.addEventListener('click', () => {
                    dashLayout[btn.dataset.restore].visible = true;
                    saveDashLayout();
                    applyDashLayout();
                });
            });
        } else {
            hiddenBar.style.display = 'none';
        }
    }
}

function saveDashLayout() {
    localStorage.setItem(DASH_LAYOUT_KEY, JSON.stringify(dashLayout));
}

let dashCustomizeBtn = document.getElementById('dash-customize-btn');
dashCustomizeBtn?.addEventListener('click', () => {
    dashCustomizeMode = !dashCustomizeMode;
    const dashboard = document.getElementById('dashboard');
    dashboard?.classList.toggle('dash-customize-mode', dashCustomizeMode);
    if (dashCustomizeBtn) dashCustomizeBtn.textContent = dashCustomizeMode ? '✓ Done' : '⚙ Customize';
    applyDashLayout();
});

document.querySelectorAll('.dash-ctrl-hide').forEach(btn => {
    btn.addEventListener('click', () => {
        const key = btn.dataset.section;
        if (dashLayout[key]) {
            dashLayout[key].visible = false;
            saveDashLayout();
            applyDashLayout();
        }
    });
});

document.querySelectorAll('.dash-ctrl-edit').forEach(btn => {
    btn.addEventListener('click', () => {
        const key     = btn.dataset.section;
        const titleEl = document.getElementById(`dash-title-${key}`);
        if (!titleEl) return;
        const current = titleEl.textContent;
        const input   = document.createElement('input');
        input.className = 'dash-title-input';
        input.value = current;
        titleEl.replaceWith(input);
        input.focus();
        input.select();
        function save() {
            const newLabel = input.value.trim() || current;
            dashLayout[key].label = newLabel;
            saveDashLayout();
            titleEl.textContent = newLabel;
            input.replaceWith(titleEl);
        }
        input.addEventListener('blur', save);
        input.addEventListener('keydown', e => {
            if (e.key === 'Enter')  { e.preventDefault(); save(); }
            if (e.key === 'Escape') { titleEl.textContent = current; input.replaceWith(titleEl); }
        });
    });
});

// Apply layout on load
applyDashLayout();

// ── KPI Label Editing ─────────────────────────────────────────────────────────
const KPI_LABELS_KEY = 'sdr-kpi-labels';
const KPI_LABEL_DEFAULTS = {
    calls: 'Calls Made', connects: 'Connects', emails: 'Emails Sent',
    linkedin: 'LinkedIn', sals: 'SALs', sqos: 'SQOs',
    rate: 'Connect Rate', pipeline: 'Pipeline Sourced', revenue: 'Revenue Sourced',
};

let kpiLabels = (() => {
    try { return { ...KPI_LABEL_DEFAULTS, ...JSON.parse(localStorage.getItem(KPI_LABELS_KEY)) }; }
    catch(e) { return { ...KPI_LABEL_DEFAULTS }; }
})();

function getMetricLabel(key) {
    return kpiLabels[key] || METRIC_META[key]?.label || key;
}

function applyKpiLabels() {
    document.querySelectorAll('.kpi-label[data-kpi-key]').forEach(el => {
        const key = el.dataset.kpiKey;
        const label = kpiLabels[key] || KPI_LABEL_DEFAULTS[key] || key;
        // If the label has child spans (field-def), update only the text node
        const textSpan = el.querySelector('.kpi-label-text');
        if (textSpan) {
            textSpan.textContent = label;
        } else {
            el.textContent = label;
        }
    });
    // Sync metrics history table headers
    document.querySelectorAll('th[data-kpi-key]').forEach(th => {
        const key = th.dataset.kpiKey;
        th.textContent = kpiLabels[key] || KPI_LABEL_DEFAULTS[key] || key;
    });
}

function saveKpiLabels() {
    localStorage.setItem(KPI_LABELS_KEY, JSON.stringify(kpiLabels));
}

document.querySelectorAll('.kpi-label[data-kpi-key]').forEach(labelEl => {
    labelEl.addEventListener('click', () => {
        if (!dashCustomizeMode) return;
        const key = labelEl.dataset.kpiKey;
        const current = kpiLabels[key] || KPI_LABEL_DEFAULTS[key];
        const input = document.createElement('input');
        input.className = 'kpi-label-edit-input';
        input.value = current;
        // Preserve field-def tooltip span if present
        const fieldDef = labelEl.querySelector('.field-def');
        labelEl.innerHTML = '';
        labelEl.appendChild(input);
        if (fieldDef) labelEl.appendChild(fieldDef);
        input.focus();
        input.select();
        function save() {
            const newLabel = input.value.trim() || current;
            kpiLabels[key] = newLabel;
            saveKpiLabels();
            applyKpiLabels();
        }
        input.addEventListener('blur', save);
        input.addEventListener('keydown', e => {
            if (e.key === 'Enter')  { e.preventDefault(); save(); }
            if (e.key === 'Escape') { applyKpiLabels(); }
        });
        input.addEventListener('click', e => e.stopPropagation());
    });
});

applyKpiLabels();

// ── Drag-and-Drop Section Reordering ─────────────────────────────────────────
let dragSrc = null;

function enableSectionDrag() {
    document.querySelectorAll('.dash-section').forEach(section => {
        section.setAttribute('draggable', 'true');
        section.addEventListener('dragstart', onDragStart);
        section.addEventListener('dragend',   onDragEnd);
        section.addEventListener('dragover',  onDragOver);
        section.addEventListener('dragleave', onDragLeave);
        section.addEventListener('drop',      onDrop);
    });
}

function disableSectionDrag() {
    document.querySelectorAll('.dash-section').forEach(section => {
        section.setAttribute('draggable', 'false');
        section.removeEventListener('dragstart', onDragStart);
        section.removeEventListener('dragend',   onDragEnd);
        section.removeEventListener('dragover',  onDragOver);
        section.removeEventListener('dragleave', onDragLeave);
        section.removeEventListener('drop',      onDrop);
        section.classList.remove('drag-over-top', 'drag-over-bottom', 'dragging');
    });
}

function onDragStart(e) {
    dragSrc = this;
    this.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
}
function onDragEnd() {
    this.classList.remove('dragging');
    document.querySelectorAll('.dash-section').forEach(s =>
        s.classList.remove('drag-over-top', 'drag-over-bottom'));
    dragSrc = null;
    saveSectionOrder();
}
function onDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (this === dragSrc) return;
    const rect = this.getBoundingClientRect();
    const mid  = rect.top + rect.height / 2;
    this.classList.toggle('drag-over-top',    e.clientY < mid);
    this.classList.toggle('drag-over-bottom', e.clientY >= mid);
}
function onDragLeave() {
    this.classList.remove('drag-over-top', 'drag-over-bottom');
}
function onDrop(e) {
    e.preventDefault();
    if (!dragSrc || dragSrc === this) return;
    const rect  = this.getBoundingClientRect();
    const after = e.clientY >= rect.top + rect.height / 2;
    this.classList.remove('drag-over-top', 'drag-over-bottom');
    const parent = this.parentNode;
    if (after) {
        parent.insertBefore(dragSrc, this.nextSibling);
    } else {
        parent.insertBefore(dragSrc, this);
    }
}

function saveSectionOrder() {
    const order = [...document.querySelectorAll('.dash-section')].map(s => s.dataset.section);
    dashLayout._order = order;
    saveDashLayout();
}

function applySectionOrder() {
    const order = dashLayout._order;
    if (!order || !order.length) return;
    const parent = document.querySelector('#dashboard');
    if (!parent) return;
    const sections = {};
    document.querySelectorAll('.dash-section').forEach(s => { sections[s.dataset.section] = s; });
    // Find the insertion anchor — first non-section child that follows sections
    const anchor = document.getElementById('dash-hidden-bar');
    order.forEach(key => {
        if (sections[key]) parent.insertBefore(sections[key], anchor);
    });
}

applySectionOrder();

// Enable/disable drag when customize mode toggles
dashCustomizeBtn?.addEventListener('click', () => {
    if (dashCustomizeMode) enableSectionDrag();
    else disableSectionDrag();
});

// ── Nav Drawer ────────────────────────────────────────────────────────────────
function openDrawer() {
    document.getElementById('nav-drawer').classList.add('open');
    document.getElementById('nav-backdrop').classList.add('open');
    document.body.style.overflow = 'hidden';
}
function closeDrawer() {
    document.getElementById('nav-drawer').classList.remove('open');
    document.getElementById('nav-backdrop').classList.remove('open');
    document.body.style.overflow = '';
}

document.getElementById('hamburger-btn').addEventListener('click', openDrawer);
document.getElementById('nav-drawer-close').addEventListener('click', closeDrawer);
document.getElementById('nav-backdrop').addEventListener('click', closeDrawer);

document.querySelectorAll('.nav-drawer-item').forEach(item => {
    item.addEventListener('click', () => {
        switchTab(item.dataset.tab);
        closeDrawer();
    });
});

// Sign out from drawer
document.getElementById('drawer-signout-btn')?.addEventListener('click', () => {
    auth.signOut().then(() => window.location.href = 'login.html');
});

// Close drawer on Escape
document.addEventListener('keydown', e => {
    if (e.key === 'Escape') closeDrawer();
});

document.querySelectorAll('[data-go-tab]').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.goTab));
});

// ── Period Selector ───────────────────────────────────────────────────────────
document.querySelectorAll('.period-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.period-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        activePeriod = btn.dataset.period;
        updateDashboard();
    });
});

// ── Subscribe buttons ─────────────────────────────────────────────────────────
document.getElementById('trial-subscribe-btn')?.addEventListener('click', function() {
    this.dataset.originalText = this.textContent;
    startCheckout(this);
});

document.getElementById('paywall-subscribe-btn')?.addEventListener('click', function() {
    this.dataset.originalText = this.textContent;
    startCheckout(this);
});

// ── Paywall plan toggle ────────────────────────────────────────────────────────
['plan-monthly-btn', 'plan-annual-btn'].forEach(id => {
    document.getElementById(id)?.addEventListener('click', function() {
        const plan       = this.dataset.plan;
        const isAnnual   = plan === 'annual';
        const subscribeBtn = document.getElementById('paywall-subscribe-btn');
        const amountEl    = document.getElementById('paywall-amount');
        const periodEl    = document.getElementById('paywall-period');

        document.querySelectorAll('.paywall-plan-btn').forEach(b => b.classList.remove('active'));
        this.classList.add('active');

        subscribeBtn.dataset.plan    = plan;
        amountEl.textContent         = isAnnual ? '$99' : '$11.99';
        periodEl.textContent         = isAnnual ? '/ year' : '/ month';
        subscribeBtn.textContent     = isAnnual
            ? 'Keep My Career Record · $99/yr'
            : 'Keep My Career Record · $11.99/mo';
        subscribeBtn.dataset.originalText = subscribeBtn.textContent;
    });
});

// Reset subscribe buttons when user returns from Stripe via browser back button.
// The browser restores the page from bfcache with buttons frozen in "Redirecting…" state.
window.addEventListener('pageshow', (e) => {
    if (e.persisted) {
        const btns = [
            document.getElementById('trial-subscribe-btn'),
            document.getElementById('paywall-subscribe-btn'),
            document.getElementById('settings-subscribe-btn'),
            document.getElementById('founder-checkout-btn'),
        ];
        btns.forEach(btn => {
            if (!btn) return;
            btn.disabled    = false;
            btn.textContent = btn.dataset.originalText || btn.textContent;
        });
    }
});

document.getElementById('paywall-signout-btn')?.addEventListener('click', signOut);

// ── Handle return from Stripe Checkout ────────────────────────────────────────
(function () {
    const p = new URLSearchParams(window.location.search);
    if (p.get('subscribed') === 'true') {
        const plan = p.get('plan') || 'monthly'; // plan is in URL — don't wait on Firestore
        history.replaceState({}, '', window.location.pathname);
        const unsub = auth.onAuthStateChanged(user => {
            if (user) {
                unsub();
                setTimeout(() => showSubscribedModal(plan), 600);
            }
        });
    } else if (p.get('cancelled') === 'true') {
        history.replaceState({}, '', window.location.pathname);
    }
})();

function showSubscribedModal(plan) {
    const modal     = document.getElementById('subscribed-modal');
    const card      = document.getElementById('subscribed-card-inner');
    const iconEl    = document.getElementById('subscribed-icon');
    const titleEl   = document.getElementById('subscribed-title');
    const bodyEl    = document.getElementById('subscribed-body');
    const planLabel = document.getElementById('subscribed-plan-label');
    const closeBtn  = document.getElementById('subscribed-close-btn');
    if (!modal) return;

    // Remove founder class in case modal is reused
    card?.classList.remove('subscribed-card--founder');

    if (plan === 'founder') {
        iconEl.textContent  = '⚡';
        titleEl.textContent = 'Welcome, Founding Member!';
        bodyEl.textContent  = "You're one of the first. That means a lot. I'll be reaching out personally to thank you — keep an eye on your inbox.";
        if (planLabel) planLabel.textContent = 'Founding Member · Lifetime Access';
        card?.classList.add('subscribed-card--founder');
    } else if (plan === 'annual') {
        iconEl.textContent  = '🎉';
        titleEl.textContent = 'You\'re in — SDR Pro!';
        bodyEl.textContent  = 'Your career record is permanent. Log every day, see your progress compound, and own your numbers forever.';
        if (planLabel) planLabel.textContent = 'SDR Pro · Annual — $99/yr';
    } else {
        iconEl.textContent  = '🎉';
        titleEl.textContent = 'You\'re in — SDR Pro!';
        bodyEl.textContent  = 'Your career record is permanent. Log every day, see your progress compound, and own your numbers forever.';
        if (planLabel) planLabel.textContent = 'SDR Pro · Monthly — $11.99/mo';
    }

    modal.style.display = 'flex';
    closeBtn?.addEventListener('click', () => { modal.style.display = 'none'; }, { once: true });
    modal.addEventListener('click', e => { if (e.target === modal) modal.style.display = 'none'; }, { once: true });
}

// ── Dismiss trial banner ──────────────────────────────────────────────────────
document.getElementById('trial-banner-dismiss')?.addEventListener('click', () => {
    sessionStorage.setItem('trial-banner-dismissed', 'true');
    document.getElementById('trial-banner').style.display = 'none';
});

// ── Sign out ──────────────────────────────────────────────────────────────────
document.getElementById('signout-btn')?.addEventListener('click', signOut);

// ── Settings ──────────────────────────────────────────────────────────────────

function populateSettings(user, userData) {
    // ── Avatar & name ─────────────────────────────────────────────────────────
    const avatarEl = document.getElementById('settings-avatar');
    if (avatarEl) {
        if (user.photoURL) {
            avatarEl.innerHTML = `<img src="${user.photoURL}" alt="" class="settings-avatar-img" />`;
        } else {
            const raw     = user.displayName || user.email || 'U';
            const initials = raw.split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase();
            avatarEl.textContent = initials;
        }
    }
    const nameEl = document.getElementById('settings-display-name');
    if (nameEl) nameEl.textContent = user.displayName || user.email.split('@')[0];

    const emailEl = document.getElementById('settings-email-text');
    if (emailEl) emailEl.textContent = user.email || '';

    const badgeEl = document.getElementById('settings-provider-badge');
    if (badgeEl) {
        const isGoogle = user.providerData?.some(p => p.providerId === 'google.com');
        badgeEl.textContent   = isGoogle ? 'Google' : 'Email';
        badgeEl.style.display = '';
    }

    // ── Member since ──────────────────────────────────────────────────────────
    const memberSinceEl = document.getElementById('settings-member-since');
    if (memberSinceEl && userData.trial_start) {
        memberSinceEl.textContent = userData.trial_start.toDate()
            .toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
    }

    // ── Role selector ─────────────────────────────────────────────────────────
    if (userData.role) {
        document.querySelectorAll('.role-btn').forEach(b => {
            b.classList.toggle('active', b.dataset.role === userData.role);
        });
    }

    // ── Quota ─────────────────────────────────────────────────────────────────
    if (userData.quota) {
        userQuota = userData.quota;
        const q = userQuota;
        if (document.getElementById('quota-calls'))    document.getElementById('quota-calls').value    = q.calls    || '';
        if (document.getElementById('quota-connects')) document.getElementById('quota-connects').value = q.connects || '';
        if (document.getElementById('quota-emails'))   document.getElementById('quota-emails').value   = q.emails   || '';
        if (document.getElementById('quota-linkedin')) document.getElementById('quota-linkedin').value = q.linkedin || '';
        if (document.getElementById('quota-sals'))     document.getElementById('quota-sals').value     = q.sals     || '';
        if (document.getElementById('quota-sqos'))     document.getElementById('quota-sqos').value     = q.sqos     || '';

        // Populate tracked KPI toggles in settings
        const trackedKpis = userData.tracked_kpis || ['calls','connects','sals','sqos'];
        document.querySelectorAll('.settings-kpi-toggle').forEach(cb => {
            cb.checked = trackedKpis.includes(cb.value);
        });
    }

    // ── Reminder ──────────────────────────────────────────────────────────────
    initReminderUI(userData);
    const navReminderBtn = document.getElementById('nav-reminder-btn');
    if (navReminderBtn) {
        navReminderBtn.style.borderColor = userData.reminder_enabled ? 'var(--green)' : '';
        navReminderBtn.style.color       = userData.reminder_enabled ? 'var(--green)' : '';
    }

    // ── Custom tags ───────────────────────────────────────────────────────────
    userCustomTags = (userData.custom_tags || []).filter(t => t && t.name && t.color);
    hiddenPresets  = (userData.hidden_presets || []);
    renderEntryTagGrid();
    rebuildFilterBar();

    // ── Billing card ──────────────────────────────────────────────────────────
    const state               = getAccessState(userData);
    const bcHeader            = document.getElementById('bc-header');
    const bcPlanName          = document.getElementById('bc-plan-name');
    const bcPlanSub           = document.getElementById('bc-plan-sub');
    const bcPrice             = document.getElementById('bc-price');
    const bcPricePeriod       = document.getElementById('bc-price-period');
    const bcTrialTrack        = document.getElementById('bc-trial-track');
    const bcTrialFill         = document.getElementById('bc-trial-fill');
    const manageBillingBtn    = document.getElementById('manage-billing-btn');
    const settingsSubscribeBlock = document.getElementById('settings-subscribe-block');

    function showSubscribeBlock(show) {
        if (settingsSubscribeBlock) settingsSubscribeBlock.style.display = show ? '' : 'none';
    }

    if (state === 'active') {
        const isFounder = userData.subscription_status === 'active' && userData.plan_interval === 'founder';
        const isAnnual  = userData.plan_interval === 'year';

        let planLabel, priceText, periodText, renewText;

        if (isFounder) {
            planLabel  = 'Founding Member';
            priceText  = '$50';
            periodText = 'one-time';
            renewText  = 'Lifetime access · Never expires';
        } else if (isAnnual) {
            planLabel  = 'SDR Pro · Annual';
            priceText  = userData.plan_amount ? `$${(userData.plan_amount / 100).toFixed(2)}` : '$99.00';
            periodText = '/yr';
            renewText  = userData.renewal_date
                ? `Renews ${new Date(userData.renewal_date + 'T12:00:00').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}`
                : 'Active subscription';
        } else {
            planLabel  = 'SDR Pro · Monthly';
            priceText  = userData.plan_amount ? `$${(userData.plan_amount / 100).toFixed(2)}` : '$11.99';
            periodText = '/mo';
            renewText  = userData.renewal_date
                ? `Renews ${new Date(userData.renewal_date + 'T12:00:00').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}`
                : 'Active subscription';
        }

        bcHeader.className        = `bc-header${isFounder ? ' bc-header--founder' : ' bc-header--active'}`;
        bcPlanName.textContent    = planLabel;
        bcPlanSub.textContent     = renewText;
        bcPrice.textContent       = priceText;
        bcPricePeriod.textContent = periodText;
        if (bcTrialTrack) bcTrialTrack.style.display = 'none';
        manageBillingBtn.style.display = isFounder ? 'none' : '';

        // Show founder perks, hide generic features for founders
        const founderPerks = document.getElementById('bc-founder-perks');
        const featuresList = document.getElementById('bc-features-list');
        if (founderPerks) founderPerks.classList.toggle('visible', isFounder);
        if (featuresList) featuresList.style.display = isFounder ? 'none' : '';

        showSubscribeBlock(false);
    } else if (state === 'trial') {
        const days = trialDaysRemaining(userData);
        const used = Math.max(0, 7 - days);
        const pct  = Math.round((used / 7) * 100);
        bcHeader.className      = 'bc-header bc-header--trial';
        bcPlanName.textContent  = 'Free Trial';
        bcPlanSub.textContent   = `${days} day${days === 1 ? '' : 's'} remaining`;
        bcPrice.textContent     = '$0';
        bcPricePeriod.textContent = 'for now';
        if (bcTrialTrack) { bcTrialTrack.style.display = ''; bcTrialFill.style.width = `${pct}%`; }
        if (userData.stripe_subscription_id) {
            manageBillingBtn.style.display = '';
            showSubscribeBlock(false);
        } else {
            manageBillingBtn.style.display = 'none';
            showSubscribeBlock(true);
        }
    } else {
        bcHeader.className      = 'bc-header bc-header--expired';
        bcPlanName.textContent  = 'Trial Ended';
        bcPlanSub.textContent   = 'Subscribe to keep your record';
        bcPrice.textContent     = '$11.99';
        bcPricePeriod.textContent = '/mo';
        if (bcTrialTrack) bcTrialTrack.style.display = 'none';
        manageBillingBtn.style.display = 'none';
        showSubscribeBlock(true);
    }
}


document.getElementById('reset-password-btn').addEventListener('click', async () => {
    const btn = document.getElementById('reset-password-btn');
    btn.disabled = true;
    btn.textContent = 'Sending…';
    try {
        await auth.sendPasswordResetEmail(auth.currentUser.email);
        toast('Password reset email sent! Check your inbox.');
    } catch (err) {
        console.error('Password reset error:', err);
        toast('Could not send reset email. Please try again.');
    } finally {
        btn.disabled = false;
        btn.textContent = 'Send Password Reset Email';
    }
});

document.getElementById('manage-billing-btn').addEventListener('click', async () => {
    const btn = document.getElementById('manage-billing-btn');
    btn.disabled = true;
    btn.textContent = 'Loading…';
    try {
        const idToken = await auth.currentUser.getIdToken();
        const response = await fetch(
            'https://us-central1-my-sdr-tracker.cloudfunctions.net/createPortalSession',
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${idToken}`
                },
                body: JSON.stringify({})
            }
        );
        const data = await response.json();
        if (data.url) {
            window.location.href = data.url;
        } else {
            throw new Error(data.error || 'Unknown error');
        }
    } catch (err) {
        console.error('Portal error:', err);
        toast('Could not open billing portal. Please try again.');
    } finally {
        btn.disabled = false;
        btn.textContent = 'Manage Billing';
    }
});

document.getElementById('settings-subscribe-btn')?.addEventListener('click', function() {
    this.dataset.originalText = this.textContent;
    startCheckout(this);
});

// ── Settings plan toggle ───────────────────────────────────────────────────────
['settings-plan-monthly', 'settings-plan-annual'].forEach(id => {
    document.getElementById(id)?.addEventListener('click', function() {
        const plan     = this.dataset.plan;
        const isAnnual = plan === 'annual';
        const btn      = document.getElementById('settings-subscribe-btn');

        document.querySelectorAll('.settings-plan-btn').forEach(b => b.classList.remove('active'));
        this.classList.add('active');

        btn.dataset.plan    = plan;
        btn.textContent     = isAnnual ? 'Subscribe · $99/yr' : 'Subscribe · $11.99/mo';
        btn.dataset.originalText = btn.textContent;
    });
});

// ── Quota save ────────────────────────────────────────────────────────────────
document.getElementById('save-quota-btn')?.addEventListener('click', async () => {
    const btn = document.getElementById('save-quota-btn');
    if (!btn) return;

    const newQuota = {
        calls:    num(document.getElementById('quota-calls')?.value),
        connects: num(document.getElementById('quota-connects')?.value),
        emails:   num(document.getElementById('quota-emails')?.value),
        linkedin: num(document.getElementById('quota-linkedin')?.value),
        sals:     num(document.getElementById('quota-sals')?.value),
        sqos:     num(document.getElementById('quota-sqos')?.value),
    };

    const trackedKpis = Array.from(
        document.querySelectorAll('.settings-kpi-toggle:checked')
    ).map(cb => cb.value);

    btn.disabled    = true;
    btn.textContent = 'Saving…';
    try {
        await db.collection('users').doc(currentUid).update({
            quota:        newQuota,
            tracked_kpis: trackedKpis,
        });
        userQuota = newQuota;
        updateQuotaBars();

        // Sync to current month goals doc — create it if it doesn't exist yet
        const monthKey  = currentMonthKey();
        const monthSnap = await monthsCollection().doc(monthKey).get();
        const now2 = new Date();
        if (monthSnap.exists) {
            await monthsCollection().doc(monthKey).update({
                goals:          newQuota,
                enabledMetrics: trackedKpis,
            });
        } else {
            await monthsCollection().doc(monthKey).set({
                goals:          newQuota,
                enabledMetrics: trackedKpis,
                priorActivity:  {},
                workingDays:    getWeekdaysInMonth(now2.getFullYear(), now2.getMonth() + 1),
                createdAt:      firebase.firestore.FieldValue.serverTimestamp(),
            });
        }

        toast('Targets saved!');
    } catch (err) {
        console.error('Save quota error:', err);
        toast('Could not save. Please try again.');
    } finally {
        btn.disabled    = false;
        btn.textContent = 'Save Targets';
    }
});

// ── Role selector ─────────────────────────────────────────────────────────────
document.querySelectorAll('.role-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
        const role = btn.dataset.role;
        document.querySelectorAll('.role-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        try {
            await db.collection('users').doc(currentUid).update({ role });
            toast('Role saved!');
        } catch (err) {
            console.error('Role save error:', err);
            toast('Could not save role.');
        }
    });
});

// ── Delete account ────────────────────────────────────────────────────────────
document.getElementById('delete-account-btn')?.addEventListener('click', async () => {
    confirmDanger(
        'Delete Account Permanently?',
        'All your activity logs, journal entries, and data will be permanently removed. This cannot be undone.',
        'Delete My Account',
        async () => {
            const btn = document.getElementById('delete-account-btn');
            btn.disabled    = true;
            btn.textContent = 'Deleting…';
            monthPromptShownThisSession = true; // suppress goals modal during deletion
            try {
                const userRef  = db.collection('users').doc(currentUid);
                const userEmail = (auth.currentUser.email || '').toLowerCase();

                // Record email + trial state so re-signup restores remaining days
                // rather than granting a fresh trial
                if (userEmail) {
                    await db.collection('used_trials').doc(userEmail).set({
                        email:               userEmail,
                        uid:                 currentUid,
                        trial_start:         currentUserData?.trial_start || null,
                        subscription_status: currentUserData?.subscription_status || 'expired',
                        deleted_at:          firebase.firestore.FieldValue.serverTimestamp(),
                    }, { merge: true });
                }

                // Delete all subcollection docs (logs, journal, months)
                const [logsSnap, journalSnap, monthsSnap] = await Promise.all([
                    userRef.collection('logs').get(),
                    userRef.collection('journal').get(),
                    userRef.collection('months').get(),
                ]);
                await Promise.all([
                    ...logsSnap.docs.map(d => d.ref.delete()),
                    ...journalSnap.docs.map(d => d.ref.delete()),
                    ...monthsSnap.docs.map(d => d.ref.delete()),
                ]);

                // Delete user doc
                await userRef.delete();

                // Delete Firebase Auth account
                await auth.currentUser.delete();
                window.location.href = 'login.html';
            } catch (err) {
                console.error('Delete account error:', err);
                if (err.code === 'auth/requires-recent-login') {
                    toast('For security, sign out and sign back in before deleting your account.');
                } else {
                    toast('Could not delete account. Contact support@mysdrtracker.com.');
                }
                btn.disabled    = false;
                btn.textContent = 'Delete My Account';
            }
        }
    );
});

// ── Feedback (shared helper) ──────────────────────────────────────────────────
async function submitFeedback(text, btn, onSuccess) {
    if (!text) { toast('Please write something before sending.'); return; }
    btn.disabled    = true;
    const orig      = btn.textContent;
    btn.textContent = 'Sending…';
    try {
        await db.collection('feedback').add({
            uid:        currentUid,
            email:      auth.currentUser?.email || '',
            text,
            created_at: firebase.firestore.FieldValue.serverTimestamp(),
        });
        const idToken = await auth.currentUser.getIdToken();
        await fetch('https://us-central1-my-sdr-tracker.cloudfunctions.net/sendFeedbackEmail', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${idToken}` },
            body:    JSON.stringify({ text }),
        });
        toast('Thanks for the feedback!');
        onSuccess();
    } catch (err) {
        console.error('Feedback error:', err);
        toast('Could not send feedback. Try emailing support@mysdrtracker.com.');
    } finally {
        btn.disabled    = false;
        btn.textContent = orig;
    }
}

// ── Nav reminder modal ────────────────────────────────────────────────────────
document.getElementById('nav-reminder-btn')?.addEventListener('click', () => {
    const modal      = document.getElementById('nav-reminder-modal');
    const timeInput  = document.getElementById('nav-reminder-time');
    const saveBtn    = document.getElementById('nav-reminder-save');
    const statusEl   = document.getElementById('nav-reminder-status');
    const disableBtn = document.getElementById('nav-reminder-disable');

    // Pre-fill from Firestore data if already set
    if (currentUserData?.reminder_time)    timeInput.value = currentUserData.reminder_time;
    if (currentUserData?.reminder_enabled) {
        saveBtn.textContent      = 'Update';
        disableBtn.style.display = '';
        statusEl.style.display   = 'block';
        statusEl.style.color     = 'var(--green)';
        statusEl.textContent     = `Active: emails at ${fmtTime12(currentUserData.reminder_time || '17:00')} on weekdays`;
    } else {
        saveBtn.textContent      = 'Enable';
        disableBtn.style.display = 'none';
        statusEl.style.display   = 'none';
    }
    modal.style.display = 'flex';
});

['nav-reminder-close'].forEach(id => {
    document.getElementById(id)?.addEventListener('click', () => {
        document.getElementById('nav-reminder-modal').style.display = 'none';
    });
});

document.getElementById('nav-reminder-modal')?.addEventListener('click', e => {
    if (e.target === e.currentTarget) e.currentTarget.style.display = 'none';
});

document.getElementById('nav-reminder-save')?.addEventListener('click', async () => {
    const timeVal  = document.getElementById('nav-reminder-time').value || '17:00';
    const tz       = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const btn      = document.getElementById('nav-reminder-save');
    const statusEl = document.getElementById('nav-reminder-status');
    btn.disabled    = true;
    btn.textContent = 'Saving…';
    try {
        await db.collection('users').doc(currentUid).update({
            reminder_enabled:  true,
            reminder_time:     timeVal,
            reminder_timezone: tz,
        });
        // Keep local state in sync
        if (currentUserData) {
            currentUserData.reminder_enabled  = true;
            currentUserData.reminder_time     = timeVal;
            currentUserData.reminder_timezone = tz;
        }
        statusEl.style.display = 'block';
        statusEl.style.color   = 'var(--green)';
        statusEl.textContent   = `Active: emails at ${fmtTime12(timeVal)} on weekdays`;
        btn.textContent        = 'Update';
        document.getElementById('nav-reminder-disable').style.display = '';
        // Sync Settings card
        const settingsInput = document.getElementById('reminder-time');
        if (settingsInput) settingsInput.value = timeVal;
        toast(`Reminder set for ${fmtTime12(timeVal)} on weekdays.`);
    } catch (err) {
        console.error('Nav reminder save error:', err);
        toast('Could not save reminder. Please try again.');
    } finally {
        btn.disabled = false;
    }
});

document.getElementById('nav-reminder-disable')?.addEventListener('click', async () => {
    const btn = document.getElementById('nav-reminder-disable');
    btn.disabled    = true;
    btn.textContent = 'Disabling…';
    try {
        await db.collection('users').doc(currentUid).update({ reminder_enabled: false });
        if (currentUserData) currentUserData.reminder_enabled = false;
        document.getElementById('nav-reminder-status').style.display   = 'none';
        document.getElementById('nav-reminder-disable').style.display  = 'none';
        document.getElementById('nav-reminder-save').textContent       = 'Enable';
        toast('Reminder disabled.');
    } catch (err) {
        console.error('Nav reminder disable error:', err);
        toast('Could not disable reminder.');
    } finally {
        btn.disabled    = false;
        btn.textContent = 'Turn Off Reminders';
    }
});

// ── Nav feedback modal ────────────────────────────────────────────────────────
document.getElementById('nav-feedback-btn')?.addEventListener('click', () => {
    document.getElementById('nav-feedback-text').value = '';
    document.getElementById('nav-feedback-modal').style.display = 'flex';
    document.getElementById('nav-feedback-text').focus();
});
['nav-feedback-close','nav-feedback-cancel'].forEach(id => {
    document.getElementById(id)?.addEventListener('click', () => {
        document.getElementById('nav-feedback-modal').style.display = 'none';
    });
});
document.getElementById('nav-feedback-modal')?.addEventListener('click', e => {
    if (e.target === e.currentTarget) e.currentTarget.style.display = 'none';
});
document.getElementById('nav-feedback-submit')?.addEventListener('click', () => {
    const text = document.getElementById('nav-feedback-text').value.trim();
    submitFeedback(text, document.getElementById('nav-feedback-submit'), () => {
        document.getElementById('nav-feedback-modal').style.display = 'none';
    });
});

// ── Feedback ──────────────────────────────────────────────────────────────────
document.getElementById('submit-feedback-btn')?.addEventListener('click', () => {
    const text = (document.getElementById('feedback-text')?.value || '').trim();
    submitFeedback(text, document.getElementById('submit-feedback-btn'), () => {
        document.getElementById('feedback-text').value = '';
    });
});

// ── Journal ───────────────────────────────────────────────────────────────────

function journalCollection() {
    return db.collection('users').doc(currentUid).collection('journal');
}

// ── Months Collection (monthly goals + pacing) ────────────────────────────────
function monthsCollection() {
    return db.collection('users').doc(currentUid).collection('months');
}

function subscribeToCurrentMonth() {
    if (monthsUnsubscribe) monthsUnsubscribe();
    const key = currentMonthKey();
    monthsUnsubscribe = monthsCollection().doc(key).onSnapshot(snap => {
        currentMonthData = snap.exists ? snap.data() : null;
        monthDataLoaded  = true;
        updateMetricsTab();
        if (!snap.exists) maybeShowNewMonthPrompt();
    }, err => {
        console.error('Month snapshot error:', err);
        monthDataLoaded = true;
    });
}

async function loadMonthArchive() {
    try {
        const key  = currentMonthKey();
        const snap = await monthsCollection().orderBy(firebase.firestore.FieldPath.documentId(), 'desc').get();
        monthArchive = snap.docs
            .filter(d => d.id !== key)
            .map(d => ({ id: d.id, ...d.data() }));
        renderMonthArchive();
    } catch (err) {
        console.error('Month archive load error:', err);
    }
}

function maybeShowNewMonthPrompt() {
    // Auto-prompt removed — modal only opens via "Set Goals" button
}

function showNewMonthModal(prefill) {
    const now   = new Date();
    const year  = now.getFullYear();
    const month = now.getMonth() + 1;
    const dayOfMonth = now.getDate();
    const monthName  = now.toLocaleString('en-US', { month: 'long' });

    // Title
    document.getElementById('nm-title').textContent = `Set Your Goals for ${monthName}`;

    // Mid-month messaging (day > 5)
    const midMonthEl = document.getElementById('nm-midmonth');
    const priorEl    = document.getElementById('nm-prior-section');
    if (dayOfMonth > 5) {
        const remaining = getWeekdaysRemaining(year, month);
        midMonthEl.style.display = '';
        document.getElementById('nm-midmonth-text').textContent =
            `You're joining ${monthName} ${dayOfMonth > 15 ? 'late' : 'mid-month'}. ${remaining} working days left. You can enter what you've already done so your pacing is accurate.`;
        priorEl.style.display = '';
    } else {
        midMonthEl.style.display = 'none';
        priorEl.style.display    = 'none';
    }

    // Pre-fill priority: explicit prefill → last month goals → Settings quota → empty
    const lastMonth = monthArchive[0];
    const defaults  = prefill || (lastMonth ? lastMonth.goals : userQuota || {});
    const defaultEnabled = prefill
        ? (prefill.enabledMetrics || ['calls','connects','sals','sqos'])
        : (lastMonth
            ? (lastMonth.enabledMetrics || ['calls','connects','sals','sqos'])
            : (currentUserData?.tracked_kpis || ['calls','connects','sals','sqos']));

    // Render metric toggles + inputs
    const METRICS = [
        { key: 'calls',    label: 'Calls' },
        { key: 'connects', label: 'Connects' },
        { key: 'emails',   label: 'Emails' },
        { key: 'linkedin', label: 'LinkedIn' },
        { key: 'sals',     label: 'SALs' },
        { key: 'sqos',     label: 'SQOs' },
    ];

    const toggleGrid = document.getElementById('nm-toggle-grid');
    toggleGrid.innerHTML = METRICS.map(m => `
        <label class="nm-toggle-item">
            <input type="checkbox" class="nm-metric-toggle" value="${m.key}"
                   ${defaultEnabled.includes(m.key) ? 'checked' : ''}/>
            <span class="nm-toggle-label">${m.label}</span>
        </label>
    `).join('');

    function renderTargetInputs() {
        const checked = Array.from(document.querySelectorAll('.nm-metric-toggle:checked')).map(c => c.value);
        document.getElementById('nm-targets-grid').innerHTML = checked.map(key => {
            const label = METRICS.find(m => m.key === key).label;
            return `
            <div class="form-group">
                <label>${label} Target</label>
                <input type="number" id="nm-goal-${key}" class="nm-goal-input" min="0" placeholder="e.g. ${key === 'calls' ? '1000' : key === 'sals' ? '20' : '10'}" value="${defaults[key] || ''}" />
            </div>`;
        }).join('');

        document.getElementById('nm-prior-grid').innerHTML = checked.map(key => {
            const label = METRICS.find(m => m.key === key).label;
            return `
            <div class="form-group">
                <label>${label} so far</label>
                <input type="number" id="nm-prior-${key}" class="nm-prior-input" min="0" placeholder="0" value="" />
            </div>`;
        }).join('');
    }

    renderTargetInputs();
    document.querySelectorAll('.nm-metric-toggle').forEach(cb =>
        cb.addEventListener('change', renderTargetInputs)
    );

    document.getElementById('new-month-modal').style.display = 'flex';
}

async function saveNewMonthGoals() {
    const enabledMetrics = Array.from(document.querySelectorAll('.nm-metric-toggle:checked')).map(c => c.value);
    if (enabledMetrics.length === 0) {
        alert('Please enable at least one metric.');
        return;
    }

    const goals = {};
    const priorActivity = {};
    enabledMetrics.forEach(key => {
        const goalEl  = document.getElementById(`nm-goal-${key}`);
        const priorEl = document.getElementById(`nm-prior-${key}`);
        goals[key]        = goalEl  ? num(goalEl.value)  : 0;
        priorActivity[key] = priorEl ? num(priorEl.value) : 0;
    });

    const now   = new Date();
    const year  = now.getFullYear();
    const month = now.getMonth() + 1;
    const key   = currentMonthKey();

    const btn = document.getElementById('nm-confirm-btn');
    btn.disabled    = true;
    btn.textContent = 'Saving…';

    try {
        await monthsCollection().doc(key).set({
            goals,
            enabledMetrics,
            priorActivity,
            workingDays: getWeekdaysInMonth(year, month),
            createdAt: firebase.firestore.FieldValue.serverTimestamp(),
        });

        // Sync to Settings — keep quota + tracked metrics in user doc in sync
        if (currentUid) {
            await db.collection('users').doc(currentUid).update({
                quota:        goals,
                tracked_kpis: enabledMetrics,
            }).catch(() => {});
        }

        // Update Settings form inputs immediately so they reflect the new values
        ['calls', 'connects', 'emails', 'linkedin', 'sals', 'sqos'].forEach(k => {
            const el = document.getElementById(`quota-${k}`);
            if (el) el.value = goals[k] || '';
        });
        document.querySelectorAll('.settings-kpi-toggle').forEach(cb => {
            cb.checked = enabledMetrics.includes(cb.value);
        });

        // Clear skip flag so prompt can fire again next month
        localStorage.removeItem('goals-prompt-skipped');
        monthPromptShownThisSession = true;
        document.getElementById('new-month-modal').style.display = 'none';
        toast('Goals saved for this month!');
    } catch (err) {
        console.error('Save month goals error:', err);
        toast('Could not save goals. Please try again.');
    } finally {
        btn.disabled    = false;
        btn.textContent = 'Save Goals';
    }
}

function subscribeToJournal() {
    if (journalUnsubscribe) journalUnsubscribe();
    journalUnsubscribe = journalCollection()
        .onSnapshot(snap => {
            journalEntries = snap.docs
                .map(doc => ({ id: doc.id, ...doc.data() }))
                .sort((a, b) => {
                    // Support both created_at and createdAt field names
                    const aTime = (a.createdAt || a.created_at)?.toMillis?.() || 0;
                    const bTime = (b.createdAt || b.created_at)?.toMillis?.() || 0;
                    return bTime - aTime;
                });
            rebuildFilterBar();
            renderJournalFeed();
        }, err => {
            console.error('Journal snapshot error:', err);
        });
}

function getTagPill(tag) {
    const presets = { win: 'Win', loss: 'Loss', funny: 'Funny', upset: 'Upset' };
    if (presets[tag]) return `<span class="tag-pill tag-${tag}">${presets[tag]}</span>`;
    const color = getTagColor(tag);
    return `<span class="tag-pill" style="--tcolor:${color};background:color-mix(in srgb,${color} 14%,transparent);color:${color};border:1px solid ${color}">${escapeHtml(tag)}</span>`;
}

function getDayStats(date) {
    const log = logs.find(l => l.date === date);
    if (!log) return '';
    const items = [
        { label: 'Calls',    val: num(log.calls) },
        { label: 'Connects', val: num(log.connects) },
        { label: 'SALs',     val: num(log.sals ?? log.meetings) },
        { label: 'SQOs',     val: num(log.sqos) },
    ].filter(i => i.val > 0);
    if (!items.length) return '';
    const inner = items.map(i =>
        `<div class="journal-stat"><span class="journal-stat-value">${i.val}</span><span class="journal-stat-label">${i.label}</span></div>`
    ).join('');
    const statsId = `stats-${date}`;
    return `
        <div class="journal-day-stats-toggle" onclick="
            var el = document.getElementById('${statsId}');
            var arrow = this.querySelector('.stats-arrow');
            var open = el.style.display !== 'none';
            el.style.display = open ? 'none' : 'flex';
            arrow.textContent = open ? '›' : '⌄';
            this.classList.toggle('stats-open', !open);
        ">
            <span class="stats-toggle-label">📊 View stats for this day</span>
            <span class="stats-arrow">›</span>
        </div>
        <div class="journal-day-stats" id="${statsId}" style="display:none">${inner}</div>`;
}

function getEntryBorderClass(tags) {
    if (!tags || !tags.length) return '';
    if (tags.includes('win'))   return 'has-win';
    if (tags.includes('loss'))  return 'has-loss';
    if (tags.includes('funny')) return 'has-funny';
    if (tags.includes('upset')) return 'has-upset';
    return '';
}

function renderJournalFeed() {
    const feed  = document.getElementById('journal-feed');
    const empty = document.getElementById('journal-empty');
    if (!feed) return;

    const filtered = activeFilter === 'all'
        ? journalEntries
        : journalEntries.filter(e => e.tags && e.tags.includes(activeFilter));

    if (filtered.length === 0) {
        feed.innerHTML = '';
        empty.style.display = 'block';
        return;
    }
    empty.style.display = 'none';

    const visible = filtered.slice(0, journalDisplayLimit);
    const hasMore = filtered.length > journalDisplayLimit;

    feed.innerHTML = visible.map(entry => {
        const tags    = entry.tags || [];
        const pills   = tags.map(getTagPill).join('');
        const border  = getEntryBorderClass(tags);
        const bodyHtml = escapeHtml(entry.body || '').replace(/\n/g, '<br>');
        const title   = entry.title || entry.body?.split('\n')[0]?.slice(0, 60) || 'Untitled';

        return `
        <div class="journal-entry-card ${border}" data-id="${entry.id}">
            <div class="journal-entry-row" data-action="toggle-journal">
                <div class="journal-entry-left">
                    <span class="journal-entry-date">${formatDate(entry.date)}</span>
                    <span class="journal-entry-title">${escapeHtml(title)}</span>
                    ${pills ? `<div class="journal-entry-tags">${pills}</div>` : ''}
                </div>
                <div class="journal-entry-actions">
                    <button class="btn-icon-label" data-action="edit-journal" data-id="${escapeHtml(entry.id)}">Edit</button>
                    <button class="btn-icon-label delete" data-action="delete-journal" data-id="${escapeHtml(entry.id)}">Delete</button>
                </div>
            </div>
            <div class="journal-entry-body" style="display:none">
                ${getDayStats(entry.date)}
                <div class="journal-body-text">${bodyHtml}</div>
            </div>
        </div>`;
    }).join('');

    if (hasMore) {
        const remaining = filtered.length - journalDisplayLimit;
        const loadBtn = document.createElement('button');
        loadBtn.className = 'btn-secondary journal-load-more';
        loadBtn.textContent = `Load ${Math.min(remaining, 25)} more entries`;
        loadBtn.addEventListener('click', () => {
            journalDisplayLimit += 25;
            renderJournalFeed();
        });
        feed.appendChild(loadBtn);
    }
}

// ── Journal form helpers ───────────────────────────────────────────────────────

function openJournalForm(date) {
    editingJournalId = null;
    selectedTags     = [];

    document.getElementById('journal-date').value  = date || todayISO();
    document.getElementById('journal-title').value = '';
    document.getElementById('journal-body').value  = '';
    document.getElementById('journal-submit-btn').textContent = 'Save Entry';
    renderEntryTagGrid();

    document.getElementById('journal-form-card').style.display = '';
    document.getElementById('journal-form-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function closeJournalForm() {
    document.getElementById('journal-form-card').style.display = 'none';
    editingJournalId = null;
    selectedTags     = [];
}

function startEditJournal(id) {
    const entry = journalEntries.find(e => e.id === id);
    if (!entry) return;

    editingJournalId = id;
    selectedTags   = [...(entry.tags || [])];

    document.getElementById('journal-date').value  = entry.date  || todayISO();
    document.getElementById('journal-title').value = entry.title || '';
    document.getElementById('journal-body').value  = entry.body  || '';
    document.getElementById('journal-submit-btn').textContent = 'Update Entry';
    renderEntryTagGrid();

    document.getElementById('journal-form-card').style.display = '';
    document.getElementById('journal-form-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ── Tag system ────────────────────────────────────────────────────────────────

const PRESET_TAGS = [
    { name: 'win',   color: '#22c55e' },
    { name: 'loss',  color: '#ef4444' },
    { name: 'funny', color: '#fbbf24' },
    { name: 'upset', color: '#f97316' },
];

const TAG_COLORS = ['#4f9cf9','#22c55e','#ef4444','#f97316','#fbbf24','#a78bfa','#f472b6','#2dd4bf'];

function getAllTags() {
    return [...PRESET_TAGS.filter(p => !hiddenPresets.includes(p.name)), ...userCustomTags];
}

function getTagColor(name) {
    const all = getAllTags();
    return (all.find(t => t.name === name) || {}).color || 'var(--accent)';
}

// ── Entry form tag grid ───────────────────────────────────────────────────────
function renderEntryTagGrid() {
    const grid = document.getElementById('entry-tag-grid');
    if (!grid) return;
    const all = getAllTags();
    if (!all.length) { grid.innerHTML = '<p style="font-size:13px;color:var(--text-muted)">No tags yet. Create tags above.</p>'; return; }
    grid.innerHTML = all.map(t => {
        const active = selectedTags.includes(t.name);
        return `<button type="button" class="entry-tag-btn${active ? ' active' : ''}" data-tag="${escapeHtml(t.name)}" style="--tcolor:${t.color}">${escapeHtml(t.name)}</button>`;
    }).join('');
    grid.querySelectorAll('.entry-tag-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const tag = btn.dataset.tag;
            if (selectedTags.includes(tag)) {
                selectedTags = selectedTags.filter(t => t !== tag);
                btn.classList.remove('active');
            } else {
                selectedTags.push(tag);
                btn.classList.add('active');
            }
        });
    });
}

// ── My Tags management bar ────────────────────────────────────────────────────
let selectedNewTagColor = TAG_COLORS[0];

function renderMyTagsList() {
    const list = document.getElementById('my-tags-list');
    if (!list) return;
    const all = getAllTags();
    if (!all.length) { list.innerHTML = '<span style="font-size:12px;color:var(--text-muted)">No tags yet.</span>'; return; }
    list.innerHTML = all.map(t => {
        const isPreset = PRESET_TAGS.some(p => p.name === t.name);
        const del = isPreset ? '' : `<button type="button" class="my-tag-del" data-tag="${escapeHtml(t.name)}" title="Delete tag">×</button>`;
        return `<span class="my-tag-pill" style="--tcolor:${t.color}">${escapeHtml(t.name)}${del}</span>`;
    }).join('');
    list.querySelectorAll('.my-tag-del').forEach(btn => {
        btn.addEventListener('click', () => deleteCustomTag(btn.dataset.tag));
    });
}

function renderColorSwatches() {
    const box = document.getElementById('color-swatches');
    if (!box) return;
    box.innerHTML = TAG_COLORS.map(c =>
        `<button type="button" class="color-swatch${c === selectedNewTagColor ? ' active' : ''}" data-color="${c}" style="background:${c}"></button>`
    ).join('');
    box.querySelectorAll('.color-swatch').forEach(btn => {
        btn.addEventListener('click', () => {
            selectedNewTagColor = btn.dataset.color;
            renderColorSwatches();
        });
    });
}

async function saveCustomTag() {
    const nameInput = document.getElementById('new-tag-name');
    const raw = (nameInput?.value || '').trim();
    if (!raw) { toast('Enter a tag name.'); return; }
    const name = raw.toLowerCase().replace(/\s+/g, '-');
    if (getAllTags().some(t => t.name === name)) { toast('That tag already exists.'); return; }

    const newTag = { name, color: selectedNewTagColor };
    userCustomTags.push(newTag);

    try {
        await db.collection('users').doc(currentUid).update({
            custom_tags: userCustomTags
        });
        nameInput.value = '';
        selectedNewTagColor = TAG_COLORS[0];
        document.getElementById('my-tags-form').style.display = 'none';
        renderMyTagsList();
        renderEntryTagGrid();
        rebuildFilterBar();
        toast(`Tag "${name}" created!`);
    } catch (err) {
        console.error('Save tag error:', err);
        userCustomTags.pop();
        toast('Could not save tag. Please try again.');
    }
}

async function deleteCustomTag(name) {
    const isPreset = PRESET_TAGS.some(p => p.name === name);
    if (isPreset) {
        if (!hiddenPresets.includes(name)) hiddenPresets.push(name);
    } else {
        userCustomTags = userCustomTags.filter(t => t.name !== name);
    }
    try {
        await db.collection('users').doc(currentUid).update({
            custom_tags:    userCustomTags,
            hidden_presets: hiddenPresets,
        });
        renderEntryTagGrid();
        rebuildFilterBar();
    } catch (err) {
        console.error('Delete tag error:', err);
        toast('Could not delete tag.');
    }
}

// My Tags form buttons
document.getElementById('my-tags-add-btn')?.addEventListener('click', () => {
    const form = document.getElementById('my-tags-form');
    form.style.display = '';
    selectedNewTagColor = TAG_COLORS[0];
    renderColorSwatches();
    document.getElementById('new-tag-name')?.focus();
});

document.getElementById('cancel-new-tag-btn')?.addEventListener('click', () => {
    document.getElementById('my-tags-form').style.display = 'none';
    const inp = document.getElementById('new-tag-name');
    if (inp) inp.value = '';
});

document.getElementById('save-new-tag-btn')?.addEventListener('click', saveCustomTag);

document.getElementById('new-tag-name')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); saveCustomTag(); }
});

// Journal form submit
document.getElementById('journal-form').addEventListener('submit', async function(e) {
    e.preventDefault();
    const btn  = document.getElementById('journal-submit-btn');
    const date = document.getElementById('journal-date').value;
    const body = document.getElementById('journal-body').value.trim();

    if (!date) { toast('Please select a date.'); return; }
    if (!body) { toast('Write something first!'); return; }

    btn.disabled    = true;
    btn.textContent = editingJournalId ? 'Updating…' : 'Saving…';

    const data = {
        date:  date,
        title: document.getElementById('journal-title').value.trim(),
        body:  body,
        tags:  [...selectedTags],
    };

    try {
        if (editingJournalId) {
            await journalCollection().doc(editingJournalId).update(data);
            toast('Entry updated!');
        } else {
            await journalCollection().add({
                ...data,
                createdAt: firebase.firestore.FieldValue.serverTimestamp()
            });
            toast('Entry saved!');
        }
        closeJournalForm();
    } catch (err) {
        console.error('Journal save error:', err);
        toast('Could not save entry. Please try again.');
    } finally {
        btn.disabled    = false;
        btn.textContent = editingJournalId ? 'Update Entry' : 'Save Entry';
    }
});

async function deleteJournalEntry(id) {
    if (!confirm('Delete this journal entry?')) return;
    try {
        await journalCollection().doc(id).delete();
        toast('Entry deleted.');
    } catch (err) {
        console.error('Journal delete error:', err);
        toast('Could not delete entry. Please try again.');
    }
}

// ── Delegated click handler for journal feed (replaces inline onclick) ────────
document.getElementById('journal-feed').addEventListener('click', e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;

    const action = btn.dataset.action;
    const id     = btn.dataset.id;

    if (action === 'edit-journal')   { startEditJournal(id); return; }
    if (action === 'delete-journal') { deleteJournalEntry(id); return; }

    // Toggle entry body open/closed when clicking the row
    if (action === 'toggle-journal') {
        const card   = btn.closest('.journal-entry-card');
        const body   = card.querySelector('.journal-entry-body');
        const isOpen = body.style.display !== 'none';
        body.style.display = isOpen ? 'none' : 'block';
        card.classList.toggle('is-open', !isOpen);
    }
});

// New Entry / Cancel buttons
document.getElementById('new-entry-btn').addEventListener('click', () => openJournalForm());
document.getElementById('journal-cancel-btn').addEventListener('click', closeJournalForm);

// Tag filter bar — rebuilt dynamically to include custom tags
function rebuildFilterBar() {
    const bar = document.getElementById('journal-filters');
    if (!bar) return;

    // Show ALL known tags (preset + user-created), colored correctly
    const all = getAllTags(); // [{name, color}]

    const buttons = [
        `<button class="filter-tag${activeFilter === 'all' ? ' active' : ''}" data-filter="all">All</button>`,
        ...all.map(t => {
            const active = activeFilter === t.name;
            const delBtn = `<span class="ftag-del" data-tag="${escapeHtml(t.name)}" title="Remove tag">×</span>`;
            return `<button class="filter-tag filter-dynamic${active ? ' active' : ''}" data-filter="${escapeHtml(t.name)}" style="--tcolor:${t.color}">${escapeHtml(t.name)}${delBtn}</button>`;
        }),
    ];

    bar.innerHTML = buttons.join('');

    bar.querySelectorAll('.filter-tag').forEach(btn => {
        btn.addEventListener('click', (e) => {
            if (e.target.classList.contains('ftag-del')) return; // handled below
            activeFilter = btn.dataset.filter;
            journalDisplayLimit = 25;
            rebuildFilterBar();
            renderJournalFeed();
        });
    });

    bar.querySelectorAll('.ftag-del').forEach(x => {
        x.addEventListener('click', (e) => {
            e.stopPropagation();
            deleteCustomTag(x.dataset.tag);
        });
    });
}

// ── Quick Log Wizard ───────────────────────────────────────────────────────────
(function () {
    const SLIDES = ['ql-slide-0', 'ql-slide-1', 'ql-slide-2', 'ql-slide-3', 'ql-slide-4', 'ql-slide-5'];
    const INPUTS = ['ql-calls', 'ql-connects', 'ql-sals', 'ql-sqos'];
    const DOTS   = document.querySelectorAll('.ql-dot');
    let current   = 0;
    let goingBack  = false;
    let _lastQLData = null; // saved after saveQuickLog so Done can pre-fill the log form

    function showSlide(index, back = false) {
        SLIDES.forEach((id, i) => {
            const el = document.getElementById(id);
            el.classList.remove('active', 'slide-back');
            el.style.display = 'none';
            if (i === index) {
                el.style.display = '';
                el.classList.add('active');
                if (back) el.classList.add('slide-back');
            }
        });

        // Update dots
        DOTS.forEach((dot, i) => {
            dot.classList.remove('active', 'done');
            if (i < index) dot.classList.add('done');
            else if (i === index) dot.classList.add('active');
        });

        // Back button visibility
        document.getElementById('ql-back').style.visibility = index > 0 ? 'visible' : 'hidden';

        // Next button label
        const nextBtn = document.getElementById('ql-next');
        if (index === 4) nextBtn.textContent = 'Save →';
        else if (index === 5) nextBtn.textContent = 'Done';
        else nextBtn.textContent = 'Next →';

        // Focus input
        if (index < 4) {
            setTimeout(() => document.getElementById(INPUTS[index]).focus(), 50);
        } else if (index === 4) {
            setTimeout(() => document.getElementById('ql-notes').focus(), 50);
        }
    }

    function openQuickLog() {
        current = 0;
        goingBack = false;
        INPUTS.forEach(id => document.getElementById(id).value = '');
        document.getElementById('ql-notes').value = '';
        showSlide(0);
        document.getElementById('quicklog-overlay').style.display = 'flex';
    }

    function closeQuickLog() {
        document.getElementById('quicklog-overlay').style.display = 'none';
    }

    async function saveQuickLog() {
        const calls    = parseInt(document.getElementById('ql-calls').value)    || 0;
        const connects = parseInt(document.getElementById('ql-connects').value) || 0;
        const sals     = parseInt(document.getElementById('ql-sals').value)     || 0;
        const sqos     = parseInt(document.getElementById('ql-sqos').value)     || 0;
        const notes    = document.getElementById('ql-notes').value.trim();

        // Random closing message
        const closingMessages = [
            "Good work today.",
            "Another day, another step forward.",
            "The reps who log are the reps who grow.",
            "Consistency beats talent every time.",
            "You showed up. That's what matters.",
            "Every call is a rep. Keep lifting.",
            "Small daily wins build big careers.",
            "The scoreboard doesn't lie. Keep going.",
            "Discipline is the bridge between goals and results.",
            "Today's activity is tomorrow's pipeline.",
        ];
        const msg = closingMessages[Math.floor(Math.random() * closingMessages.length)];
        document.getElementById('ql-closing-msg').textContent = msg;

        // Show summary slide
        document.getElementById('ql-summary').innerHTML = `
            <div class="ql-summary-stat"><span class="ql-summary-val">${calls}</span><span class="ql-summary-key">Calls</span></div>
            <div class="ql-summary-stat"><span class="ql-summary-val">${connects}</span><span class="ql-summary-key">Connects</span></div>
            <div class="ql-summary-stat"><span class="ql-summary-val">${sals}</span><span class="ql-summary-key">SALs</span></div>
            <div class="ql-summary-stat"><span class="ql-summary-val">${sqos}</span><span class="ql-summary-key">SQOs</span></div>
        `;
        current = 5;
        showSlide(5);

        // Save to Firestore (same as log form)
        try {
            const today = todayISO();
            const existing = logs.find(l => l.date === today);
            const data = { date: today, calls, connects, sals, sqos, emails: existing ? num(existing.emails) : 0, linkedin: existing ? num(existing.linkedin) : 0, notes: notes || (existing ? (existing.notes || '') : '') };
            if (existing) {
                await db.collection('users').doc(currentUid).collection('logs').doc(existing.id).update(data);
                _lastQLData = { id: existing.id, ...data };
            } else {
                const ref = await db.collection('users').doc(currentUid).collection('logs').add(data);
                _lastQLData = { id: ref.id, ...data };
            }
            toast("Today's activity saved!");
        } catch (err) {
            console.error('Quick log save error:', err);
            toast('Could not save. Please try again.');
        }
    }

    function prefillFromQuickLog() {
        if (!_lastQLData) return;
        // Use startEdit if onSnapshot has already updated logs, else populate manually
        const saved = logs.find(l => l.id === _lastQLData.id);
        if (saved) {
            startEdit(_lastQLData.id);
        } else {
            // Fallback: onSnapshot not yet fired — populate directly
            editingId = _lastQLData.id;
            document.getElementById('date').value     = _lastQLData.date;
            document.getElementById('calls').value    = _lastQLData.calls    || '';
            document.getElementById('connects').value = _lastQLData.connects || '';
            document.getElementById('sals').value     = _lastQLData.sals     || '';
            document.getElementById('sqos').value     = _lastQLData.sqos     || '';
            document.getElementById('emails').value   = _lastQLData.emails   || '';
            document.getElementById('linkedin').value = _lastQLData.linkedin || '';
            document.getElementById('notes').value    = _lastQLData.notes    || '';
            document.getElementById('submit-btn').textContent    = 'Update Activity';
            document.getElementById('cancel-edit').style.display = '';
            openLogModal(true);
        }
        // Show the pre-fill hint banner
        const hint = document.getElementById('ql-prefill-hint');
        if (hint) {
            hint.style.display = 'flex';
            clearTimeout(hint._hideTimer);
            hint._hideTimer = setTimeout(() => hint.style.display = 'none', 6000);
        }
    }

    document.getElementById('ql-prefill-dismiss').addEventListener('click', () => {
        document.getElementById('ql-prefill-hint').style.display = 'none';
    });

    document.getElementById('quick-log-btn').addEventListener('click', openQuickLog);
    document.getElementById('quicklog-close').addEventListener('click', closeQuickLog);

    document.getElementById('ql-next').addEventListener('click', () => {
        if (current === 5) { closeQuickLog(); prefillFromQuickLog(); return; }
        if (current === 4) { saveQuickLog(); return; }
        current++;
        showSlide(current, false);
    });

    document.getElementById('ql-back').addEventListener('click', () => {
        if (current === 0) return;
        current--;
        showSlide(current, true);
    });

    // Enter key advances slides
    document.getElementById('quicklog-overlay').addEventListener('keydown', e => {
        if (e.key === 'Enter') {
            e.preventDefault();
            document.getElementById('ql-next').click();
        }
        if (e.key === 'Escape') closeQuickLog();
    });
})();

// ── Quick Note modal ───────────────────────────────────────────────────────────

let qnSelectedTags = [];

function renderQnTagGrid() {
    const grid = document.getElementById('qn-tag-grid');
    if (!grid) return;
    const all = getAllTags();
    grid.innerHTML = all.map(t => {
        const active = qnSelectedTags.includes(t.name);
        return `<button type="button" class="entry-tag-btn${active ? ' active' : ''}" data-tag="${escapeHtml(t.name)}" style="--tcolor:${t.color}">${escapeHtml(t.name)}</button>`;
    }).join('');
    grid.querySelectorAll('.entry-tag-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const tag = btn.dataset.tag;
            if (qnSelectedTags.includes(tag)) {
                qnSelectedTags = qnSelectedTags.filter(t => t !== tag);
            } else {
                qnSelectedTags.push(tag);
            }
            renderQnTagGrid();
        });
    });
}

document.getElementById('quick-note-btn').addEventListener('click', () => {
    document.getElementById('qn-title').value = '';
    document.getElementById('qn-body').value  = '';
    const errEl = document.getElementById('qn-error');
    if (errEl) errEl.style.display = 'none';
    qnSelectedTags = [];
    renderQnTagGrid();
    document.getElementById('quick-note-modal').style.display = 'flex';
    document.getElementById('qn-body').focus();
});

document.getElementById('close-quick-note').addEventListener('click', () => {
    document.getElementById('quick-note-modal').style.display = 'none';
});

document.getElementById('quick-note-modal').addEventListener('click', e => {
    if (e.target === document.getElementById('quick-note-modal')) {
        document.getElementById('quick-note-modal').style.display = 'none';
    }
});

document.getElementById('save-quick-note').addEventListener('click', async () => {
    const btn    = document.getElementById('save-quick-note');
    const body   = document.getElementById('qn-body').value.trim();
    const errEl  = document.getElementById('qn-error');

    const showErr = (msg) => { if (errEl) { errEl.textContent = msg; errEl.style.display = 'inline'; } };
    const hideErr = ()    => { if (errEl) errEl.style.display = 'none'; };

    hideErr();

    if (!body) { showErr('Please write something before saving.'); return; }
    if (!currentUid) { showErr('Not signed in. Please refresh and try again.'); return; }

    btn.disabled    = true;
    btn.textContent = 'Saving…';

    try {
        const qnTags = [...qnSelectedTags];
        await journalCollection().add({
            date:      todayISO(),
            title:     document.getElementById('qn-title').value.trim(),
            body:      body,
            tags:      qnTags,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        document.getElementById('quick-note-modal').style.display = 'none';
        toast('Note saved!');
    } catch (err) {
        console.error('Quick note error:', err);
        showErr('Could not save. Please try again.');
    } finally {
        btn.disabled    = false;
        btn.textContent = 'Save Note';
    }
});

// ── Auth guard + initialisation ───────────────────────────────────────────────
auth.onAuthStateChanged(async user => {
    if (!user) {
        window.location.href = 'login.html';
        return;
    }

    currentUid = user.uid;

    // Ensure the user doc exists
    let userData = await getUserDoc(currentUid);
    if (!userData) {
        await createUserDoc(currentUid, user.email);
        userData = await getUserDoc(currentUid);
    }

    // Apply initial UI from cached/default fetch
    currentUserData = userData;
    applyAccessUI(userData);
    populateSettings(user, userData);

    // Listen for real-time changes to the user doc (e.g. webhook updates status)
    db.collection('users').doc(currentUid).onSnapshot(snap => {
        if (snap.exists) {
            currentUserData = snap.data();
            applyAccessUI(snap.data());
            populateSettings(user, snap.data());
        }
    });

    // Also do a guaranteed server-side fetch to ensure subscription status
    // is always fresh — the SDK cache may lag behind webhook updates.
    db.collection('users').doc(currentUid).get({ source: 'server' }).then(snap => {
        if (snap.exists) {
            currentUserData = snap.data();
            applyAccessUI(snap.data());
            populateSettings(user, snap.data());
        }
    }).catch(() => { /* network unavailable — onSnapshot will catch up */ });

    // Subscribe to logs and journal
    subscribeToLogs();
    subscribeToJournal();
    subscribeToCurrentMonth();
    loadMonthArchive();

    // Set today's date in the form
    document.getElementById('date').value = todayISO();

    // Handle Stripe return URL params
    const params = new URLSearchParams(window.location.search);
    if (params.get('success') === 'true') {
        toast('Subscription activated! Welcome aboard.');
        window.history.replaceState({}, '', window.location.pathname);
    } else if (params.get('cancelled') === 'true') {
        toast('Checkout cancelled. You can subscribe any time.');
        window.history.replaceState({}, '', window.location.pathname);
    } else if (params.get('tab') === 'settings') {
        switchTab('settings');
        window.history.replaceState({}, '', window.location.pathname);
    }
});

// ── Starred Logs ───────────────────────────────────────────────────────────────
const STARRED_LOGS_KEY = 'sdr-starred-logs';
let starredLogs = new Set(JSON.parse(localStorage.getItem(STARRED_LOGS_KEY) || '[]'));

function toggleStarLog(date) {
    if (starredLogs.has(date)) {
        starredLogs.delete(date);
    } else {
        starredLogs.add(date);
    }
    localStorage.setItem(STARRED_LOGS_KEY, JSON.stringify([...starredLogs]));
    updateHistory();
    renderMetricsHistory();
}

// ── Report Narrative ───────────────────────────────────────────────────────────
const RPT_NARRATIVE_KEY = 'sdr-report-narrative';
let reportNarrative = (() => {
    try { return JSON.parse(localStorage.getItem(RPT_NARRATIVE_KEY)) || {}; }
    catch(e) { return {}; }
})();

function saveReportNarrative() {
    reportNarrative = {
        well:    document.getElementById('rpt-narrative-well')?.value    || '',
        improve: document.getElementById('rpt-narrative-improve')?.value || '',
        focus:   document.getElementById('rpt-narrative-focus')?.value   || '',
    };
    localStorage.setItem(RPT_NARRATIVE_KEY, JSON.stringify(reportNarrative));
    updateReport();
}

function loadReportNarrative() {
    const w = document.getElementById('rpt-narrative-well');
    const i = document.getElementById('rpt-narrative-improve');
    const f = document.getElementById('rpt-narrative-focus');
    if (w) w.value = reportNarrative.well    || '';
    if (i) i.value = reportNarrative.improve || '';
    if (f) f.value = reportNarrative.focus   || '';
}

// ── Report ─────────────────────────────────────────────────────────────────────
let reportRange = 'all';
let reportMode  = 'logs'; // 'logs' | 'manual'

function getReportLogs() {
    if (reportRange === 'all') return logs;
    const days = reportRange === 'month' ? 30 : 90;
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    return logs.filter(l => new Date(l.date) >= cutoff);
}

function updateReport() {
    const empty   = document.getElementById('report-empty');
    const preview = document.getElementById('report-preview');

    // Name & title (shared across both modes)
    const name  = document.getElementById('report-name').value.trim();
    const title = document.getElementById('report-title').value.trim();
    document.getElementById('rpt-name').textContent  = name  || 'Your Name';
    document.getElementById('rpt-title').textContent = title || 'Sales Development Representative';

    // Generated date (shared)
    document.getElementById('rpt-generated-date').textContent =
        new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });

    // Revenue Impact — pull from logs when in logs mode, manual fields otherwise
    const revenueBlock = document.getElementById('rpt-revenue-block');
    const revenueStmt  = document.getElementById('rpt-revenue-statement');
    const fmtMoneyRpt  = n => n >= 1000000
        ? '$' + Math.round(n / 1000000) + 'M'
        : n >= 1000 ? '$' + Math.round(n / 1000) + 'K'
        : '$' + n.toLocaleString();

    let rptDeals = 0, rptRevenue = 0, rptPipeline = 0;
    if (reportMode === 'logs') {
        const rptLogs = getReportLogs();
        rptLogs.forEach(l => {
            rptDeals    += num(l.dealsClosed);
            rptRevenue  += num(l.revenueClosed);
            rptPipeline += num(l.pipelineCreated);
        });
        // Supplement with manually entered deals/revenue fields
        rptDeals   += parseInt(document.getElementById('revenue-deals')?.value)  || 0;
        rptRevenue += parseFloat((document.getElementById('revenue-amount')?.value || '').replace(/[^0-9.]/g, '')) || 0;
    } else {
        rptDeals    = parseInt(document.getElementById('revenue-deals')?.value)  || 0;
        rptRevenue  = parseFloat((document.getElementById('revenue-amount')?.value || '').replace(/[^0-9.]/g, '')) || 0;
        rptPipeline = parseFloat((document.getElementById('manual-pipeline')?.value || '').replace(/[^0-9.]/g, '')) || 0;
    }

    if (rptDeals > 0 || rptRevenue > 0 || rptPipeline > 0) {
        revenueBlock.style.display = 'block';
        const parts = [];
        if (rptPipeline > 0) parts.push(`${fmtMoneyRpt(rptPipeline)} pipeline sourced`);
        if (rptDeals > 0)    parts.push(`${rptDeals} deal${rptDeals !== 1 ? 's' : ''} closed won`);
        if (rptRevenue > 0)  parts.push(`${fmtMoneyRpt(rptRevenue)} revenue sourced`);
        revenueStmt.textContent = parts.join(' · ');
    } else {
        revenueBlock.style.display = 'none';
    }

    const pct = (a, b) => b > 0 ? Math.round((a / b) * 100) + '%' : '—';

    // ── MANUAL MODE ──────────────────────────────────────────────────────────
    if (reportMode === 'manual') {
        const mn = v => Math.max(0, parseInt(document.getElementById(v).value) || 0);
        const totals = {
            calls:    mn('manual-calls'),
            connects: mn('manual-connects'),
            sals:     mn('manual-sals'),
            sqos:     mn('manual-sqos'),
        };
        const period = document.getElementById('manual-period').value.trim();

        empty.style.display   = 'none';
        preview.style.display = 'block';

        document.getElementById('rpt-date-range').textContent = period || 'Custom Period';
        document.getElementById('rpt-calls').textContent      = totals.calls;
        document.getElementById('rpt-connects').textContent   = totals.connects;
        document.getElementById('rpt-sals').textContent       = totals.sals;
        document.getElementById('rpt-sqos').textContent       = totals.sqos;
        const dealsElM = document.getElementById('rpt-kpi-deals');
        const revElM   = document.getElementById('rpt-kpi-revenue');
        if (dealsElM) dealsElM.textContent = rptDeals > 0 ? rptDeals : '0';
        if (revElM)   revElM.textContent   = rptRevenue > 0 ? fmtMoneyRpt(rptRevenue) : '0';

        document.getElementById('rpt-connect-rate').textContent = pct(totals.connects, totals.calls);
        document.getElementById('rpt-sal-rate').textContent     = pct(totals.sals, totals.connects);
        document.getElementById('rpt-sqo-rate').textContent     = pct(totals.sqos, totals.sals);

        // Hide daily averages section in manual mode (no days input)
        const avgBlockM = document.getElementById('rpt-avg-block');
        if (avgBlockM) avgBlockM.style.display = 'none';
        renderReportNarrative();
        const hBlock = document.getElementById('rpt-highlights-block');
        if (hBlock) hBlock.style.display = 'none';
        return;
    }

    // ── LOGS MODE ─────────────────────────────────────────────────────────────
    const filtered = getReportLogs();

    if (filtered.length === 0) {
        empty.style.display   = 'block';
        preview.style.display = 'none';
        return;
    }
    empty.style.display   = 'none';
    preview.style.display = 'block';

    const totals = { calls: 0, connects: 0, sals: 0, sqos: 0 };

    filtered.forEach(l => {
        const c = num(l.calls), cn = num(l.connects), s = num(l.sals ?? l.meetings), sq = num(l.sqos);
        totals.calls    += c;
        totals.connects += cn;
        totals.sals     += s;
        totals.sqos     += sq;
    });

    const days = filtered.length || 1;
    const avg  = v => Math.round(v / days);

    // Date range label
    const sorted = [...filtered].sort((a, b) => a.date.localeCompare(b.date));
    const from = sorted[0]?.date;
    const to   = sorted[sorted.length - 1]?.date;
    const fmt  = iso => { const [y,m,d] = iso.split('-'); return `${m}/${d}/${y}`; };
    document.getElementById('rpt-date-range').textContent = from === to ? fmt(from) : `${fmt(from)} to ${fmt(to)}`;

    document.getElementById('rpt-calls').textContent    = totals.calls;
    document.getElementById('rpt-connects').textContent = totals.connects;
    document.getElementById('rpt-sals').textContent     = totals.sals;
    document.getElementById('rpt-sqos').textContent     = totals.sqos;
    const dealsEl = document.getElementById('rpt-kpi-deals');
    const revEl   = document.getElementById('rpt-kpi-revenue');
    if (dealsEl) dealsEl.textContent = rptDeals > 0 ? rptDeals : '—';
    if (revEl)   revEl.textContent   = rptRevenue > 0 ? fmtMoneyRpt(rptRevenue) : '—';

    document.getElementById('rpt-connect-rate').textContent = pct(totals.connects, totals.calls);
    document.getElementById('rpt-sal-rate').textContent     = pct(totals.sals, totals.connects);
    document.getElementById('rpt-sqo-rate').textContent     = pct(totals.sqos, totals.sals);

    const avgBlock = document.getElementById('rpt-avg-block');
    const avgData  = [
        ['rpt-avg-calls',    totals.calls],
        ['rpt-avg-connects', totals.connects],
        ['rpt-avg-sals',     totals.sals],
        ['rpt-avg-sqos',     totals.sqos],
    ];
    const hasAnyAvg = avgData.some(([, v]) => v > 0);
    if (avgBlock) avgBlock.style.display = hasAnyAvg ? '' : 'none';
    avgData.forEach(([id, val]) => {
        const el   = document.getElementById(id);
        const item = el?.closest('.report-avg-item');
        if (!el) return;
        if (val > 0) {
            el.textContent = avg(val);
            if (item) item.style.display = '';
        } else {
            if (item) item.style.display = 'none';
        }
    });

    // Highlights
    const highlightsBlock = document.getElementById('rpt-highlights-block');
    const highlightsList  = document.getElementById('rpt-highlights-list');
    const rptLogs2 = reportMode === 'logs' ? getReportLogs() : [];
    const starredInRange  = rptLogs2.filter(l => starredLogs.has(l.date))
        .sort((a, b) => b.date.localeCompare(a.date));
    if (highlightsBlock && highlightsList) {
        if (starredInRange.length > 0) {
            highlightsBlock.style.display = '';
            highlightsList.innerHTML = starredInRange.map(l => {
                const parts = [];
                if (num(l.calls))    parts.push(`${num(l.calls)} calls`);
                if (num(l.connects)) parts.push(`${num(l.connects)} connects`);
                const sals = num(l.sals ?? l.meetings);
                if (sals)            parts.push(`${sals} SALs`);
                if (num(l.sqos))     parts.push(`${num(l.sqos)} SQOs`);
                return `<div class="report-highlight-entry">
                    <span class="report-highlight-date">${formatDate(l.date)}</span>
                    <span class="report-highlight-stats">${parts.join(' · ') || 'Logged'}</span>
                    ${l.notes ? `<span class="report-highlight-note">${escapeHtml(l.notes).slice(0, 80)}${l.notes.length > 80 ? '…' : ''}</span>` : ''}
                </div>`;
            }).join('');
        } else {
            highlightsBlock.style.display = 'none';
        }
    }

    // Narrative
    renderReportNarrative();

    document.getElementById('rpt-generated-date').textContent = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}

function renderReportNarrative() {
    const narrativeBlock   = document.getElementById('rpt-narrative-block');
    const narrativeContent = document.getElementById('rpt-narrative-content');
    const hasNarrative = reportNarrative.well || reportNarrative.improve || reportNarrative.focus;
    if (narrativeBlock && narrativeContent) {
        if (hasNarrative) {
            narrativeBlock.style.display = '';
            const items = [
                { label: 'What went well',    text: reportNarrative.well },
                { label: 'What I\'d improve', text: reportNarrative.improve },
                { label: 'Focus for next month', text: reportNarrative.focus },
            ].filter(x => x.text);
            narrativeContent.innerHTML = items.map(x => `
                <div class="report-narrative-item">
                    <div class="report-narrative-item-label">${x.label}</div>
                    <div class="report-narrative-item-text">${escapeHtml(x.text)}</div>
                </div>`).join('');
        } else {
            narrativeBlock.style.display = 'none';
        }
    }
}

// Range buttons
document.querySelectorAll('.report-range-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.report-range-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        reportRange = btn.dataset.range;
        updateReport();
    });
});

// Mode toggle
document.querySelectorAll('.report-mode-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.report-mode-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        reportMode = btn.dataset.mode;
        const isManual = reportMode === 'manual';
        document.getElementById('report-range-row').style.display    = isManual ? 'none' : '';
        document.getElementById('report-manual-inputs').style.display = isManual ? 'block' : 'none';
        const pipelineGroup = document.getElementById('manual-pipeline-group');
        if (pipelineGroup) pipelineGroup.style.display = isManual ? '' : 'none';
        updateReport();
    });
});

// Live update as name/title is typed
document.getElementById('report-name').addEventListener('input', updateReport);
document.getElementById('report-title').addEventListener('input', updateReport);

// Live update manual inputs
['manual-calls','manual-connects','manual-sals','manual-sqos','manual-period','manual-pipeline'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', updateReport);
});

// Revenue section toggle in log form
document.getElementById('revenue-toggle')?.addEventListener('click', () => {
    const fields = document.getElementById('revenue-fields');
    const arrow  = document.getElementById('revenue-toggle-arrow');
    const isOpen = fields.style.display !== 'none';
    fields.style.display = isOpen ? 'none' : 'block';
    arrow.textContent    = isOpen ? '›' : '⌄';
});

// Live update revenue inputs
document.getElementById('revenue-deals')?.addEventListener('input', updateReport);
document.getElementById('revenue-amount')?.addEventListener('input', updateReport);

// Narrative auto-save
['rpt-narrative-well', 'rpt-narrative-improve', 'rpt-narrative-focus'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', saveReportNarrative);
});

// Print / PDF
document.getElementById('report-print-btn').addEventListener('click', () => {
    updateReport();
    setTimeout(() => window.print(), 100);
});

// ── Daily Reminder (email-based, saved to Firestore) ──────────────────────────
function initReminderUI(userData) {
    const enableBtn  = document.getElementById('enable-reminder-btn');
    const disableBtn = document.getElementById('disable-reminder-btn');
    const statusEl   = document.getElementById('reminder-status');
    const timeInput  = document.getElementById('reminder-time');
    if (!enableBtn) return;

    // Pre-fill from Firestore
    if (userData.reminder_time)    timeInput.value = userData.reminder_time;
    if (userData.reminder_enabled) {
        statusEl.style.display   = 'block';
        statusEl.textContent     = `Email reminder set for ${fmtTime12(userData.reminder_time || '17:00')} on weekdays`;
        disableBtn.style.display = '';
        enableBtn.style.display  = 'none';
    } else {
        statusEl.style.display   = 'none';
        disableBtn.style.display = 'none';
        enableBtn.style.display  = '';
    }
}

function fmtTime12(t) {
    const [h, m] = t.split(':').map(Number);
    const ampm = h >= 12 ? 'PM' : 'AM';
    return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${ampm}`;
}

document.getElementById('enable-reminder-btn')?.addEventListener('click', async () => {
    const btn  = document.getElementById('enable-reminder-btn');
    const time = document.getElementById('reminder-time')?.value || '17:00';
    const tz   = Intl.DateTimeFormat().resolvedOptions().timeZone;

    btn.disabled    = true;
    btn.textContent = 'Saving…';
    try {
        await db.collection('users').doc(currentUid).update({
            reminder_enabled:  true,
            reminder_time:     time,
            reminder_timezone: tz,
        });
        const statusEl   = document.getElementById('reminder-status');
        const disableBtn = document.getElementById('disable-reminder-btn');
        statusEl.style.display   = 'block';
        statusEl.textContent     = `Email reminder set for ${fmtTime12(time)} on weekdays`;
        disableBtn.style.display = '';
        btn.style.display        = 'none';
        toast(`Reminder set! You'll get an email at ${fmtTime12(time)} on weekdays.`);
    } catch (err) {
        console.error('Reminder save error:', err);
        toast('Could not save reminder. Please try again.');
    } finally {
        btn.disabled    = false;
        btn.textContent = 'Save Reminder';
    }
});

document.getElementById('disable-reminder-btn')?.addEventListener('click', async () => {
    const btn = document.getElementById('disable-reminder-btn');
    btn.disabled    = true;
    btn.textContent = 'Disabling…';
    try {
        await db.collection('users').doc(currentUid).update({ reminder_enabled: false });
        document.getElementById('reminder-status').style.display = 'none';
        btn.style.display = 'none';
        document.getElementById('enable-reminder-btn').style.display = '';
        toast('Reminder disabled.');
    } catch (err) {
        console.error('Reminder disable error:', err);
        toast('Could not disable reminder. Please try again.');
    } finally {
        btn.disabled    = false;
        btn.textContent = 'Disable Reminder';
    }
});

// ── Tutorial Spotlight Tour ───────────────────────────────────────────────────
const TUT_KEY = 'sdrtracker_tutorial_done';

const TUT_STEPS = [
    {
        selector: '.kpi-grid',
        title: 'Your KPI Dashboard',
        desc: 'All your key metrics live here. Connect rate, quota pace, and pipeline update automatically every time you log a day.',
        padding: 12,
    },
    {
        selector: '#quick-log-btn',
        title: 'Log Your Day',
        desc: 'Hit Log My Day at the end of each shift. 60 seconds to log your calls, connects, SALs, and pipeline. Every entry builds your record.',
        padding: 10,
    },
    {
        selector: 'button.tab[data-tab="metrics"], button.nav-drawer-item[data-tab="metrics"]',
        title: 'Monthly Metrics',
        desc: 'Track your progress toward monthly goals. See exactly how many calls, connects, and SALs you need today to stay on pace.',
        padding: 6,
    },
    {
        selector: 'button.tab[data-tab="journal"], button.nav-drawer-item[data-tab="journal"]',
        title: 'Your Journal',
        desc: 'Write about standout calls, wins, and lessons learned. These notes become the stories you tell in interviews and performance reviews.',
        padding: 6,
    },
    {
        selector: 'button.tab[data-tab="report"], button.nav-drawer-item[data-tab="report"]',
        title: 'Performance Report',
        desc: 'A clean summary of your activity and results, ready to share with your manager or save for your next job search.',
        padding: 6,
    },
    {
        selector: null,
        title: 'Never Miss a Day',
        desc: 'Get an email on weekdays when you haven\'t logged yet. Pick a time that works for you — end of shift is usually best.',
        reminderStep: true,
        padding: 0,
    },
    {
        selector: 'button.tab[data-tab="settings"], button.nav-drawer-item[data-tab="settings"]',
        title: 'Settings',
        desc: "Set your quota targets, rename your KPIs, and manage your account. You're all set. Your career record starts now.",
        padding: 6,
        last: true,
    },
];

let tutCurrentStep = 0;

function startTutorial(force) {
    if (!force && (localStorage.getItem(TUT_KEY) || currentUserData?.tutorial_done)) return;
    tutorialRunning  = true;
    tutCurrentStep = 0;
    const overlay = document.getElementById('tut-overlay');
    overlay.style.opacity    = '0';
    overlay.style.display    = 'block';
    overlay.style.transition = '';
    // Render content + position, then fade in
    renderTutStep(tutCurrentStep, () => {
        requestAnimationFrame(() => {
            overlay.style.transition = 'opacity 0.2s ease';
            overlay.style.opacity    = '1';
        });
    });
}

function endTutorial() {
    tutorialRunning = false;
    localStorage.setItem(TUT_KEY, '1');
    // Persist to Firestore so the tutorial doesn't repeat on new devices/browsers
    if (currentUid) {
        db.collection('users').doc(currentUid).update({ tutorial_done: true }).catch(() => {});
    }
    const overlay = document.getElementById('tut-overlay');
    overlay.style.transition = 'opacity 0.22s ease';
    overlay.style.opacity    = '0';
    setTimeout(() => {
        overlay.style.display    = 'none';
        overlay.style.opacity    = '';
        overlay.style.transition = '';
        // Show goal prompt after tutorial completes (if no goals set yet)
        setTimeout(() => maybeShowNewMonthPrompt(), 400);
    }, 260);
}

function positionSpotlight(target, pad) {
    // Scroll target into view, centered so fixed headers don't clip it
    target.scrollIntoView({ behavior: 'instant', block: 'center' });

    const rect      = target.getBoundingClientRect();
    const spotlight = document.getElementById('tut-spotlight');
    const tooltip   = document.getElementById('tut-tooltip');
    const tooltipH  = 185;
    const tooltipW  = 300;
    const gap       = 14;

    spotlight.style.top    = `${rect.top    - pad}px`;
    spotlight.style.left   = `${rect.left   - pad}px`;
    spotlight.style.width  = `${rect.width  + pad * 2}px`;
    spotlight.style.height = `${rect.height + pad * 2}px`;

    // Prefer below, fall back to above
    const belowTop = rect.bottom + pad + gap;
    const aboveTop = rect.top - pad - gap - tooltipH;

    if (belowTop + tooltipH < window.innerHeight - 16) {
        tooltip.style.top = `${belowTop}px`;
    } else {
        tooltip.style.top = `${Math.max(10, aboveTop)}px`;
    }

    // Horizontal: center on target, clamp to edges
    let left = rect.left + rect.width / 2 - tooltipW / 2;
    left = Math.max(16, Math.min(left, window.innerWidth - tooltipW - 16));
    tooltip.style.left = `${left}px`;
}

function renderTutStep(i, onReady) {
    const step  = TUT_STEPS[i];
    const total = TUT_STEPS.length;

    // Update text content
    document.getElementById('tut-step-count').textContent = `${i + 1} / ${total}`;
    document.getElementById('tut-title').textContent      = step.title;
    document.getElementById('tut-desc').textContent       = step.desc;

    const nextBtn = document.getElementById('tut-next');
    nextBtn.textContent = step.last ? 'Done ✓' : 'Next →';
    nextBtn.className   = step.last ? 'tut-next tut-next--finish' : 'tut-next';

    // Progress dots
    const dotsEl = document.getElementById('tut-dots');
    dotsEl.innerHTML = '';
    for (let d = 0; d < total; d++) {
        const dot = document.createElement('div');
        dot.className = 'tut-dot' +
            (d === i ? ' tut-dot--active' : d < i ? ' tut-dot--done' : '');
        dotsEl.appendChild(dot);
    }

    // ── Reminder step — no spotlight, centered tooltip with inline time picker ──
    const extraEl    = document.getElementById('tut-extra');
    const spotlight  = document.getElementById('tut-spotlight');
    const tooltip    = document.getElementById('tut-tooltip');
    extraEl.innerHTML = '';

    if (step.reminderStep) {
        spotlight.style.opacity = '0';
        tooltip.style.top  = '50%';
        tooltip.style.left = '50%';
        tooltip.style.transform = 'translate(-50%, -50%)';

        extraEl.innerHTML = `
            <div class="tut-reminder-row">
                <input type="time" id="tut-reminder-time" class="tut-time-input" value="17:00" />
                <button type="button" class="btn-primary tut-reminder-enable-btn" id="tut-reminder-enable">Enable</button>
            </div>
            <p id="tut-reminder-saved" style="display:none;font-size:12px;color:var(--green);margin-top:8px;text-align:center">Reminder saved!</p>`;

        document.getElementById('tut-reminder-enable').addEventListener('click', async () => {
            const timeVal = document.getElementById('tut-reminder-time').value || '17:00';
            const tz      = Intl.DateTimeFormat().resolvedOptions().timeZone;
            const btn     = document.getElementById('tut-reminder-enable');
            btn.disabled    = true;
            btn.textContent = 'Saving…';
            try {
                await db.collection('users').doc(currentUid).update({
                    reminder_enabled:  true,
                    reminder_time:     timeVal,
                    reminder_timezone: tz,
                });
                document.getElementById('tut-reminder-saved').style.display = 'block';
                btn.textContent = 'Saved!';
                // Sync the Settings card UI if it's already rendered
                const settingsTimeInput = document.getElementById('reminder-time');
                if (settingsTimeInput) settingsTimeInput.value = timeVal;
            } catch (err) {
                btn.disabled    = false;
                btn.textContent = 'Enable';
                console.error('Tutorial reminder save error:', err);
            }
        });

        if (onReady) onReady();
        return;
    }

    // Reset tooltip positioning for normal steps
    tooltip.style.top       = '';
    tooltip.style.left      = '';
    tooltip.style.transform = '';
    spotlight.style.opacity = '';

    // Locate target — prefer element that is actually on-screen (not off-screen via transform)
    const allTargets = document.querySelectorAll(step.selector);
    let target = null;
    for (const el of allTargets) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.right > 0 && r.left < window.innerWidth) {
            target = el; break;
        }
    }
    if (!target) target = allTargets[0];
    if (!target) { if (onReady) onReady(); return; }

    // If the target is inside a hidden tab section, make it visible first
    const parentSection = target.closest('section[id]');
    if (parentSection && parentSection.style.display === 'none') {
        const tabBtn = document.querySelector(`button[data-tab="${parentSection.id}"]`);
        if (tabBtn) tabBtn.click();
    }

    // For the first step, scroll to top so the kpi-grid isn't clipped by the header
    if (i === 0) window.scrollTo({ top: 0, behavior: 'instant' });

    // Position after layout settles (one frame is enough after display change)
    requestAnimationFrame(() => {
        positionSpotlight(target, step.padding || 8);
        if (onReady) onReady();
    });
}

// ── Wire up tutorial buttons directly (script runs at end of body, DOM ready)
document.getElementById('tut-next').addEventListener('click', () => {
    if (tutCurrentStep < TUT_STEPS.length - 1) {
        tutCurrentStep++;
        renderTutStep(tutCurrentStep);
    } else {
        endTutorial();
    }
});

document.getElementById('tut-skip').addEventListener('click', endTutorial);

document.getElementById('retake-tutorial-btn').addEventListener('click', () => {
    // Switch to Dashboard tab first, then start the tour
    const dashTab = document.querySelector('button[data-tab="dashboard"]');
    if (dashTab) dashTab.click();
    requestAnimationFrame(() => startTutorial(true));
});
