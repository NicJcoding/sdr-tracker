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
let currentUid     = null;
let logsUnsubscribe    = null;
let funnelChart        = null;
let activityChart      = null;
let journalUnsubscribe = null;
let journalEntries     = [];
let editingJournalId   = null;
let selectedTags       = [];
let customTagsList     = [];
let activeFilter       = 'all';
let userQuota          = { calls: 0, sals: 0, sqos: 0 };

initTheme();

// ── Helpers ───────────────────────────────────────────────────────────────────
function todayISO() {
    return new Date().toISOString().slice(0, 10);
}

function formatDate(iso) {
    const [y, m, d] = iso.split('-');
    return `${m}/${d}/${y}`;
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

    if (calls > 0    && calls    > bestCalls)    messages.push(`🔥 New personal best — ${calls} calls!`);
    if (connects > 0 && connects > bestConnects) messages.push(`🔥 New personal best — ${connects} connects!`);
    if (sals > 0     && sals     > bestSals)     messages.push(`🏆 New personal best — ${sals} SALs in a day!`);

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

    const checkbox  = document.getElementById('terms-checkbox');
    const ctaBtn    = document.getElementById('welcome-cta-btn');

    // Enable CTA only when terms are checked
    checkbox.addEventListener('change', () => {
        ctaBtn.disabled = !checkbox.checked;
    });

    // Start trial button
    ctaBtn.addEventListener('click', async () => {
        ctaBtn.disabled = true;
        ctaBtn.textContent = 'Getting started…';
        await db.collection('users').doc(currentUid).update({ onboarding_complete: true });
        document.getElementById('welcome-overlay').style.display = 'none';
    });

    // Terms modal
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

    // Privacy modal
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
            bannerMsg = 'Last day of your trial — keep everything you\'ve built';
        } else if (days <= 2) {
            bannerMsg = '2 days left — don\'t let your record disappear';
        } else if (days <= 3) {
            bannerMsg = '3 days left — build the habit before your trial ends';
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
            `You've built ${daysBuilt} day${daysBuilt === 1 ? '' : 's'} of your career record. Subscribe to keep full access — your data isn't going anywhere.`;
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
                body: JSON.stringify({})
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

function updateGreeting() {
    const hour = new Date().getHours();
    const period = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
    const email = auth.currentUser ? auth.currentUser.email : '';
    const rawName = email ? email.split('@')[0].split('.')[0] : '';
    const name = rawName ? rawName.charAt(0).toUpperCase() + rawName.slice(1) : '';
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
    updateGreeting();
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
    const avg  = v => (v / days).toFixed(1);

    const fmtMoney = n => n === 0 ? '$0' : n >= 1000000
        ? '$' + (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M'
        : n >= 1000 ? '$' + Math.round(n / 1000) + 'K'
        : '$' + n.toLocaleString();

    document.getElementById('stat-calls').textContent    = totals.calls;
    document.getElementById('stat-connects').textContent = totals.connects;
    document.getElementById('stat-emails').textContent   = totals.emails;
    document.getElementById('stat-linkedin').textContent = totals.linkedin;
    document.getElementById('stat-sals').textContent     = totals.sals;
    document.getElementById('stat-sqos').textContent     = totals.sqos;
    document.getElementById('stat-days').textContent     = filtered.length;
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
    const connectRate = totals.calls    > 0 ? ((totals.connects / totals.calls)    * 100).toFixed(1) + '%' : '—';
    const salRate     = totals.connects > 0 ? ((totals.sals     / totals.connects) * 100).toFixed(1) + '%' : '—';
    const sqoRate     = totals.sals     > 0 ? ((totals.sqos     / totals.sals)     * 100).toFixed(1) + '%' : '—';
    const totalTouches = totals.calls + totals.emails + totals.linkedin;

    document.getElementById('conv-connect-rate').textContent  = connectRate;
    document.getElementById('conv-sal-rate').textContent      = salRate;
    document.getElementById('conv-sqo-rate').textContent      = sqoRate;
    document.getElementById('conv-total-touches').textContent = totalTouches;

    // Update connect rate KPI card
    const connectRateKpi = totals.calls > 0 ? ((totals.connects / totals.calls) * 100).toFixed(1) + '%' : '—';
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
        const label   = pct >= 100 ? '🎉 Done!' : `${m.current} / ${m.target}`;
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
                            const pct = totals.calls > 0 ? ((val / totals.calls) * 100).toFixed(1) : 0;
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

// ── CSV Export ────────────────────────────────────────────────────────────────
function exportCSV() {
    if (logs.length === 0) { toast('No data to export.'); return; }
    const headers = ['Date','Calls','Connects','Emails','LinkedIn','SALs','SQOs','Pipeline Sourced','Deals Closed','Revenue Closed','Notes'];
    const rows = [...logs]
        .sort((a,b) => a.date.localeCompare(b.date))
        .map(l => [
            l.date,
            num(l.calls), num(l.connects), num(l.emails), num(l.linkedin),
            num(l.sals ?? l.meetings), num(l.sqos),
            num(l.pipelineCreated), num(l.dealsClosed), num(l.revenueClosed),
            (l.notes || '').replace(/"/g, '""')
        ].map((v,i) => i === 10 ? `"${v}"` : v).join(','));
    const csv  = [headers.join(','), ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = `sdr-tracker-${todayISO()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast('CSV downloaded!');
}

document.getElementById('export-csv-btn')?.addEventListener('click', exportCSV);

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

async function deleteLog(id) {
    if (!confirm('Delete this entry?')) return;
    try {
        await logsCollection().doc(id).delete();
        toast('Entry deleted.');
    } catch (err) {
        console.error('Delete error:', err);
        toast('Could not delete entry. Please try again.');
    }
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

    switchTab('log');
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
        cancelEdit();
    } catch (err) {
        console.error('Save error:', err);
        toast('Could not save entry. Please try again.');
    } finally {
        submitBtn.disabled    = false;
        submitBtn.textContent = editingId ? 'Update Activity' : 'Save Activity';
    }
});

document.getElementById('cancel-edit').addEventListener('click', cancelEdit);

// ── Delegated click handler for history table (replaces inline onclick) ───────
document.getElementById('history-body').addEventListener('click', e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const id = btn.dataset.id;
    if (btn.dataset.action === 'edit') startEdit(id);
    if (btn.dataset.action === 'delete-log') deleteLog(id);
});

// ── Clear All ─────────────────────────────────────────────────────────────────
document.getElementById('clear-all-btn').addEventListener('click', async () => {
    if (!confirm('Delete ALL activity logs? This cannot be undone.')) return;

    try {
        const batch = db.batch();
        const snap  = await logsCollection().get();
        snap.docs.forEach(doc => batch.delete(doc.ref));
        await batch.commit();
        toast('All data cleared.');
    } catch (err) {
        console.error('Clear all error:', err);
        toast('Could not clear data. Please try again.');
    }
});

// ── Tab Navigation ────────────────────────────────────────────────────────────
function switchTab(tabName) {
    document.querySelectorAll('.tab').forEach(t =>
        t.classList.toggle('active', t.dataset.tab === tabName));
    document.querySelectorAll('.view').forEach(v =>
        v.classList.toggle('active', v.id === tabName));
}

document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
        switchTab(tab.dataset.tab);
        if (tab.dataset.tab === 'report') updateReport();
    });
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

// Reset subscribe buttons when user returns from Stripe via browser back button.
// The browser restores the page from bfcache with buttons frozen in "Redirecting…" state.
window.addEventListener('pageshow', (e) => {
    if (e.persisted) {
        const btns = [
            document.getElementById('trial-subscribe-btn'),
            document.getElementById('paywall-subscribe-btn'),
            document.getElementById('settings-subscribe-btn'),
        ];
        btns.forEach(btn => {
            if (!btn) return;
            btn.disabled    = false;
            btn.textContent = btn.dataset.originalText || btn.textContent;
        });
    }
});

document.getElementById('paywall-signout-btn')?.addEventListener('click', signOut);

// ── Dismiss trial banner ──────────────────────────────────────────────────────
document.getElementById('trial-banner-dismiss')?.addEventListener('click', () => {
    sessionStorage.setItem('trial-banner-dismissed', 'true');
    document.getElementById('trial-banner').style.display = 'none';
});

// ── Sign out ──────────────────────────────────────────────────────────────────
document.getElementById('signout-btn').addEventListener('click', signOut);

// ── Settings ──────────────────────────────────────────────────────────────────

function populateSettings(user, userData) {
    document.getElementById('settings-email').value = user.email || '';

    // Load quota from user doc
    if (userData.quota) {
        userQuota = userData.quota;
        const q = userQuota;
        if (document.getElementById('quota-calls')) document.getElementById('quota-calls').value = q.calls || '';
        if (document.getElementById('quota-sals'))  document.getElementById('quota-sals').value  = q.sals  || '';
        if (document.getElementById('quota-sqos'))  document.getElementById('quota-sqos').value  = q.sqos  || '';
    }

    // Billing status
    const state = getAccessState(userData);
    const statusEl = document.getElementById('billing-status-display');
    const manageBillingBtn = document.getElementById('manage-billing-btn');
    const settingsSubscribeBtn = document.getElementById('settings-subscribe-btn');

    if (state === 'active') {
        statusEl.innerHTML = '<div class="plan-name">✅ Active Subscription</div><div class="plan-detail">$4.99/month — renews automatically</div>';
        manageBillingBtn.style.display = '';
        settingsSubscribeBtn.style.display = 'none';
    } else if (state === 'trial') {
        const days = trialDaysRemaining(userData);
        statusEl.innerHTML = `<div class="plan-name">🎉 Free Trial</div><div class="plan-detail">${days} day${days === 1 ? '' : 's'} remaining — then $4.99/month</div>`;
        if (userData.stripe_customer_id) {
            manageBillingBtn.style.display = '';
            settingsSubscribeBtn.style.display = 'none';
        } else {
            manageBillingBtn.style.display = 'none';
            settingsSubscribeBtn.style.display = '';
        }
    } else {
        statusEl.innerHTML = '<div class="plan-name">⚠️ Trial Expired</div><div class="plan-detail">Subscribe to continue using SDR Tracker</div>';
        manageBillingBtn.style.display = 'none';
        settingsSubscribeBtn.style.display = '';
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

document.getElementById('settings-subscribe-btn').addEventListener('click', function() {
    this.dataset.originalText = this.textContent;
    startCheckout(this);
});

// ── Quota save ────────────────────────────────────────────────────────────────
document.getElementById('save-quota-btn')?.addEventListener('click', async () => {
    const btn = document.getElementById('save-quota-btn');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    userQuota = {
        calls: num(document.getElementById('quota-calls').value),
        sals:  num(document.getElementById('quota-sals').value),
        sqos:  num(document.getElementById('quota-sqos').value),
    };
    try {
        await db.collection('users').doc(currentUid).update({ quota: userQuota });
        toast('Targets saved!');
        updateQuotaBars();
    } catch(err) {
        console.error('Quota save error:', err);
        toast('Could not save targets.');
    } finally {
        btn.disabled = false;
        btn.textContent = 'Save Targets';
    }
});

// ── Journal ───────────────────────────────────────────────────────────────────

function journalCollection() {
    return db.collection('users').doc(currentUid).collection('journal');
}

function subscribeToJournal() {
    if (journalUnsubscribe) journalUnsubscribe();
    journalUnsubscribe = journalCollection()
        .orderBy('created_at', 'desc')
        .onSnapshot(snap => {
            journalEntries = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
            renderJournalFeed();
        }, err => {
            console.error('Journal snapshot error:', err);
        });
}

function getTagPill(tag) {
    const presets = { win: '🏆 Win', loss: '😤 Loss', funny: '😂 Funny', upset: '😠 Upset' };
    if (presets[tag]) return `<span class="tag-pill tag-${tag}">${presets[tag]}</span>`;
    return `<span class="tag-pill tag-custom">#${escapeHtml(tag)}</span>`;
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

    feed.innerHTML = filtered.map(entry => {
        const tags    = entry.tags || [];
        const pills   = tags.map(getTagPill).join('');
        const border  = getEntryBorderClass(tags);
        const bodyHtml = escapeHtml(entry.body || '').replace(/\n/g, '<br>');
        return `
        <div class="journal-entry-card ${border}" data-id="${entry.id}">
            <div class="journal-entry-header">
                <div class="journal-entry-meta">
                    <span class="journal-entry-date">${formatDate(entry.date)}</span>
                    ${entry.title ? `<div class="journal-entry-title">${escapeHtml(entry.title)}</div>` : ''}
                </div>
                <div class="journal-entry-actions">
                    <button class="btn-icon-label" data-action="edit-journal" data-id="${escapeHtml(entry.id)}">✏️ Edit</button>
                    <button class="btn-icon-label delete" data-action="delete-journal" data-id="${escapeHtml(entry.id)}">🗑️ Delete</button>
                </div>
            </div>
            ${getDayStats(entry.date)}
            <div class="journal-entry-body">${bodyHtml}</div>
            ${pills ? `<div class="journal-entry-footer"><div class="journal-entry-tags">${pills}</div></div>` : ''}
        </div>`;
    }).join('');
}

// ── Journal form helpers ───────────────────────────────────────────────────────

function openJournalForm(date) {
    editingJournalId = null;
    selectedTags     = [];
    customTagsList   = [];

    document.getElementById('journal-date').value  = date || todayISO();
    document.getElementById('journal-title').value = '';
    document.getElementById('journal-body').value  = '';
    document.getElementById('journal-custom-tag').value = '';
    document.getElementById('custom-tags-list').innerHTML = '';
    document.getElementById('journal-submit-btn').textContent = 'Save Entry';

    // Reset preset toggle buttons
    document.querySelectorAll('#journal-tag-picker .tag-preset').forEach(btn => {
        btn.classList.remove('active');
    });

    document.getElementById('journal-form-card').style.display = '';
    document.getElementById('journal-form-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function closeJournalForm() {
    document.getElementById('journal-form-card').style.display = 'none';
    editingJournalId = null;
    selectedTags     = [];
    customTagsList   = [];
}

function startEditJournal(id) {
    const entry = journalEntries.find(e => e.id === id);
    if (!entry) return;

    editingJournalId = id;
    selectedTags   = [...(entry.tags || [])];
    customTagsList = selectedTags.filter(t => !['win','loss','funny','upset'].includes(t));

    document.getElementById('journal-date').value  = entry.date  || todayISO();
    document.getElementById('journal-title').value = entry.title || '';
    document.getElementById('journal-body').value  = entry.body  || '';
    document.getElementById('journal-custom-tag').value = '';
    document.getElementById('journal-submit-btn').textContent = 'Update Entry';

    // Reflect selected presets
    document.querySelectorAll('#journal-tag-picker .tag-preset').forEach(btn => {
        btn.classList.toggle('active', selectedTags.includes(btn.dataset.tag));
    });

    // Render custom tags
    renderCustomTagsList();

    document.getElementById('journal-form-card').style.display = '';
    document.getElementById('journal-form-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderCustomTagsList() {
    const el = document.getElementById('custom-tags-list');
    el.innerHTML = customTagsList.map(tag => `
        <span class="tag-pill tag-custom">
            #${escapeHtml(tag)}
            <button type="button" class="tag-remove" data-tag="${escapeHtml(tag)}">×</button>
        </span>`).join('');

    el.querySelectorAll('.tag-remove').forEach(btn => {
        btn.addEventListener('click', () => {
            const t = btn.dataset.tag;
            customTagsList = customTagsList.filter(x => x !== t);
            selectedTags   = selectedTags.filter(x => x !== t);
            renderCustomTagsList();
        });
    });
}

// Preset tag toggle
document.querySelectorAll('#journal-tag-picker .tag-preset').forEach(btn => {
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

// Add custom tag
document.getElementById('add-custom-tag-btn').addEventListener('click', () => {
    const input = document.getElementById('journal-custom-tag');
    const raw   = input.value.trim().toLowerCase().replace(/\s+/g, '-');
    if (!raw) return;
    if (selectedTags.includes(raw)) { input.value = ''; return; }
    customTagsList.push(raw);
    selectedTags.push(raw);
    input.value = '';
    renderCustomTagsList();
});

document.getElementById('journal-custom-tag').addEventListener('keydown', e => {
    if (e.key === 'Enter') {
        e.preventDefault();
        document.getElementById('add-custom-tag-btn').click();
    }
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
                created_at: firebase.firestore.FieldValue.serverTimestamp()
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
    const id = btn.dataset.id;
    if (btn.dataset.action === 'edit-journal') startEditJournal(id);
    if (btn.dataset.action === 'delete-journal') deleteJournalEntry(id);
});

// New Entry / Cancel buttons
document.getElementById('new-entry-btn').addEventListener('click', () => openJournalForm());
document.getElementById('journal-cancel-btn').addEventListener('click', closeJournalForm);
document.getElementById('journal-first-entry-btn').addEventListener('click', () => openJournalForm());

// Tag filter bar
document.querySelectorAll('.filter-tag').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.filter-tag').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        activeFilter = btn.dataset.filter;
        renderJournalFeed();
    });
});

// ── Quick Log Wizard ───────────────────────────────────────────────────────────
(function () {
    const SLIDES = ['ql-slide-0', 'ql-slide-1', 'ql-slide-2', 'ql-slide-3', 'ql-slide-4', 'ql-slide-5'];
    const INPUTS = ['ql-calls', 'ql-connects', 'ql-sals', 'ql-sqos'];
    const DOTS   = document.querySelectorAll('.ql-dot');
    let current  = 0;
    let goingBack = false;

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
            "The scoreboard doesn't lie — keep going.",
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
            } else {
                await db.collection('users').doc(currentUid).collection('logs').add(data);
            }
            toast("Today's activity saved!");
        } catch (err) {
            console.error('Quick log save error:', err);
            toast('Could not save. Please try again.');
        }
    }

    document.getElementById('quick-log-btn').addEventListener('click', openQuickLog);
    document.getElementById('quicklog-close').addEventListener('click', closeQuickLog);

    document.getElementById('ql-next').addEventListener('click', () => {
        if (current === 5) { closeQuickLog(); return; }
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

// Quick note tag picker toggle
document.querySelectorAll('#qn-tag-picker .tag-preset').forEach(btn => {
    btn.addEventListener('click', () => btn.classList.toggle('active'));
});

document.getElementById('quick-note-btn').addEventListener('click', () => {
    document.getElementById('qn-title').value = '';
    document.getElementById('qn-body').value  = '';
    // Reset QN tag picker
    document.querySelectorAll('#qn-tag-picker .tag-preset').forEach(b => b.classList.remove('active'));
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
    const btn  = document.getElementById('save-quick-note');
    const body = document.getElementById('qn-body').value.trim();

    if (!body) { toast('Write something first!'); return; }

    btn.disabled    = true;
    btn.textContent = 'Saving…';

    try {
        const qnTags = [];
        document.querySelectorAll('#qn-tag-picker .tag-preset.active').forEach(b => qnTags.push(b.dataset.tag));
        await journalCollection().add({
            date:       todayISO(),
            title:      document.getElementById('qn-title').value.trim(),
            body:       body,
            tags:       qnTags,
            created_at: firebase.firestore.FieldValue.serverTimestamp()
        });
        document.getElementById('quick-note-modal').style.display = 'none';
        toast('Note saved!');
    } catch (err) {
        console.error('Quick note error:', err);
        toast('Could not save note. Please try again.');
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

    // Ensure the user doc exists (handles users who signed up before this
    // version was deployed, or edge cases where the doc was never written)
    let userData = await getUserDoc(currentUid);
    if (!userData) {
        await createUserDoc(currentUid, user.email);
        userData = await getUserDoc(currentUid);
    }

    // Apply trial/paywall UI
    applyAccessUI(userData);

    // Populate settings panel
    populateSettings(user, userData);

    // Listen for real-time changes to the user doc (e.g. webhook updates status)
    db.collection('users').doc(currentUid).onSnapshot(snap => {
        if (snap.exists) {
            applyAccessUI(snap.data());
            populateSettings(user, snap.data());
        }
    });

    // Subscribe to logs and journal
    subscribeToLogs();
    subscribeToJournal();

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
    const bestRow = document.querySelector('.report-best-row');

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
        ? '$' + (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M'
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
    } else {
        rptDeals   = parseInt(document.getElementById('revenue-deals').value)  || 0;
        rptRevenue = parseFloat(document.getElementById('revenue-amount').value.replace(/[^0-9.]/g, '')) || 0;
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

    const pct = (a, b) => b > 0 ? ((a / b) * 100).toFixed(1) + '%' : '—';

    // ── MANUAL MODE ──────────────────────────────────────────────────────────
    if (reportMode === 'manual') {
        const mn = v => Math.max(0, parseInt(document.getElementById(v).value) || 0);
        const totals = {
            calls:    mn('manual-calls'),
            connects: mn('manual-connects'),
            sals:     mn('manual-sals'),
            sqos:     mn('manual-sqos'),
        };
        const days   = Math.max(1, parseInt(document.getElementById('manual-days').value) || 1);
        const period = document.getElementById('manual-period').value.trim();
        const avg    = v => (v / days).toFixed(1);

        empty.style.display   = 'none';
        preview.style.display = 'block';
        if (bestRow) bestRow.style.display = 'none'; // best-day stats don't apply to manual

        document.getElementById('rpt-date-range').textContent = period || 'Custom Period';
        document.getElementById('rpt-calls').textContent      = totals.calls;
        document.getElementById('rpt-connects').textContent   = totals.connects;
        document.getElementById('rpt-sals').textContent       = totals.sals;
        document.getElementById('rpt-sqos').textContent       = totals.sqos;
        document.getElementById('rpt-days').textContent       = days;

        document.getElementById('rpt-connect-rate').textContent = pct(totals.connects, totals.calls);
        document.getElementById('rpt-sal-rate').textContent     = pct(totals.sals, totals.connects);
        document.getElementById('rpt-sqo-rate').textContent     = pct(totals.sqos, totals.sals);

        document.getElementById('rpt-avg-calls').textContent    = avg(totals.calls);
        document.getElementById('rpt-avg-connects').textContent = avg(totals.connects);
        document.getElementById('rpt-avg-sals').textContent     = avg(totals.sals);
        document.getElementById('rpt-avg-sqos').textContent     = avg(totals.sqos);
        return;
    }

    // ── LOGS MODE ─────────────────────────────────────────────────────────────
    if (bestRow) bestRow.style.display = '';
    const filtered = getReportLogs();

    if (filtered.length === 0) {
        empty.style.display   = 'block';
        preview.style.display = 'none';
        return;
    }
    empty.style.display   = 'none';
    preview.style.display = 'block';

    const totals = { calls: 0, connects: 0, sals: 0, sqos: 0 };
    let bestCalls = 0, bestConnects = 0, bestSals = 0;

    filtered.forEach(l => {
        const c = num(l.calls), cn = num(l.connects), s = num(l.sals ?? l.meetings), sq = num(l.sqos);
        totals.calls    += c;
        totals.connects += cn;
        totals.sals     += s;
        totals.sqos     += sq;
        if (c  > bestCalls)    bestCalls    = c;
        if (cn > bestConnects) bestConnects = cn;
        if (s  > bestSals)     bestSals     = s;
    });

    const days = filtered.length || 1;
    const avg  = v => (v / days).toFixed(1);

    // Date range label
    const sorted = [...filtered].sort((a, b) => a.date.localeCompare(b.date));
    const from = sorted[0]?.date;
    const to   = sorted[sorted.length - 1]?.date;
    const fmt  = iso => { const [y,m,d] = iso.split('-'); return `${m}/${d}/${y}`; };
    document.getElementById('rpt-date-range').textContent = from === to ? fmt(from) : `${fmt(from)} — ${fmt(to)}`;

    document.getElementById('rpt-calls').textContent    = totals.calls;
    document.getElementById('rpt-connects').textContent = totals.connects;
    document.getElementById('rpt-sals').textContent     = totals.sals;
    document.getElementById('rpt-sqos').textContent     = totals.sqos;
    document.getElementById('rpt-days').textContent     = filtered.length;

    document.getElementById('rpt-connect-rate').textContent = pct(totals.connects, totals.calls);
    document.getElementById('rpt-sal-rate').textContent     = pct(totals.sals, totals.connects);
    document.getElementById('rpt-sqo-rate').textContent     = pct(totals.sqos, totals.sals);

    document.getElementById('rpt-avg-calls').textContent    = avg(totals.calls);
    document.getElementById('rpt-avg-connects').textContent = avg(totals.connects);
    document.getElementById('rpt-avg-sals').textContent     = avg(totals.sals);
    document.getElementById('rpt-avg-sqos').textContent     = avg(totals.sqos);

    document.getElementById('rpt-best-calls').textContent    = bestCalls;
    document.getElementById('rpt-best-connects').textContent = bestConnects;
    document.getElementById('rpt-best-sals').textContent     = bestSals;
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
        updateReport();
    });
});

// Live update as name/title is typed
document.getElementById('report-name').addEventListener('input', updateReport);
document.getElementById('report-title').addEventListener('input', updateReport);

// Live update manual inputs
['manual-calls','manual-connects','manual-sals','manual-sqos','manual-days','manual-period'].forEach(id => {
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

// Print / PDF
document.getElementById('report-print-btn').addEventListener('click', () => {
    updateReport();
    setTimeout(() => window.print(), 100);
});

// ── Daily Reminder Notifications ──────────────────────────────────────────────
(function initReminder() {
    const enableBtn  = document.getElementById('enable-reminder-btn');
    const disableBtn = document.getElementById('disable-reminder-btn');
    const statusEl   = document.getElementById('reminder-status');
    const timeInput  = document.getElementById('reminder-time');

    if (!enableBtn) return;

    function updateReminderUI() {
        const saved = localStorage.getItem('sdr-reminder-time');
        if (saved && Notification.permission === 'granted') {
            statusEl.style.display  = 'block';
            statusEl.textContent    = `✅ Reminder set for ${formatReminderTime(saved)} every weekday`;
            disableBtn.style.display = '';
            enableBtn.style.display  = 'none';
            timeInput.value          = saved;
        } else {
            statusEl.style.display   = 'none';
            disableBtn.style.display = 'none';
            enableBtn.style.display  = '';
        }
    }

    function formatReminderTime(t) {
        const [h, m] = t.split(':').map(Number);
        const ampm = h >= 12 ? 'PM' : 'AM';
        const h12  = h % 12 || 12;
        return `${h12}:${String(m).padStart(2,'0')} ${ampm}`;
    }

    enableBtn.addEventListener('click', async () => {
        if (!('Notification' in window)) {
            toast('Your browser does not support notifications.');
            return;
        }
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
            toast('Notification permission denied. Enable it in your browser settings.');
            return;
        }
        const time = timeInput.value || '17:00';
        localStorage.setItem('sdr-reminder-time', time);
        scheduleReminder(time);
        updateReminderUI();
        toast(`Reminder set for ${formatReminderTime(time)}!`);
    });

    disableBtn.addEventListener('click', () => {
        localStorage.removeItem('sdr-reminder-time');
        if (window._reminderTimeout) clearTimeout(window._reminderTimeout);
        updateReminderUI();
        toast('Reminder disabled.');
    });

    function scheduleReminder(timeStr) {
        if (window._reminderTimeout) clearTimeout(window._reminderTimeout);

        function fireNext() {
            const now    = new Date();
            const [h, m] = timeStr.split(':').map(Number);
            const next   = new Date();
            next.setHours(h, m, 0, 0);
            if (next <= now) next.setDate(next.getDate() + 1);

            // Skip weekends
            while (next.getDay() === 0 || next.getDay() === 6) {
                next.setDate(next.getDate() + 1);
            }

            const ms = next - now;
            window._reminderTimeout = setTimeout(() => {
                // Check if today already logged
                const todayLogged = logs.some(l => l.date === todayISO());
                if (!todayLogged) {
                    new Notification('SDR Tracker', {
                        body: "Don't forget to log today's activity. Keep your streak going! 🔥",
                        icon: '/favicon.svg',
                    });
                }
                fireNext(); // schedule next day
            }, ms);
        }
        fireNext();
    }

    // Auto-restore on page load
    const savedTime = localStorage.getItem('sdr-reminder-time');
    if (savedTime && Notification.permission === 'granted') {
        scheduleReminder(savedTime);
    }

    updateReminderUI();
})();
