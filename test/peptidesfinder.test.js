// PeptidesFinder panel — pure-helper tests. Run: node --test test/peptidesfinder.test.js
const test = require('node:test');
const assert = require('node:assert');
const pf = require('../db/peptidesfinder');

test('parseDays accepts 7/28/90, defaults everything else to 28', () => {
  assert.strictEqual(pf.parseDays('7'), 7);
  assert.strictEqual(pf.parseDays('28'), 28);
  assert.strictEqual(pf.parseDays('90'), 90);
  assert.strictEqual(pf.parseDays(undefined), 28);
  assert.strictEqual(pf.parseDays('30'), 28);
  assert.strictEqual(pf.parseDays('junk'), 28);
});

test('source filter matches peptidesfinder in sessionSource, case-insensitive', () => {
  const f = pf.buildSourceFilter();
  assert.strictEqual(f.filter.fieldName, 'sessionSource');
  assert.strictEqual(f.filter.stringFilter.matchType, 'CONTAINS');
  assert.strictEqual(f.filter.stringFilter.value, 'peptidesfinder');
  assert.strictEqual(f.filter.stringFilter.caseSensitive, false);
});

test('totals body: last N days including today, four metrics, source filter', () => {
  const b = pf.buildReportBody('totals', 28);
  assert.deepStrictEqual(b.dateRanges, [{ startDate: '27daysAgo', endDate: 'today' }]);
  assert.deepStrictEqual(
    b.metrics.map((m) => m.name),
    ['sessions', 'totalUsers', 'engagedSessions', 'screenPageViews']
  );
  assert.strictEqual(b.dimensionFilter.filter.fieldName, 'sessionSource');
});

test('landing body: landing page dimension, top 10 by sessions', () => {
  const b = pf.buildReportBody('landing', 7);
  assert.deepStrictEqual(b.dateRanges, [{ startDate: '6daysAgo', endDate: 'today' }]);
  assert.strictEqual(b.dimensions[0].name, 'landingPagePlusQueryString');
  assert.strictEqual(b.limit, 10);
  assert.strictEqual(b.orderBys[0].metric.metricName, 'sessions');
  assert.strictEqual(b.orderBys[0].desc, true);
});

test('events body: source filter AND event-name list', () => {
  const b = pf.buildReportBody('events', 90);
  const exprs = b.dimensionFilter.andGroup.expressions;
  assert.strictEqual(exprs[0].filter.fieldName, 'sessionSource');
  assert.strictEqual(exprs[1].filter.fieldName, 'eventName');
  assert.deepStrictEqual(exprs[1].filter.inListFilter.values, pf.EVENT_NAMES);
});

test('searchTerms body uses customEvent:search_term and exact search event', () => {
  const b = pf.buildReportBody('searchTerms', 28);
  assert.strictEqual(b.dimensions[0].name, 'customEvent:search_term');
  const exprs = b.dimensionFilter.andGroup.expressions;
  assert.strictEqual(exprs[1].filter.stringFilter.value, 'search');
});

test('parseTotals reads a row, and a missing row is honest zeros', () => {
  const report = { rows: [{ metricValues: [{ value: '12' }, { value: '9' }, { value: '7' }, { value: '30' }] }] };
  assert.deepStrictEqual(pf.parseTotals(report), { sessions: 12, users: 9, engagedSessions: 7, pageViews: 30 });
  assert.deepStrictEqual(pf.parseTotals({}), { sessions: 0, users: 0, engagedSessions: 0, pageViews: 0 });
  assert.deepStrictEqual(pf.parseTotals(null), { sessions: 0, users: 0, engagedSessions: 0, pageViews: 0 });
});

test('parseLanding / parseEvents / parseSearchTerms', () => {
  const landing = { rows: [
    { dimensionValues: [{ value: '/products/x' }], metricValues: [{ value: '5' }] },
    { dimensionValues: [{ value: '/' }], metricValues: [{ value: '2' }] },
  ] };
  assert.deepStrictEqual(pf.parseLanding(landing), [
    { page: '/products/x', sessions: 5 }, { page: '/', sessions: 2 },
  ]);
  assert.deepStrictEqual(pf.parseLanding({}), []);

  const events = { rows: [
    { dimensionValues: [{ value: 'purchase' }], metricValues: [{ value: '3' }] },
    { dimensionValues: [{ value: 'something_else' }], metricValues: [{ value: '99' }] },
  ] };
  const parsed = pf.parseEvents(events);
  assert.strictEqual(parsed.purchase, 3);
  assert.strictEqual(parsed.begin_checkout, 0);
  assert.strictEqual(parsed.something_else, undefined);

  const terms = { rows: [
    { dimensionValues: [{ value: 'bpc-157' }], metricValues: [{ value: '4' }] },
    { dimensionValues: [{ value: '(not set)' }], metricValues: [{ value: '1' }] },
  ] };
  assert.deepStrictEqual(pf.parseSearchTerms(terms), [{ term: 'bpc-157', count: 4 }]);
});

test('classifyError: 403/permission is no_access, anything else is error', () => {
  assert.strictEqual(pf.classifyError(403, 'PERMISSION_DENIED').status, 'no_access');
  assert.strictEqual(pf.classifyError(400, 'User does not have sufficient permissions').status, 'no_access');
  assert.strictEqual(pf.classifyError(500, 'internal').status, 'error');
  assert.match(pf.classifyError(403, '').message, /Viewer access/);
});

test('sites carry the audited GA4 property ids', () => {
  const byKey = {};
  pf.SITES.forEach((s) => { byKey[s.key] = s.propertyId; });
  assert.deepStrictEqual(byKey, { hkl: '556856239', glp: '566025477', qwb: '564539695' });
});
