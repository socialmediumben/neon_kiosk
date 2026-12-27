/**
 * Pure date, check-in classification, and retention bucket logic
 * for the Attendance Reports & Member Retention Funnel.
 */

const DEFAULT_TIMEZONE = 'America/Los_Angeles';

/**
 * Returns today's calendar date string (YYYY-MM-DD) in the makerspace's local timezone.
 */
function getLocalDateString(date = new Date(), timeZone = DEFAULT_TIMEZONE) {
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).formatToParts(date);
        const year = parts.find(p => p.type === 'year')?.value;
        const month = parts.find(p => p.type === 'month')?.value;
        const day = parts.find(p => p.type === 'day')?.value;
        if (year && month && day) {
            return `${year}-${month}-${day}`;
        }
    } catch (_) {}
    return date.toISOString().slice(0, 10);
}

/**
 * Parses YYYY-MM-DD, MM/DD/YYYY, MM-DD-YY, or ISO timestamps into canonical YYYY-MM-DD.
 */
function parseFlexibleDateToISO(raw) {
    if (!raw) return null;
    const str = String(raw).trim();
    if (!str) return null;

    // YYYY-MM-DD (optionally followed by T...)
    const isoMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (isoMatch) {
        const y = isoMatch[1];
        const m = isoMatch[2].padStart(2, '0');
        const d = isoMatch[3].padStart(2, '0');
        if (isValidYMD(Number(y), Number(m), Number(d))) {
            return `${y}-${m}-${d}`;
        }
    }

    // MM/DD/YYYY (Neon One standard Date custom field format)
    const slashMatch = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (slashMatch) {
        const m = slashMatch[1].padStart(2, '0');
        const d = slashMatch[2].padStart(2, '0');
        const y = slashMatch[3];
        if (isValidYMD(Number(y), Number(m), Number(d))) {
            return `${y}-${m}-${d}`;
        }
    }

    // MM-DD-YY
    const shortMatch = str.match(/^(\d{1,2})-(\d{1,2})-(\d{2})$/);
    if (shortMatch) {
        const m = shortMatch[1].padStart(2, '0');
        const d = shortMatch[2].padStart(2, '0');
        const y = Number(shortMatch[3]) >= 70 ? `19${shortMatch[3]}` : `20${shortMatch[3]}`;
        if (isValidYMD(Number(y), Number(m), Number(d))) {
            return `${y}-${m}-${d}`;
        }
    }

    // Fallback JS Date parse
    const parsed = new Date(str);
    if (!isNaN(parsed.getTime())) {
        return getLocalDateString(parsed);
    }

    return null;
}

function isValidYMD(year, month, day) {
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
    if (month < 1 || month > 12 || day < 1 || day > 31) return false;
    const dt = new Date(Date.UTC(year, month - 1, day));
    return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

/**
 * Formats canonical YYYY-MM-DD to Neon One's Date custom field format (MM/DD/YYYY).
 */
function formatISOToNeonDate(isoDate) {
    const clean = parseFlexibleDateToISO(isoDate);
    if (!clean) return '';
    const [y, m, d] = clean.split('-');
    return `${m}/${d}/${y}`;
}

/**
 * Formats canonical YYYY-MM-DD to display MM-DD-YY.
 */
function formatISOToMMDDYY(isoDate) {
    const clean = parseFlexibleDateToISO(isoDate);
    if (!clean) return '';
    const [y, m, d] = clean.split('-');
    return `${m}-${d}-${y.slice(-2)}`;
}

/**
 * Adds integer days to a YYYY-MM-DD date string using pure UTC calendar math.
 */
function addDaysToISO(isoDate, days) {
    const clean = parseFlexibleDateToISO(isoDate);
    if (!clean) return null;
    const [y, m, d] = clean.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + Number(days || 0)));
    const yy = dt.getUTCFullYear();
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    return `${yy}-${mm}-${dd}`;
}

/**
 * Computes exact integer calendar days from olderISO to newerISO (newerISO - olderISO).
 */
function diffDaysISO(olderISO, newerISO) {
    const a = parseFlexibleDateToISO(olderISO);
    const b = parseFlexibleDateToISO(newerISO);
    if (!a || !b) return null;
    const [ay, am, ad] = a.split('-').map(Number);
    const [by, bm, bd] = b.split('-').map(Number);
    const msA = Date.UTC(ay, am - 1, ad);
    const msB = Date.UTC(by, bm - 1, bd);
    return Math.round((msB - msA) / 86400000);
}

/**
 * Determines whether a Neon activity counts as a Space or Club Check-In.
 * Ignores Store Self-Checkout, Retention Outreach, and non-check-in staff activities.
 */
function classifyCheckInActivity(activity) {
    const subjectRaw = String(activity['Activity Subject'] || activity.subject || '').trim();
    const methodRaw = String(
        activity['Activity Solicitation Method'] ||
        activity['Activity Type'] ||
        activity.activityType ||
        ''
    ).trim();

    const subjLower = subjectRaw.toLowerCase();
    const methodLower = methodRaw.toLowerCase();

    if (!subjLower && !methodLower) {
        return { isCheckIn: false, kind: null, label: '' };
    }
    if (
        subjLower.includes('store self-checkout') ||
        subjLower.startsWith('retention outreach') ||
        subjLower.startsWith('app feedback') ||
        subjLower.startsWith('funnel stage change') ||
        subjLower.startsWith('sm invoice')
    ) {
        return { isCheckIn: false, kind: null, label: '' };
    }

    if (subjLower === 'check-in') {
        return { isCheckIn: true, kind: 'space', label: 'Space Check-In' };
    }

    if (subjLower.includes('club check-in') || methodLower.includes('club check-in')) {
        return { isCheckIn: true, kind: 'club', label: subjectRaw || 'Club Check-In' };
    }

    if (subjLower.includes('check-in') || methodLower === 'check-in') {
        const isClub = subjLower.includes('club');
        return {
            isCheckIn: true,
            kind: isClub ? 'club' : 'space',
            label: subjectRaw || (isClub ? 'Club Check-In' : 'Space Check-In')
        };
    }

    return { isCheckIn: false, kind: null, label: '' };
}

/**
 * Determines whether a Neon activity is a Retention Outreach attempt.
 */
function isRetentionOutreachActivity(activity) {
    const subjectRaw = String(activity['Activity Subject'] || activity.subject || '').trim();
    return subjectRaw.toLowerCase().startsWith('retention outreach:');
}

/**
 * Determines whether a Neon activity is an automated/custom app-generated activity
 * (Store purchases, Volunteer hours logger, Tool certification logs, etc.)
 * that should be excluded from "Recent Staff Activities".
 */
function isAppGeneratedActivity(activity) {
    const subjectRaw = String(activity['Activity Subject'] || activity.subject || '').trim().toLowerCase();
    if (!subjectRaw) return false;
    return (
        subjectRaw.includes('store self-checkout') ||
        subjectRaw.startsWith('volunteer service:') ||
        subjectRaw.startsWith('tool certification approved:') ||
        subjectRaw.startsWith('certification request:') ||
        subjectRaw.startsWith('buddy bubble') ||
        subjectRaw.startsWith('app feedback') ||
        subjectRaw.startsWith('funnel stage change') ||
        subjectRaw.startsWith('sm invoice')
    );
}

/**
 * Determines whether a Neon activity is a general human/staff activity
 * (excluding Check-Ins, Retention Outreach logs, and custom app-generated activities).
 */
function isGeneralStaffActivity(activity) {
    const subjectRaw = String(activity['Activity Subject'] || activity.subject || '').trim();
    if (!subjectRaw) return false;
    if (classifyCheckInActivity(activity).isCheckIn) return false;
    if (isRetentionOutreachActivity(activity)) return false;
    if (isAppGeneratedActivity(activity)) return false;
    return true;
}

/**
 * Normalizes custom field values for Verified, Funnel Stage, and Lead Status.
 */
function normalizeVerified(raw) {
    const clean = String(raw || '').trim().toLowerCase();
    if (clean === 'known') return 'Known';
    if (clean === 'unknown') return 'Unknown';
    return '';
}

function normalizeFunnelStage(raw) {
    const clean = String(raw || '').trim().toLowerCase();
    const map = {
        'nope': 'Nope',
        'lead': 'Lead',
        'special interests': 'Special Interests',
        'participant': 'Participant',
        'active': 'Active',
        'leader': 'Leader'
    };
    return map[clean] || '';
}

function normalizeLeadStatus(raw) {
    const clean = String(raw || '').trim().toLowerCase();
    if (clean === 'hot') return 'Hot';
    if (clean === 'cold') return 'Cold';
    return '';
}

function normalizeMinorStatus(raw) {
    const clean = String(raw || '').trim().toLowerCase();
    if (clean === 'yes' || clean === 'true' || clean === '1') return 'Yes';
    if (clean === 'no' || clean === 'false' || clean === '0') return 'No';
    if (clean === 'unknown') return 'Unknown';
    return '';
}

/**
 * Default Cold cooldown days for a given report bucket/source.
 */
function getRecommendedCooldownDays(bucketOrSource) {
    const key = String(bucketOrSource || '').trim().toLowerCase();
    if (key === 'lmbnt') return 30;
    if (key === 'lqbnt') return 90;
    if (key === 'atbnty') return 365;
    return 30;
}

/**
 * Computes retention queue assignment and derived outreach metrics for a participant.
 *
 * Rules (locked-in from finalized plan):
 * - Funnel Stage = "Nope" => 'nope' (permanently excluded from all retention queues)
 * - Lead Status = "Hot" => 'hot' (Priority 0, regardless of check-in dates)
 * - Lead Status = "Cold" with active cooldown (today < outreachCooldownUntil, or blank cooldown date) => 'snoozed'
 *   If cooldown has expired (today >= outreachCooldownUntil), falls through to rolling check-in windows!
 * - Rolling check-in windows:
 *   - LMBNT: 0 check-ins in 0–30d, >= 1 check-in in 31–60d
 *   - LQBNT: 0 check-ins in 0–90d, >= 1 check-in in 91–180d
 *   - ATBNTY: 0 check-ins in 0–365d, >= 1 check-in in 366+d
 *   - Breathing room (61–90d, 181–365d) & recent (0–30d) & 0 check-ins => 'active'
 */
function computeRetentionMetrics(input, todayISO = getLocalDateString()) {
    const funnelStage = normalizeFunnelStage(input.funnelStage);
    const leadStatus = normalizeLeadStatus(input.leadStatus);
    const cooldownISO = parseFlexibleDateToISO(input.outreachCooldownUntil);

    const checkIns = Array.isArray(input.checkIns) ? input.checkIns : [];
    const normalizedDates = checkIns
        .map(c => (typeof c === 'string' ? parseFlexibleDateToISO(c) : parseFlexibleDateToISO(c?.date)))
        .filter(Boolean);

    let count0to30 = 0;
    let count31to60 = 0;
    let count0to90 = 0;
    let count91to180 = 0;
    let count0to365 = 0;
    let count366Plus = 0;
    let daysSinceLastCheckIn = null;
    let lastCheckInDate = null;
    let daysSinceFirstCheckIn = null;
    let firstCheckInDate = null;

    for (const d of normalizedDates) {
        const diff = diffDaysISO(d, todayISO);
        if (diff === null) continue;
        const clamped = diff < 0 ? 0 : diff;

        if (lastCheckInDate === null || d > lastCheckInDate) {
            lastCheckInDate = d;
            daysSinceLastCheckIn = clamped;
        } else if (d === lastCheckInDate && (daysSinceLastCheckIn === null || clamped < daysSinceLastCheckIn)) {
            daysSinceLastCheckIn = clamped;
        }

        if (firstCheckInDate === null || d < firstCheckInDate) {
            firstCheckInDate = d;
            daysSinceFirstCheckIn = clamped;
        } else if (d === firstCheckInDate && (daysSinceFirstCheckIn === null || clamped > daysSinceFirstCheckIn)) {
            daysSinceFirstCheckIn = clamped;
        }

        if (clamped <= 30) count0to30++;
        if (clamped >= 31 && clamped <= 60) count31to60++;
        if (clamped <= 90) count0to90++;
        if (clamped >= 91 && clamped <= 180) count91to180++;
        if (clamped <= 365) count0to365++;
        if (clamped >= 366) count366Plus++;
    }

    const lastOutreachDate = parseFlexibleDateToISO(input.lastOutreachDate);
    const daysSinceLastOutreach = lastOutreachDate ? Math.max(0, diffDaysISO(lastOutreachDate, todayISO) ?? 0) : null;

    // Hot lead returned if their most recent check-in occurred strictly after their last outreach date
    const returnedSinceOutreach = Boolean(
        lastCheckInDate &&
        lastOutreachDate &&
        lastCheckInDate > lastOutreachDate
    );

    const needsFollowUp = Boolean(
        leadStatus === 'Hot' &&
        !returnedSinceOutreach &&
        daysSinceLastOutreach !== null &&
        daysSinceLastOutreach >= 14
    );

    // Cooldown state for Cold leads
    let cooldownActive = false;
    let cooldownExpired = false;
    if (leadStatus === 'Cold') {
        if (!cooldownISO) {
            // Manually marked Cold in Neon without an expiry date: treat as snoozed so we don't over-message
            cooldownActive = true;
        } else if (todayISO < cooldownISO) {
            cooldownActive = true;
        } else {
            cooldownExpired = true;
        }
    }

    // Determine natural rolling check-in bucket (useful even for Snoozed/Hot context)
    let rollingBucket = 'active';
    if (daysSinceFirstCheckIn !== null && daysSinceFirstCheckIn <= 30) {
        rollingBucket = 'new';
    } else if (count0to30 === 0 && count31to60 >= 1) {
        rollingBucket = 'lmbnt';
    } else if (count0to90 === 0 && count91to180 >= 1) {
        rollingBucket = 'lqbnt';
    } else if (count0to365 === 0 && count366Plus >= 1) {
        rollingBucket = 'atbnty';
    }

    // Final bucket priority: Nope > Hot > Active Cold Cooldown > New / Rolling Window > Active
    let bucket = 'active';
    if (funnelStage === 'Nope') {
        bucket = 'nope';
    } else if (leadStatus === 'Hot') {
        bucket = 'hot';
    } else if (cooldownActive) {
        bucket = 'snoozed';
    } else {
        bucket = rollingBucket;
    }

    const recommendedCooldownDays = getRecommendedCooldownDays(
        bucket === 'lmbnt' || bucket === 'lqbnt' || bucket === 'atbnty' ? bucket : rollingBucket
    );

    return {
        bucket,
        rollingBucket,
        daysSinceLastCheckIn,
        lastCheckInDate,
        daysSinceFirstCheckIn,
        firstCheckInDate,
        daysSinceLastOutreach,
        lastOutreachDate,
        returnedSinceOutreach,
        needsFollowUp,
        cooldownActive,
        cooldownExpired,
        outreachCooldownUntil: cooldownISO,
        recommendedCooldownDays,
        windowCounts: {
            days0to30: count0to30,
            days31to60: count31to60,
            days0to90: count0to90,
            days91to180: count91to180,
            days0to365: count0to365,
            days366Plus: count366Plus
        }
    };
}

module.exports = {
    DEFAULT_TIMEZONE,
    getLocalDateString,
    parseFlexibleDateToISO,
    formatISOToNeonDate,
    formatISOToMMDDYY,
    addDaysToISO,
    diffDaysISO,
    classifyCheckInActivity,
    isRetentionOutreachActivity,
    isAppGeneratedActivity,
    isGeneralStaffActivity,
    normalizeVerified,
    normalizeFunnelStage,
    normalizeLeadStatus,
    normalizeMinorStatus,
    getRecommendedCooldownDays,
    computeRetentionMetrics
};
