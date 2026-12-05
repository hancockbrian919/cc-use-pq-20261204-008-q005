import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at } from '../demo/fixture.mjs';
import { setup } from './support.mjs';

function twoFairs(f, seconds = 7) {
  f.put('fair-east', 'reviewer', seconds, { kind: 'exhibit', room: 'east', label: '上午展场',
    starts: at(20), ends: at(100), capacity: 2, desks: ['desk-a'], crew: ['checker'] });
  f.put('fair-later', 'reviewer', seconds + 1, { kind: 'exhibit', room: 'east', label: '下午展场',
    starts: at(110), ends: at(180), capacity: 2, desks: ['desk-b'], crew: ['later-checker'] });
  f.put('fair-east-ready', 'admin', seconds + 2, { kind: 'approve-exhibit', exhibit: 'fair-east', note: '上午场条件已核' });
  f.put('fair-later-ready', 'admin', seconds + 2, { kind: 'approve-exhibit', exhibit: 'fair-later', note: '下午场条件已核' });
  return { morning: 'fair-east', afternoon: 'fair-later' };
}

function display(f, who, statement, exhibits, seconds, options = {}) {
  return f.packet(statement, seconds, 'showcase', 'reviewer', { exhibit: exhibits, ...options });
}

test('one signed agreement covers two independent venues with separate issuances and aliases', (t) => {
  const f = setup(t);
  const who = f.identity();
  const fairs = twoFairs(f);
  const session = f.open(who, 'east-a');
  const statement = f.item('piece', who, session, 13);
  f.decide(statement, 14);
  assert.throws(() => f.agree(who, [statement], [fairs.morning], 14,
    { request: 'early-consent', until: 60 }), { code: 'consent_exhibits' });
  const confirmedRecord = f.agree(who, [statement], [fairs.morning, fairs.afternoon], 15);
  const agreed = confirmedRecord;
  assert.deepEqual(agreed.exhibits, [fairs.morning, fairs.afternoon]);
  const morning = display(f, who, statement, fairs.morning, 16);
  const afternoon = display(f, who, statement, fairs.afternoon, 16);
  assert.notEqual(morning.body.alias, afternoon.body.alias);
  assert.notEqual(morning.body.version, afternoon.body.version);
  assert.notEqual(morning.body.id, afternoon.body.id);
  assert.equal(morning.body.exhibit, fairs.morning);
  assert.equal(afternoon.body.exhibit, fairs.afternoon);
  for (const packet of [morning, afternoon]) {
    assert.ok(!JSON.stringify(packet).includes(who.id));
    assert.equal(packet.body.audience, 'showcase');
  }
  assert.throws(() => f.put('same-venue-again', 'reviewer', 17, { kind: 'issue', declaration: statement.id,
    audience: 'showcase', exhibit: fairs.morning, ends: at(300) }), { code: 'issuance_revision' });
  const morningArrival = f.put('morning-arrival', 'checker', 22, { kind: 'exhibit-checkin',
    exhibit: fairs.morning, desk: 'desk-a', certificate: morning });
  const afternoonArrival = f.put('afternoon-arrival', 'later-checker', 112, { kind: 'exhibit-checkin',
    exhibit: fairs.afternoon, desk: 'desk-b', certificate: afternoon });
  assert.equal(morningArrival.seatsLeft, 1);
  assert.equal(afternoonArrival.seatsLeft, 1);
  assert.equal(f.view('exhibit', { exhibit: fairs.morning }, 112, 'checker').attended, 1);
  assert.equal(f.view('exhibit', { exhibit: fairs.afternoon }, 112, 'later-checker').attended, 1);
  assert.equal(f.view('audit', {}, 112).status, 'verified');
});

test('two venue vouchers cannot be joined into one person by a verifier', (t) => {
  const f = setup(t);
  const who = f.identity();
  const fairs = twoFairs(f);
  const session = f.open(who, 'east-a');
  const statement = f.item('piece', who, session, 13);
  f.decide(statement, 14);
  f.agree(who, [statement], [fairs.morning, fairs.afternoon], 15);
  const morning = display(f, who, statement, fairs.morning, 16);
  const afternoon = display(f, who, statement, fairs.afternoon, 16);
  const morningView = f.view('verify', { certificate: morning, audience: 'showcase' }, 18, 'checker');
  assert.notEqual(morningView.alias, f.view('verify', { certificate: afternoon, audience: 'showcase' }, 112, 'later-checker').alias);
  assert.notEqual(morningView.version, f.view('verify', { certificate: afternoon, audience: 'showcase' }, 112, 'later-checker').version);
  assert.equal('person' in morningView, false);
  f.put('seen-arrival', 'checker', 22, { kind: 'exhibit-checkin', exhibit: fairs.morning, desk: 'desk-a', certificate: morning });
  const seen = f.view('exhibit', { exhibit: fairs.morning }, 112, 'checker');
  assert.equal('consent' in seen.items[0], false);
  assert.equal('material' in seen.items[0], false);
  assert.throws(() => f.view('consent', { consent: 'unknown' }, 112, 'checker'), { code: 'consent' });
  assert.throws(() => f.view('consent', { consent: 'unknown' }, 112, 'west-checker'), { code: 'consent' });
  assert.throws(() => f.view('exhibit', { exhibit: fairs.afternoon }, 112, 'checker'), { code: 'exhibit_scope' });
});

test('a second signature or a newer version in the same venue still counts the same arrival', (t) => {
  const f = setup(t);
  const who = f.identity();
  const fairs = twoFairs(f);
  const session = f.open(who, 'east-a');
  const statement = f.item('piece', who, session, 13);
  f.decide(statement, 14);
  f.agree(who, [statement], [fairs.morning], 15);
  const first = display(f, who, statement, fairs.morning, 16);
  f.put('arrival', 'checker', 22, { kind: 'exhibit-checkin', exhibit: fairs.morning, desk: 'desk-a', certificate: first });
  const confirmed = f.agree(who, [statement], [fairs.morning], 30, { request: 'renewed' });
  assert.equal(f.view('consent', { consent: confirmed.consent }, 30, who.id).contents.length, 1);

  const reSigned = f.put('re-signed', 'checker', 32, { kind: 'exhibit-checkin', exhibit: fairs.morning,
    desk: 'desk-a', certificate: first });
  assert.equal(reSigned.duplicate, true);
  assert.equal(reSigned.checkin, 'arrival');
  const next = f.item('second', who, session, 33, { counter: 2, previous: statement.id });
  f.decide(next, 34);
  f.agree(who, [next], [fairs.morning], 35, { request: 'new-version' });
  const newer = display(f, who, next, fairs.morning, 36);
  assert.equal(newer.body.alias, first.body.alias);
  assert.throws(() => f.put('newer-arrival', 'checker', 40, { kind: 'exhibit-checkin', exhibit: fairs.morning,
    desk: 'desk-a', certificate: newer }), { code: 'exhibit_duplicate' });
  const ledger = f.view('exhibit', { exhibit: fairs.morning }, 40, 'checker');
  assert.equal(ledger.attended, 1);
  assert.equal(ledger.items.length, 1);
  assert.equal(ledger.items[0].checked, Date.parse(at(22)));
  assert.equal(f.view('audit', {}, 40).status, 'verified');
});

test('partial withdrawal stops one venue while the other keeps operating and records stay attributable', (t) => {
  const f = setup(t);
  const who = f.identity();
  const fairs = twoFairs(f);
  const session = f.open(who, 'east-a');
  const statement = f.item('piece', who, session, 13);
  f.decide(statement, 14);
  const confirmedRecord = f.agree(who, [statement], [fairs.morning, fairs.afternoon], 15);
  const agreed = confirmedRecord;
  const morning = display(f, who, statement, fairs.morning, 16);
  const afternoon = display(f, who, statement, fairs.afternoon, 16);
  f.put('morning-arrival', 'checker', 22, { kind: 'exhibit-checkin', exhibit: fairs.morning,
    desk: 'desk-a', certificate: morning });
  assert.throws(() => f.put('not-author', 'reviewer', 24, { kind: 'withdraw-consent', consent: agreed.consent,
    exhibits: [fairs.morning], reason: '代办撤回', signature: 'AA==' }), { code: 'consent_actor' });
  assert.throws(() => f.put('bad-signature', who.id, 24, { kind: 'withdraw-consent', consent: agreed.consent,
    exhibits: [fairs.morning], reason: '缺少签署', signature: 'AA==' }), { code: 'base64' });
  const revoked = f.withdraw(who, agreed.consent, [fairs.morning], 25);
  assert.equal(revoked.status, 'withdrawn');
  assert.deepEqual(revoked.exhibits, [fairs.morning]);
  const consentView = f.view('consent', { consent: agreed.consent }, 25, who.id);
  assert.equal(consentView.exhibits.find((row) => row.exhibit === fairs.morning).proofValid, true);
  assert.equal(consentView.exhibits.find((row) => row.exhibit === fairs.afternoon).withdrawn, null);
  assert.throws(() => f.withdraw(who, agreed.consent, [fairs.morning], 26, { request: 'twice' }),
    { code: 'consent_withdrawn' });
  assert.equal(f.view('verify', { certificate: morning, audience: 'showcase' }, 26, 'checker').status,
    'consent-withdrawn');
  assert.equal(f.view('verify', { certificate: afternoon, audience: 'showcase' }, 26, 'later-checker').status, 'current');
  assert.throws(() => f.put('late-morning', 'checker', 26, { kind: 'exhibit-checkin', exhibit: fairs.morning,
    desk: 'desk-a', certificate: morning }), { code: 'exhibit_certificate' });
  const kept = f.view('exhibit', { exhibit: fairs.morning }, 26, 'checker');
  assert.equal(kept.attended, 1);
  assert.equal(kept.items[0].current, false);
  assert.equal(kept.items[0].checked, Date.parse(at(22)));
  assert.equal(f.put('afternoon-arrival', 'later-checker', 112, { kind: 'exhibit-checkin', exhibit: fairs.afternoon,
    desk: 'desk-b', certificate: afternoon }).seatsLeft, 1);
  assert.equal(f.view('exhibit', { exhibit: fairs.afternoon }, 112, 'later-checker').attended, 1);
  const classroom = f.packet(statement, 113, 'classroom', 'reviewer', { request: 'room-copy' });
  assert.equal(f.view('verify', { certificate: classroom, audience: 'classroom' }, 113, 'checker').current, true);
  assert.equal(f.view('audit', {}, 113).status, 'verified');
});

test('unsigned or foreign withdrawal evidence is reported by consent and audit', (t) => {
  const f = setup(t);
  const who = f.identity();
  const fairs = twoFairs(f);
  const session = f.open(who, 'east-a');
  const statement = f.item('piece', who, session, 13);
  f.decide(statement, 14);
  const agreed = f.agree(who, [statement], [fairs.morning, fairs.afternoon], 15);
  const morning = display(f, who, statement, fairs.morning, 16);
  f.put('arrival', 'checker', 22, { kind: 'exhibit-checkin', exhibit: fairs.morning, desk: 'desk-a', certificate: morning });
  f.withdraw(who, agreed.consent, [fairs.morning], 24);
  assert.equal(f.view('consent', { consent: agreed.consent }, 25, who.id).exhibits[0].proofValid, true);
  assert.throws(() => f.view('consent', { consent: agreed.consent }, 25, 'checker'), { code: 'role' });
  f.db.run("UPDATE display_consent_exhibits SET withdrawal_signature='AA==' WHERE consent=? AND exhibit=?",
    agreed.consent, fairs.morning);
  assert.equal(f.view('consent', { consent: agreed.consent }, 26, who.id).exhibits[0].proofValid, false);
  assert.equal(f.view('audit', {}, 26).status, 'verified');
  assert.equal(f.view('exhibit', { exhibit: fairs.morning }, 26, 'checker').items[0].current, false);
  assert.equal(f.view('exhibit', { exhibit: fairs.morning }, 26, 'checker').attended, 1);
});

test('a revised version is never covered by the earlier agreement for old material', (t) => {
  const f = setup(t);
  const who = f.identity();
  const fairs = twoFairs(f);
  const session = f.open(who, 'east-a');
  const first = f.item('first', who, session, 13);
  f.decide(first, 14);
  f.agree(who, [first], [fairs.morning], 15);
  const before = display(f, who, first, fairs.morning, 16);
  assert.equal(f.view('verify', { certificate: before, audience: 'showcase' }, 17, 'checker').current, true);
  const second = f.item('second', who, session, 18, { counter: 2, previous: first.id });
  assert.throws(() => f.agree(who, [second], [fairs.morning], 18,
    { request: 'before-acceptance' }), { code: 'consent_contents' });
  f.decide(second, 19);
  assert.throws(() => f.put('unconsented', 'reviewer', 20, { kind: 'issue', declaration: second.id,
    audience: 'showcase', exhibit: fairs.morning, ends: at(300) }), { code: 'consent_required' });
  assert.throws(() => f.packet(second, 20, 'showcase', 'reviewer', { exhibit: fairs.morning }),
    { code: 'consent_required' });
  assert.equal(f.view('verify', { certificate: before, audience: 'showcase' }, 20, 'checker').status, 'superseded');
  f.agree(who, [second], [fairs.morning], 21, { request: 'revised-material' });
  const after = display(f, who, second, fairs.morning, 22);
  assert.equal(after.body.alias, before.body.alias);
  assert.notEqual(after.body.version, before.body.version);
  assert.equal(f.view('verify', { certificate: after, audience: 'showcase' }, 23, 'checker').current, true);
  assert.throws(() => f.put('replay-old', 'checker', 23, { kind: 'exhibit-checkin', exhibit: fairs.morning,
    desk: 'desk-a', certificate: before }), { code: 'exhibit_certificate' });
  assert.equal(f.view('audit', {}, 23).status, 'verified');
});

test('withdrawing the agreement that issued a voucher stops it even if others exist', (t) => {
  const f = setup(t);
  const who = f.identity();
  const fairs = twoFairs(f);
  const session = f.open(who, 'east-a');
  const statement = f.item('piece', who, session, 13);
  f.decide(statement, 14);
  f.agree(who, [statement], [fairs.morning], 15, { request: 'first-agreement' });
  const packet = display(f, who, statement, fairs.morning, 17);
  f.put('arrival', 'checker', 22, { kind: 'exhibit-checkin', exhibit: fairs.morning, desk: 'desk-a', certificate: packet });
  f.withdraw(who, 'first-agreement', [fairs.morning], 25);
  assert.equal(f.view('verify', { certificate: packet, audience: 'showcase' }, 26, 'checker').status, 'consent-withdrawn');
  assert.throws(() => f.put('after-first-gone', 'reviewer', 26, { kind: 'issue', declaration: statement.id,
    audience: 'showcase', exhibit: fairs.morning, ends: at(300) }), { code: 'consent_withdrawn' });
  assert.equal(f.view('exhibit', { exhibit: fairs.morning }, 26, 'checker').attended, 1);
});
