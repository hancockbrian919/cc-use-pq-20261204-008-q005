import { activeMember, roomBy } from '../identity/roster.mjs';
import { checkSignature, checkSignatureQuiet } from '../trust/signatures.mjs';
import { canonical, code, expect, fields, sha, text, utc } from '../trust/values.mjs';
import { declarationBy } from './declarations.mjs';

const maxContents = 20;
const maxExhibits = 8;

const credentialFor = (db, person, at) =>
  db.get('SELECT * FROM credentials WHERE person=? AND revoked IS NULL AND epoch=? AND starts<=? AND ends>?',
    person, db.get('SELECT epoch FROM people WHERE id=?', person).epoch, at, at);

function contentList(db, person, room, contents) {
  expect(Array.isArray(contents) && contents.length >= 1 && contents.length <= maxContents,
    'consent_contents', '同意至少具体指定一份已审核作品版本');
  const rows = contents.map((entry) => {
    fields(entry, ['declaration', 'material']);
    const item = declarationBy(db, entry.declaration);
    expect(item.person === person && item.room === room && item.decision === 'accept',
      'consent_contents', '只能同意本课堂内已经独立复核通过的作品版本');
    expect(sha(entry.material) === item.material, 'consent_contents', '同意的摘要与已审核版本不同');
    return { declaration: item.id, material: item.material, revision: item.revision };
  });
  rows.sort((a, b) => (a.declaration < b.declaration ? -1 : a.declaration > b.declaration ? 1 : 0));
  expect(new Set(rows.map((row) => row.declaration)).size === rows.length, 'consent_contents', '作品版本重复');
  return rows;
}

function exhibitList(db, room, exhibits, at, ends) {
  expect(Array.isArray(exhibits) && exhibits.length >= 1 && exhibits.length <= maxExhibits,
    'consent_exhibits', '同意至少覆盖一个具体展评场次');
  const rows = exhibits.map((id) => {
    const venue = db.get('SELECT * FROM exhibits WHERE id=?', code(id));
    expect(venue && venue.room === room, 'consent_exhibits', '同意的展评场次不属于此课堂');
    expect(venue.closed === null && at < venue.ends, 'consent_exhibits', '同意的展评场次已经结束');
    expect(venue.ends <= ends, 'consent_exhibits', '同意期限须覆盖所列展评场次');
    return venue.id;
  }).sort();
  expect(new Set(rows).size === rows.length, 'consent_exhibits', '展评场次重复');
  return rows;
}

export function recordConsent(db, ctx, raw) {
  fields(raw, ['kind', 'room', 'contents', 'exhibits', 'ends', 'note', 'signature']);
  const room = roomBy(db, raw.room);
  const person = activeMember(db, ctx.actor, room.id);
  const credential = credentialFor(db, person.id, ctx.at);
  expect(credential, 'display_signer', '本人当前没有可签署的登记公钥凭据');
  const contents = contentList(db, person.id, room.id, raw.contents);
  const ends = utc(raw.ends);
  const note = text(raw.note);
  expect(ends > ctx.at && ends - ctx.at <= 180 * 86400000, 'consent_time', '展示同意的期限不合规');
  const exhibits = exhibitList(db, room.id, raw.exhibits, ctx.at, ends);
  const body = {
    schema: 1, site: ctx.site, request: ctx.id, person: person.id, room: room.id, credential: credential.id,
    contents, exhibits, ends, note,
  };
  checkSignature(credential.pub, 'display-consent', body, raw.signature);
  db.run('INSERT INTO display_consents VALUES(?,?,?,?,?,?,?)', ctx.id, person.id,
    canonical(body), raw.signature, ctx.at, ends, note);
  for (const entry of contents) {
    db.run('INSERT INTO display_consent_contents VALUES(?,?,?,?)', ctx.id, entry.declaration, entry.material, entry.revision);
  }
  for (const exhibit of exhibits) db.run('INSERT INTO display_consent_exhibits VALUES(?,?,NULL,NULL,NULL,NULL)', ctx.id, exhibit);
  return { consent: ctx.id, person: person.id, room: room.id, ends, exhibits,
    contents: contents.map((entry) => ({ declaration: entry.declaration, revision: entry.revision })) };
}

export function withdrawConsent(db, ctx, raw) {
  fields(raw, ['kind', 'consent', 'exhibits', 'reason', 'signature']);
  const consent = consentRecord(db, raw.consent);
  expect(consent.person === ctx.actor, 'consent_actor', '只有作者本人可以撤回展示同意');
  const credential = credentialFor(db, consent.person, ctx.at);
  expect(credential, 'display_signer', '本人当前没有可签署的登记公钥凭据');
  const exhibits = orderedList(raw.exhibits);
  const reason = text(raw.reason);
  const body = {
    schema: 1, site: ctx.site, request: ctx.id, consent: consent.id, person: consent.person,
    credential: credential.id, exhibits, at: ctx.at, reason,
  };
  checkSignature(credential.pub, 'display-withdrawal', body, raw.signature);
  for (const exhibit of exhibits) {
    const holding = db.get('SELECT withdrawn FROM display_consent_exhibits WHERE consent=? AND exhibit=?',
      consent.id, exhibit);
    expect(holding, 'consent_exhibits', '同意没有覆盖该展评场次');
    expect(holding.withdrawn === null, 'consent_withdrawn', '该场次的展示同意已经撤回');
    db.run('UPDATE display_consent_exhibits SET withdrawn=?,reason=?,withdrawal_body=?,withdrawal_signature=? ' +
      'WHERE consent=? AND exhibit=?', ctx.at, reason, canonical(body), raw.signature, consent.id, exhibit);
  }
  return { consent: consent.id, exhibits, status: 'withdrawn', at: ctx.at, reason };
}

function orderedList(value) {
  expect(Array.isArray(value) && value.length >= 1 && value.length <= maxExhibits, 'consent_exhibits',
    '须指明撤回的展评场次');
  const items = value.map((id) => code(id)).sort();
  expect(new Set(items).size === items.length, 'consent_exhibits', '展评场次重复');
  return items;
}

export function consentRecord(db, id) {
  const entry = db.get('SELECT * FROM display_consents WHERE id=?', code(id));
  expect(entry, 'consent', '没有此展示同意');
  return entry;
}

export function verifiedConsent(db, id) {
  const entry = consentRecord(db, id);
  const body = JSON.parse(entry.body);
  const credential = db.get('SELECT pub,person FROM credentials WHERE id=?', code(body.credential));
  expect(credential && credential.person === entry.person && body.person === entry.person,
    'consent_binding', '展示同意的签署凭据不符');
  checkSignature(credential.pub, 'display-consent', body, entry.signature);
  expect(body.request === entry.id && body.ends === entry.ends && body.site === db.get('SELECT site FROM settings').site,
    'consent_binding', '展示同意与原登记事实不符');
  return { entry, body };
}

export function consentContents(db, id) {
  return db.all('SELECT declaration,material,revision FROM display_consent_contents WHERE consent=? ORDER BY declaration', code(id));
}

export function consentExhibits(db, id) {
  return db.all('SELECT exhibit,withdrawn,reason,withdrawal_body,withdrawal_signature FROM display_consent_exhibits ' +
    'WHERE consent=? ORDER BY exhibit', code(id)).map((row) => {
    if (!row.withdrawn) return { exhibit: row.exhibit, withdrawn: null, reason: null, proofValid: null };
    const body = JSON.parse(row.withdrawal_body);
    const key = db.get('SELECT pub,person FROM credentials WHERE id=?', code(body.credential));
    const proofValid = Boolean(key && key.person === body.person && body.consent === code(id) &&
      checkSignatureQuiet(key.pub, 'display-withdrawal', body, row.withdrawal_signature));
    return { exhibit: row.exhibit, withdrawn: row.withdrawn, reason: row.reason, proofValid,
      signedBy: body.credential, at: body.at };
  });
}

export function consentBy(db, item, exhibit, at) {
  const venue = db.get('SELECT id FROM exhibits WHERE id=?', code(exhibit));
  expect(venue, 'exhibit', '展评场次未登记');
  const rows = db.all('SELECT c.* FROM display_consents c JOIN display_consent_contents k ON k.consent=c.id ' +
    'WHERE c.person=? AND k.declaration=? AND k.material=? AND k.revision=? AND c.issued<=? AND c.ends>? ' +
    'ORDER BY c.issued DESC, c.id DESC', item.person, item.id, item.material, item.revision, at, at);
  for (const row of rows) {
    const involving = holdsExhibit(db, row.id, venue.id);
    if (!involving.found) continue;
    if (involving.withdrawn !== null) {
      expect(at < involving.withdrawn, 'consent_withdrawn', '作者已撤回本场展示同意');
      return null;
    }
    return agreesTo(db, row, item) ? row : null;
  }
  return null;
}

function holdsExhibit(db, consent, exhibit) {
  const holding = db.get('SELECT withdrawn FROM display_consent_exhibits WHERE consent=? AND exhibit=?', consent, exhibit);
  return holding ? { found: true, withdrawn: holding.withdrawn } : { found: false, withdrawn: null };
}

function agreesTo(db, row, item) {
  const { body } = verifiedConsent(db, row.id);
  return body.room === item.room && body.contents.some((entry) => entry.declaration === item.id &&
    entry.material === item.material && entry.revision === item.revision);
}

export function consentView(db, ctx, raw) {
  fields(raw, ['consent']);
  const { entry, body } = verifiedConsent(db, raw.consent);
  const room = roomBy(db, body.room);
  const member = db.get('SELECT role FROM staff WHERE id=?', ctx.actor);
  expect(member && ['reviewer', 'admin', 'audit'].includes(member.role) || ctx.actor === entry.person,
    'role', '没有查看此展示同意的职责');
  expect(ctx.actor === entry.person || (member && (member.role === 'admin' || member.role === 'audit' ||
    db.get('SELECT staff FROM room_staff WHERE room=? AND staff=?', room.id, ctx.actor))),
  'room_scope', '教务人员不负责此课堂');
  return { consent: entry.id, person: entry.person, room: room.id, issued: entry.issued, ends: entry.ends,
    note: entry.note, signedBy: body.credential, contents: consentContents(db, entry.id),
    exhibits: consentExhibits(db, entry.id), status: entry.ends <= ctx.at ? 'expired' : 'agreed' };
}
