import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { signBody, makeKey } from '../src/trust/signatures.mjs';
import { at, consent, declaration, issue, presence, review, room, roster, setupIdentity, withdraw } from './fixture.mjs';

const cli = fileURLToPath(new URL('../src/main.mjs', import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'classroom-desk-'));
const db = join(temp, 'demo.sqlite');
try {
  const run = (args, document, exit = 0) => {
    const answer = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '-'],
      { input: JSON.stringify(document), encoding: 'utf8' });
    assert.equal(answer.status, exit, answer.stderr);
    return JSON.parse(exit ? answer.stderr : answer.stdout);
  };
  const put = (id, who, seconds, raw) => run([db, 'submit', who, at(seconds), id], raw).result;
  const view = (name, args, seconds, who = 'audit') => run([db, 'query', who, at(seconds)], { view: name, args });
  const init = run([db, 'init', 'admin', at(0), 'init'], roster).result;
  put('east', 'admin', 1, room());
  const who = setupIdentity(put);
  put('morning-fair', 'reviewer', 6, { kind: 'exhibit', room: 'east', label: '上午展场',
    starts: at(20), ends: at(120), capacity: 2, desks: ['desk-a'], crew: ['checker'] });
  put('afternoon-fair', 'reviewer', 7, { kind: 'exhibit', room: 'east', label: '下午展场',
    starts: at(130), ends: at(200), capacity: 2, desks: ['desk-b'], crew: ['later-checker'] });
  put('morning-ready', 'admin', 8, { kind: 'approve-exhibit', exhibit: 'morning-fair', note: '上午场审核' });
  put('afternoon-ready', 'admin', 8, { kind: 'approve-exhibit', exhibit: 'afternoon-fair', note: '下午场审核' });
  const session = presence(put, who, 'east-a');
  const first = put('first', who.id, 13, declaration('first', session, who));
  review(put, first, 14);
  const agreed = consent(put, who, [first], ['morning-fair', 'afternoon-fair'], 15,
    { site: init.site, credential: who.credential });
  const morning = issue(put, first, 16, 'showcase', 'reviewer', { exhibit: 'morning-fair', request: 'issue-morning' });
  const afternoon = issue(put, first, 16, 'showcase', 'reviewer', { exhibit: 'afternoon-fair', request: 'issue-afternoon' });
  assert.notEqual(morning.body.alias, afternoon.body.alias);
  assert.notEqual(morning.body.version, afternoon.body.version);
  assert.ok(!JSON.stringify(morning).includes(who.id));
  const arrival = put('morning-arrival', 'checker', 22, { kind: 'exhibit-checkin', exhibit: 'morning-fair',
    desk: 'desk-a', certificate: morning });
  const copy = put('morning-again', 'checker', 23, { kind: 'exhibit-checkin', exhibit: 'morning-fair',
    desk: 'desk-a', certificate: morning });
  assert.equal(copy.duplicate, true);
  assert.equal(view('exhibit', { exhibit: 'morning-fair' }, 23, 'checker').attended, 1);
  const revoked = withdraw(put, who, agreed.consent, ['morning-fair'], 24,
    { site: init.site, credential: who.credential });
  assert.equal(revoked.status, 'withdrawn');
  assert.equal(view('verify', { certificate: morning, audience: 'showcase' }, 25, 'checker').status, 'consent-withdrawn');
  assert.equal(view('verify', { certificate: afternoon, audience: 'showcase' }, 25, 'later-checker').status, 'current');
  assert.equal(view('exhibit', { exhibit: 'morning-fair' }, 25, 'checker').items[0].current, false);
  const lateDenied = run([db, 'submit', 'checker', at(26), 'late-morning'], { kind: 'exhibit-checkin',
    exhibit: 'morning-fair', desk: 'desk-a', certificate: morning }, 1);
  assert.equal(lateDenied.code, 'exhibit_certificate');
  put('afternoon-arrival', 'later-checker', 131, { kind: 'exhibit-checkin', exhibit: 'afternoon-fair',
    desk: 'desk-b', certificate: afternoon });
  assert.equal(view('exhibit', { exhibit: 'afternoon-fair' }, 131, 'later-checker').attended, 1);
  const classroom = issue(put, first, 132, 'classroom', 'reviewer', { request: 'issue-room' });
  assert.equal(view('verify', { certificate: classroom, audience: 'classroom' }, 132, 'checker').current, true);
  const edition = put('edition', 'admin', 133, { kind: 'status-edition', room: 'east', audience: 'showcase', seconds: 100 });
  const isolated = put('pause', 'guardian', 134, { kind: 'suspend', person: who.id, reason: '更换登记公钥' });
  const rejected = run([db, 'submit', who.id, at(135), 'after'], declaration('after', session, who, { topic: 'after', counter: 2 }), 1);
  assert.equal(rejected.code, 'session_active');
  assert.equal(view('verify', { certificate: afternoon, audience: 'showcase' }, 135, 'later-checker').status, 'identity-changed');
  const offline = run(['offline-verify', at(135)], {
    publicKey: init.publicKey, certificate: afternoon, edition,
    scope: { site: init.site, room: 'east', audience: 'showcase' },
  });
  assert.equal(offline.supportedAt, Date.parse(at(133)));
  assert.equal(offline.eligibleAtEdition, true);
  const key = makeKey();
  const recovery = put('recovery', 'registry', 136, { kind: 'recovery-start', person: who.id, publicKey: key.publicKey, note: '重新核对身份' });
  put('recovery-proved', who.id, 137, { kind: 'recovery-proof', recovery: recovery.recovery,
    signature: signBody(key.privateKey, 'recovery', recovery) });
  const rebound = put('new-key', 'guardian', 138, { kind: 'recovery-confirm', recovery: recovery.recovery, ends: at(900), note: '独立复核' });
  const replacement = presence(put, { ...who, key, credential: rebound.credential }, 'east-a', 'new', 140);
  assert.equal(replacement.epoch, isolated.epoch);
  const historical = view('certificate-chain', { certificate: afternoon.body.id, material: first.material }, 143);
  assert.equal(historical.proof.proofValid, true);
  assert.equal(historical.status, 'identity-changed');
  assert.equal(historical.hasConsent, true);
  const audit = view('audit', {}, 143);
  assert.equal(audit.status, 'verified');
  console.log(JSON.stringify({ mornings: arrival.seatsLeft, duplicate: copy.duplicate, withdrawn: revoked.exhibits,
    afternoonCurrent: true, classroomCurrent: true, closed: isolated.sessions.length, denied: rejected.code,
    replacementEpoch: replacement.epoch, historical: historical.proof.proofValid, verified: audit.through }));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
