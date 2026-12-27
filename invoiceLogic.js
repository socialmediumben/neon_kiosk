/**
 * Pure invoice calculation, date math, token security, and Neon CRM Activity
 * serialization/parsing helpers for Social Medium Staff Invoices.
 */

const crypto = require('crypto');
const { parseFlexibleDateToISO, addDaysToISO } = require('./retentionLogic');

const INVOICE_META_MARKER = '---SM-INVOICE-JSON---';
const INVOICE_META_END = '---END-SM-INVOICE-JSON---';

const VALID_INVOICE_STATUSES = new Set(['unpaid', 'paid', 'void']);

function normalizeInvoiceStatus(raw) {
    const clean = String(raw || '').trim().toLowerCase();
    if (VALID_INVOICE_STATUSES.has(clean)) return clean;
    if (clean === 'completed' || clean === 'succeeded') return 'paid';
    if (clean === 'cancelled' || clean === 'canceled' || clean === 'voided') return 'void';
    return 'unpaid';
}

function generatePublicToken() {
    return crypto.randomBytes(16).toString('hex');
}

function verifyPublicToken(expected, provided) {
    const a = String(expected || '').trim();
    const b = String(provided || '').trim();
    if (!a || !b) return false;
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Adds integer calendar months to a YYYY-MM-DD date string using UTC math,
 * clamping month-end overflow (e.g. Jan 31 + 1 month -> Feb 28/29).
 */
function addMonthsToISO(startISO, months) {
    const clean = parseFlexibleDateToISO(startISO);
    const mInt = parseInt(months, 10);
    if (!clean || !Number.isFinite(mInt)) return null;

    const [y, m, d] = clean.split('-').map(Number);
    const totalMonthIndex = (y * 12 + (m - 1)) + mInt;
    const targetYear = Math.floor(totalMonthIndex / 12);
    const targetMonthZero = ((totalMonthIndex % 12) + 12) % 12;

    // Last day of targetMonthZero (day 0 of next month)
    const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonthZero + 1, 0)).getUTCDate();
    const clampedDay = Math.min(d, lastDayOfTargetMonth);

    const yy = String(targetYear).padStart(4, '0');
    const mm = String(targetMonthZero + 1).padStart(2, '0');
    const dd = String(clampedDay).padStart(2, '0');
    return `${yy}-${mm}-${dd}`;
}

/**
 * Computes Neon CRM's inclusive membership coverage end date for N months:
 * addMonthsToISO(startISO, months) minus 1 calendar day.
 * Matches Neon CRM POST /v2/memberships/calculateDates (e.g. 2026-12-27 + 4 mos -> 2027-04-26).
 */
function computeCoverageEndDate(startISO, months) {
    const mInt = parseInt(months, 10);
    if (!Number.isFinite(mInt) || mInt < 1) return null;
    const nextCycleStart = addMonthsToISO(startISO, mInt);
    if (!nextCycleStart) return null;
    return addDaysToISO(nextCycleStart, -1);
}

/**
 * Computes exact integer-cent invoice totals.
 */
function computeInvoiceTotals({ unitPriceCents, months, discountCents = 0 }) {
    const safeMonths = Math.max(1, Math.min(36, Math.round(Number(months) || 1)));
    const safeUnit = Math.max(0, Math.round(Number(unitPriceCents) || 0));
    const subtotalCents = safeUnit * safeMonths;
    const safeDiscount = Math.min(subtotalCents, Math.max(0, Math.round(Number(discountCents) || 0)));
    const totalCents = subtotalCents - safeDiscount;
    return {
        months: safeMonths,
        unitPriceCents: safeUnit,
        subtotalCents,
        discountCents: safeDiscount,
        totalCents
    };
}

function formatCentsUsd(cents) {
    const safe = Math.round(Number(cents) || 0);
    return `$${(safe / 100).toFixed(2)}`;
}

function formatInvoiceNumber(activityId, createdAtIso) {
    const yearMatch = String(createdAtIso || '').match(/^(\d{4})/);
    const year = yearMatch ? yearMatch[1] : String(new Date().getFullYear());
    const cleanId = String(activityId || '').replace(/[^a-zA-Z0-9]/g, '');
    const padded = /^\d+$/.test(cleanId) ? cleanId.padStart(4, '0') : (cleanId.slice(-6) || '0000');
    return `SM-${year}-${padded}`;
}

function buildInvoiceSubject(invoice) {
    const statusTag = normalizeInvoiceStatus(invoice.status).toUpperCase();
    const num = invoice.invoiceNumber || formatInvoiceNumber(invoice.id, invoice.createdAt);
    const totalStr = formatCentsUsd(invoice.totalCents);
    const tier = String(invoice.membershipLevelName || 'Membership').trim();
    const mo = Number(invoice.months) || 1;
    const moLabel = `${mo} mo${mo === 1 ? '' : 's'}`;
    return `SM Invoice #${num} [${statusTag}]: ${totalStr} — ${tier} (${moLabel})`.slice(0, 100);
}

function invoiceStatusToNeonStatusId(status) {
    const norm = normalizeInvoiceStatus(status);
    if (norm === 'paid') return '4'; // Completed
    if (norm === 'void') return '4'; // Completed (Neon orgs universally accept 1 and 4)
    return '1'; // Not Started (Unpaid)
}

function buildInvoiceNoteText(invoice) {
    const statusLabel = normalizeInvoiceStatus(invoice.status).toUpperCase();
    const lines = [
        `Social Medium Makerspace — Membership Invoice #${invoice.invoiceNumber}`,
        `Status: ${statusLabel}`,
        `Beneficiary Member: ${invoice.memberName} (Account #${invoice.memberAccountId})`,
        `Billed To (Payer): ${invoice.payerName}${invoice.payerEmail ? ` <${invoice.payerEmail}>` : ''}${invoice.payerPhone ? ` · ${invoice.payerPhone}` : ''}`,
        `Membership Tier: ${invoice.membershipLevelName} (Level #${invoice.membershipLevelId}, Term #${invoice.membershipTermId})`,
        `Duration: ${invoice.months} month${invoice.months === 1 ? '' : 's'} (${invoice.coverageStartDate} to ${invoice.coverageEndDate})`,
        `Pricing: ${formatCentsUsd(invoice.unitPriceCents)}/mo x ${invoice.months} = ${formatCentsUsd(invoice.subtotalCents)}` +
            (invoice.discountCents > 0 ? ` - ${formatCentsUsd(invoice.discountCents)} discount = ${formatCentsUsd(invoice.totalCents)}` : ` (Total: ${formatCentsUsd(invoice.totalCents)})`)
    ];

    if (invoice.dueDate) {
        lines.push(`Due Date: ${invoice.dueDate}`);
    }
    if (invoice.payerMemo) {
        lines.push(`Note to Payer: ${invoice.payerMemo}`);
    }
    if (invoice.staffNotes) {
        lines.push(`Internal Staff Notes: ${invoice.staffNotes}`);
    }
    if (invoice.status === 'paid') {
        lines.push('');
        lines.push(`PAID on ${invoice.paidAt || ''}`);
        lines.push(`Paid By: ${invoice.paidByName || invoice.payerName}${invoice.paidByEmail ? ` <${invoice.paidByEmail}>` : ''}`);
        if (invoice.paymentMethod) lines.push(`Payment Method: ${invoice.paymentMethod}`);
        if (invoice.paymentTransactionNumber) lines.push(`Transaction #: ${invoice.paymentTransactionNumber}`);
        if (invoice.paymentLast4) lines.push(`Card Last 4: ${invoice.paymentLast4}`);
        if (invoice.neonMembershipId) lines.push(`Neon Membership ID: #${invoice.neonMembershipId}`);
    } else if (invoice.status === 'void') {
        lines.push('');
        lines.push(`VOIDED on ${invoice.voidedAt || ''}${invoice.voidReason ? ` — ${invoice.voidReason}` : ''}`);
    }

    const meta = {
        v: 1,
        invoiceNumber: invoice.invoiceNumber,
        publicToken: invoice.publicToken,
        status: normalizeInvoiceStatus(invoice.status),
        memberAccountId: String(invoice.memberAccountId || ''),
        memberName: String(invoice.memberName || ''),
        memberEmail: String(invoice.memberEmail || ''),
        payerIsMember: Boolean(invoice.payerIsMember),
        payerName: String(invoice.payerName || ''),
        payerEmail: String(invoice.payerEmail || ''),
        payerPhone: String(invoice.payerPhone || ''),
        membershipLevelId: String(invoice.membershipLevelId || ''),
        membershipLevelName: String(invoice.membershipLevelName || ''),
        membershipTermId: String(invoice.membershipTermId || ''),
        enrollType: String(invoice.enrollType || 'JOIN'),
        months: Number(invoice.months) || 1,
        unitPriceCents: Number(invoice.unitPriceCents) || 0,
        subtotalCents: Number(invoice.subtotalCents) || 0,
        discountCents: Number(invoice.discountCents) || 0,
        totalCents: Number(invoice.totalCents) || 0,
        coverageStartDate: String(invoice.coverageStartDate || ''),
        coverageEndDate: String(invoice.coverageEndDate || ''),
        dueDate: String(invoice.dueDate || ''),
        payerMemo: String(invoice.payerMemo || ''),
        staffNotes: String(invoice.staffNotes || ''),
        createdByName: String(invoice.createdByName || ''),
        createdByAccountId: String(invoice.createdByAccountId || ''),
        createdAt: String(invoice.createdAt || ''),
        updatedAt: String(invoice.updatedAt || ''),
        paidAt: invoice.paidAt || null,
        paidByName: invoice.paidByName || null,
        paidByEmail: invoice.paidByEmail || null,
        paymentMethod: invoice.paymentMethod || null,
        paymentTransactionNumber: invoice.paymentTransactionNumber || null,
        paymentLast4: invoice.paymentLast4 || null,
        neonMembershipId: invoice.neonMembershipId || null,
        voidedAt: invoice.voidedAt || null,
        voidReason: invoice.voidReason || null
    };

    lines.push('');
    lines.push(INVOICE_META_MARKER);
    lines.push(JSON.stringify(meta));
    lines.push(INVOICE_META_END);
    return lines.join('\n');
}

function parseInvoiceFromActivity(row) {
    if (!row) return null;
    const id = String(row['Activity ID'] || row.id || '').trim();
    const subject = String(row['Activity Subject'] || row.subject || '').trim();
    const rawNote = String(row['Activity Note'] || row.note || '');
    const neonDate = String(row['Activity Start Date'] || row.activityDates?.startDate || '').trim();
    const neonAccountId = String(
        row['Activity Contact Account ID'] ||
        row.clientAccount?.[0]?.accountId ||
        ''
    ).trim();
    const neonAccountName = String(row['Account Name'] || '').trim();

    const startIdx = rawNote.indexOf(INVOICE_META_MARKER);
    if (startIdx < 0) return null;

    const afterStart = rawNote.slice(startIdx + INVOICE_META_MARKER.length);
    const endIdx = afterStart.indexOf(INVOICE_META_END);
    const jsonStr = (endIdx >= 0 ? afterStart.slice(0, endIdx) : afterStart).trim();

    let meta = null;
    try {
        meta = JSON.parse(jsonStr);
    } catch (_) {
        return null;
    }
    if (!meta || typeof meta !== 'object') return null;

    const createdAt =
        meta.createdAt ||
        (neonDate ? `${parseFlexibleDateToISO(neonDate) || neonDate}T12:00:00.000Z` : new Date().toISOString());

    const totals = computeInvoiceTotals({
        unitPriceCents: meta.unitPriceCents,
        months: meta.months,
        discountCents: meta.discountCents
    });

    const invoiceNumber = meta.invoiceNumber || formatInvoiceNumber(id, createdAt);
    let status = normalizeInvoiceStatus(meta.status);
    if (!meta.status) {
        if (subject.includes('[PAID]')) status = 'paid';
        else if (subject.includes('[VOID]')) status = 'void';
        else status = 'unpaid';
    }

    return {
        id,
        source: row.source || 'neon',
        invoiceNumber,
        publicToken: String(meta.publicToken || ''),
        status,
        memberAccountId: String(meta.memberAccountId || neonAccountId || ''),
        memberName: String(meta.memberName || neonAccountName || 'Member'),
        memberEmail: String(meta.memberEmail || ''),
        payerIsMember: Boolean(meta.payerIsMember),
        payerName: String(meta.payerName || meta.memberName || ''),
        payerEmail: String(meta.payerEmail || ''),
        payerPhone: String(meta.payerPhone || ''),
        membershipLevelId: String(meta.membershipLevelId || ''),
        membershipLevelName: String(meta.membershipLevelName || 'Membership'),
        membershipTermId: String(meta.membershipTermId || ''),
        enrollType: String(meta.enrollType || 'JOIN'),
        months: totals.months,
        unitPriceCents: totals.unitPriceCents,
        subtotalCents: totals.subtotalCents,
        discountCents: totals.discountCents,
        totalCents: totals.totalCents,
        coverageStartDate: String(meta.coverageStartDate || ''),
        coverageEndDate: String(meta.coverageEndDate || ''),
        dueDate: String(meta.dueDate || ''),
        payerMemo: String(meta.payerMemo || ''),
        staffNotes: String(meta.staffNotes || ''),
        createdByName: String(meta.createdByName || ''),
        createdByAccountId: String(meta.createdByAccountId || ''),
        createdAt,
        updatedAt: String(meta.updatedAt || createdAt),
        paidAt: meta.paidAt || null,
        paidByName: meta.paidByName || null,
        paidByEmail: meta.paidByEmail || null,
        paymentMethod: meta.paymentMethod || null,
        paymentTransactionNumber: meta.paymentTransactionNumber || null,
        paymentLast4: meta.paymentLast4 || null,
        neonMembershipId: meta.neonMembershipId || null,
        voidedAt: meta.voidedAt || null,
        voidReason: meta.voidReason || null
    };
}

/**
 * Strips sensitive staff/internal fields before returning an invoice to the public /pay page.
 */
function toPublicInvoice(invoice, paymentConfig = {}) {
    if (!invoice) return null;
    return {
        id: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        status: normalizeInvoiceStatus(invoice.status),
        memberName: invoice.memberName,
        payerIsMember: Boolean(invoice.payerIsMember),
        payerName: invoice.payerName,
        payerEmail: invoice.payerEmail || '',
        membershipLevelName: invoice.membershipLevelName,
        months: invoice.months,
        unitPriceCents: invoice.unitPriceCents,
        subtotalCents: invoice.subtotalCents,
        discountCents: invoice.discountCents,
        totalCents: invoice.totalCents,
        coverageStartDate: invoice.coverageStartDate,
        coverageEndDate: invoice.coverageEndDate,
        dueDate: invoice.dueDate || '',
        payerMemo: invoice.payerMemo || '',
        createdAt: invoice.createdAt,
        paidAt: invoice.paidAt || null,
        paidByName: invoice.paidByName || null,
        paymentMethod: invoice.paymentMethod || null,
        paymentTransactionNumber: invoice.paymentTransactionNumber || null,
        paymentLast4: invoice.paymentLast4 || null,
        voidedAt: invoice.voidedAt || null,
        paymentConfig: {
            checkoutMode: paymentConfig.checkoutMode || 'neonpay',
            merchantId: paymentConfig.merchantId || '',
            publicKey: paymentConfig.publicKey || '',
            fallbackFormUrl: paymentConfig.fallbackFormUrl || ''
        }
    };
}

module.exports = {
    INVOICE_META_MARKER,
    INVOICE_META_END,
    normalizeInvoiceStatus,
    generatePublicToken,
    verifyPublicToken,
    addMonthsToISO,
    computeCoverageEndDate,
    computeInvoiceTotals,
    formatCentsUsd,
    formatInvoiceNumber,
    buildInvoiceSubject,
    invoiceStatusToNeonStatusId,
    buildInvoiceNoteText,
    parseInvoiceFromActivity,
    toPublicInvoice
};
