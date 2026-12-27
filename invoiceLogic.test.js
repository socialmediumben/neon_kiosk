const test = require('node:test');
const assert = require('node:assert/strict');
const {
    generatePublicToken,
    verifyPublicToken,
    addMonthsToISO,
    computeCoverageEndDate,
    computeInvoiceTotals,
    formatInvoiceNumber,
    buildInvoiceSubject,
    buildInvoiceNoteText,
    parseInvoiceFromActivity,
    toPublicInvoice
} = require('./invoiceLogic');
const { classifyCheckInActivity, isAppGeneratedActivity } = require('./retentionLogic');

test('addMonthsToISO and computeCoverageEndDate handle month-end, year rollover, and leap years', () => {
    assert.equal(addMonthsToISO('2026-12-27', 4), '2027-04-27');
    assert.equal(computeCoverageEndDate('2026-12-27', 4), '2027-04-26');
    assert.equal(computeCoverageEndDate('2027-01-01', 4), '2027-04-30');
    assert.equal(addMonthsToISO('2027-01-31', 1), '2027-02-28');
    assert.equal(addMonthsToISO('2028-01-31', 1), '2028-02-29'); // leap year
    assert.equal(computeCoverageEndDate('2027-01-16', 12), '2028-01-15');
});

test('computeInvoiceTotals uses exact integer-cent math and clamps discounts', () => {
    const res = computeInvoiceTotals({ unitPriceCents: 7500, months: 4, discountCents: 0 });
    assert.deepEqual(res, {
        months: 4,
        unitPriceCents: 7500,
        subtotalCents: 30000,
        discountCents: 0,
        totalCents: 30000
    });

    const discounted = computeInvoiceTotals({ unitPriceCents: 7500, months: 4, discountCents: 2500 });
    assert.equal(discounted.totalCents, 27500);

    const overDiscounted = computeInvoiceTotals({ unitPriceCents: 3000, months: 2, discountCents: 99999 });
    assert.equal(overDiscounted.discountCents, 6000);
    assert.equal(overDiscounted.totalCents, 0);
});

test('public token generation and constant-time verification', () => {
    const tok = generatePublicToken();
    assert.equal(tok.length, 32);
    assert.equal(verifyPublicToken(tok, tok), true);
    assert.equal(verifyPublicToken(tok, tok.slice(0, -1) + (tok.endsWith('0') ? '1' : '0')), false);
    assert.equal(verifyPublicToken(tok, ''), false);
    assert.equal(verifyPublicToken(tok, 'short'), false);
});

test('invoice note serialization, parsing, and public sanitization round-trip', () => {
    const tok = generatePublicToken();
    const inv = {
        id: '9876',
        invoiceNumber: formatInvoiceNumber('9876', '2026-12-27T15:00:00.000Z'),
        publicToken: tok,
        status: 'unpaid',
        memberAccountId: '421',
        memberName: 'Steve Maker',
        memberEmail: 'steve@example.com',
        payerIsMember: false,
        payerName: "Steve's Grandma",
        payerEmail: 'grandma@example.com',
        payerPhone: '818-555-1234',
        membershipLevelId: '1',
        membershipLevelName: 'Full Membership',
        membershipTermId: '2',
        enrollType: 'RENEW',
        months: 4,
        unitPriceCents: 7500,
        subtotalCents: 30000,
        discountCents: 0,
        totalCents: 30000,
        coverageStartDate: '2027-01-01',
        coverageEndDate: '2027-04-30',
        dueDate: '2027-01-05',
        payerMemo: '4 months of Full Membership for Steve!',
        staffNotes: 'Secret internal note',
        createdByName: 'Ben Braunstein',
        createdByAccountId: '3',
        createdAt: '2026-12-27T15:00:00.000Z',
        updatedAt: '2026-12-27T15:00:00.000Z'
    };

    const subject = buildInvoiceSubject(inv);
    assert.ok(subject.startsWith('SM Invoice #SM-2026-9876 [UNPAID]: $300.00'));
    assert.ok(subject.length <= 100);

    const note = buildInvoiceNoteText(inv);
    const parsed = parseInvoiceFromActivity({
        id: '9876',
        subject,
        note,
        activityDates: { startDate: '2026-12-27' }
    });

    assert.equal(parsed.invoiceNumber, 'SM-2026-9876');
    assert.equal(parsed.memberAccountId, '421');
    assert.equal(parsed.payerName, "Steve's Grandma");
    assert.equal(parsed.totalCents, 30000);
    assert.equal(parsed.publicToken, tok);

    const pub = toPublicInvoice(parsed, { merchantId: '11102', publicKey: 'public_test' });
    assert.equal(pub.memberName, 'Steve Maker');
    assert.equal(pub.payerName, "Steve's Grandma");
    assert.equal(pub.memberAccountId, undefined);
    assert.equal(pub.publicToken, undefined);
    assert.equal(pub.staffNotes, undefined);
    assert.equal(pub.payerPhone, undefined);
    assert.equal(pub.paymentConfig.merchantId, '11102');
});

test('retentionLogic excludes SM Invoice activities from check-ins and general staff activities', () => {
    const act = { 'Activity Subject': 'SM Invoice #SM-2026-9876 [UNPAID]: $300.00 — Full Membership (4 mos)' };
    assert.equal(classifyCheckInActivity(act).isCheckIn, false);
    assert.equal(isAppGeneratedActivity(act), true);
});
