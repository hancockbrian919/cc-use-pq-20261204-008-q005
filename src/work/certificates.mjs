import { createHmac } from 'node:crypto';
import { sessionBy } from '../ceremony/sessions.mjs';
import { activeMember, personBy, roomRole } from '../identity/roster.mjs';
import { checkSignature, signBody } from '../trust/signatures.mjs';
import { canonical, code, expect, fields, hash, one, sha, text, utc } from '../trust/values.mjs';
import { consentBy } from './consents.mjs';
import { declarationBy } from './declarations.mjs';

const audiences = ['classroom', 'showcase'];

function pseudonym(db, statement, audience, exhibit) {
  const { secret, site } = db.get('SELECT secret,site FROM settings WHERE singleton=1');
  return createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(canonical([site, statement.room, audience, exhibit ?? null, statement.person])).digest('hex');
}

export function versionHash(item, exhibit) {
  return hash(['version', item.room, exhibit ?? null, item.topic, item.revision, item.material, item.assistance]);
}

export function certificateBy(db, id) {
  const entry = db.get('SELECT * FROM certificates WHERE id=?', code(id));
  expect(entry, 'certificate', '未发行此凭证');
  return entry;
}

function venueFor(db, item, exhibitId, at) {
  const venue = db.get('SELECT * FROM exhibits WHERE id=?', code(exhibitId));
  expect(venue && venue.room === item.room, 'exhibit_scope', '展示场次不属于此作品课堂');
  expect(venue.approved_by && venue.closed === null && at < venue.ends, 'exhibit_approval', '展示场次尚未获准或已经结束');
  return venue;
}

function existingShowcase(db, item, venue, at) {
  return db.all("SELECT * FROM certificates WHERE declaration=? AND audience='showcase' AND exhibit=? AND revoked IS NULL",
    item.id, venue.id).find((entry) => {
    const body = JSON.parse(entry.body);
    return body.revision === item.revision && body.material === item.material &&
      currentState(db, entry, at) === 'current';
  });
}

export function issueCertificate(db, ctx, raw) {
  fields(raw, ['kind', 'declaration', 'audience', 'ends'], ['exhibit']);
  const item = declarationBy(db, raw.declaration);
  roomRole(db, ctx.actor, item.room, ['reviewer']);
  expect(item.decision === 'accept' && item.reviewer === ctx.actor, 'issuance_approval', '仅原审核员可签发通过的声明');
  const who = activeMember(db, item.person, item.room);
  const session = sessionBy(db, item.session);
  expect(who.epoch === session.epoch, 'issuance_epoch', '原身份代次已不能签发');
  const latest = db.get('SELECT MAX(revision) AS revision FROM declarations WHERE person=? AND room=? AND topic=?',
    item.person, item.room, item.topic);
  expect(latest.revision === item.revision, 'issuance_revision', '已有更新的独立复核版本');
  const audience = one(raw.audience, audiences);
  expect(audience === 'showcase' ? raw.exhibit !== undefined : raw.exhibit === undefined,
    'issuance_scope', audience === 'showcase' ? '展示凭证须指明具体展评场次' : '课堂凭证不带展评场次');
  const requested = utc(raw.ends);
  expect(requested > ctx.at && requested <= ctx.at + 30 * 86400000, 'certificate_time', '证书有效期无效');
  let venue = null;
  let consent = null;
  let expires = requested;
  if (audience === 'showcase') {
    venue = venueFor(db, item, raw.exhibit, ctx.at);
    expect(!existingShowcase(db, item, venue, ctx.at), 'issuance_revision', '该版本在此场次已有现行发行件');
    consent = consentBy(db, item, venue.id, ctx.at);
    expect(consent, 'consent_required', '缺少作者本人针对本场展示的签署同意');
    expires = Math.min(requested, consent.ends);
  } else {
    expect(!db.get("SELECT id FROM certificates WHERE declaration=? AND audience='classroom'", item.id),
      'issuance_revision', '此版本已经签发课堂凭证');
  }
  const alias = pseudonym(db, item, audience, venue?.id);
  const { signing } = db.get('SELECT signing FROM settings WHERE singleton=1');
  const body = {
    schema: 1, site: ctx.site, id: ctx.id, room: item.room, audience, alias,
    material: item.material, assistance: item.assistance, revision: item.revision, issued: ctx.at, expires,
    exhibit: venue?.id ?? null, version: versionHash(item, venue?.id ?? null),
  };
  const signature = signBody(signing, 'certificate', body);
  db.run('INSERT INTO certificates VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)',
    ctx.id, item.id, audience, venue?.id ?? null, consent?.id ?? null, alias, ctx.at, expires,
    canonical(body), signature, ctx.actor);
  return { body, signature };
}

export function currentState(db, entry, at) {
  if (entry.revoked !== null) return 'withdrawn';
  if (at >= entry.expires) return 'expired';
  if (entry.audience === 'showcase') {
    const consent = entry.consent === null ? null : db.get('SELECT * FROM display_consents WHERE id=?', entry.consent);
    if (!consent) return 'consent-required';
    const body = JSON.parse(entry.body);
    const holding = db.get('SELECT withdrawn FROM display_consent_exhibits WHERE consent=? AND exhibit=?',
      consent.id, entry.exhibit);
    if (!holding) return 'consent-required';
    if (holding.withdrawn !== null && at >= holding.withdrawn) return 'consent-withdrawn';
    const listed = db.get('SELECT declaration FROM display_consent_contents WHERE consent=? AND declaration=? AND material=? AND revision=?',
      consent.id, entry.declaration, body.material, body.revision);
    if (!listed) return 'consent-required';
    if (at >= consent.ends) return 'consent-expired';
  }
  const statement = declarationBy(db, entry.declaration);
  const session = sessionBy(db, statement.session);
  const who = personBy(db, statement.person);
  if (who.suspended !== null || who.epoch !== session.epoch) return 'identity-changed';
  const membership = db.get('SELECT removed FROM memberships WHERE person=? AND room=?', statement.person, statement.room);
  if (!membership || membership.removed !== null) return 'membership-ended';
  const later = db.get("SELECT id FROM declarations WHERE person=? AND room=? AND topic=? AND revision>? AND decision='accept'",
    statement.person, statement.room, statement.topic, statement.revision);
  return later ? 'superseded' : 'current';
}

function venueWork(db, body) {
  const { secret, site } = db.get('SELECT secret,site FROM settings WHERE singleton=1');
  return createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(canonical([site, 'work', body.room, body.exhibit, body.material, body.revision])).digest('hex');
}

export function checkCertificate(db, actor, presented, audience, at) {
  fields(presented, ['body', 'signature']);
  const body = presented.body;
  fields(body, ['schema', 'site', 'id', 'room', 'audience', 'alias', 'material', 'assistance', 'revision',
    'issued', 'expires', 'exhibit', 'version']);
  code(body.id);
  sha(body.alias);
  sha(body.material);
  sha(body.version);
  const who = roomRole(db, actor, code(body.room), ['audit', 'verifier']);
  const scope = one(audience, audiences);
  expect(scope === body.audience, 'audience', '凭证未签发给此使用场合');
  if (scope === 'showcase' && actor !== 'audit' && who.role !== 'admin') {
    const crew = db.all('SELECT staff FROM exhibit_staff WHERE exhibit=?', code(body.exhibit));
    expect(crew.length === 0
      ? Boolean(db.get('SELECT staff FROM room_staff WHERE room=? AND staff=?', body.room, actor))
      : Boolean(crew.find((row) => row.staff === actor)), 'exhibit_scope', '核验人不在该场次值勤名单');
  }
  expect(scope === 'showcase' ? code(body.exhibit) === body.exhibit : body.exhibit === null,
    'certificate_scope', '凭证的展评场次不符');
  const site = db.get('SELECT site,public FROM settings WHERE singleton=1');
  expect(body.schema === 1 && site.site === body.site, 'certificate_issuer', '凭证发行方不符');
  checkSignature(site.public, 'certificate', body, presented.signature);
  const record = certificateBy(db, body.id);
  expect(record.body === canonical(body) && record.signature === presented.signature, 'certificate_receipt', '签名件与原发行记录不同');
  const status = currentState(db, record, at);
  const privileged = ['admin', 'reviewer', 'audit'].includes(who.role);
  const shown = scope === 'showcase' && !privileged
    ? { work: venueWork(db, body) }
    : { material: body.material };
  return { id: record.id, alias: record.pseudonym, audience: record.audience, ...shown,
    exhibit: body.exhibit, version: body.version, authentic: true, current: status === 'current', status, inspector: who.id };
}

export function receiptCertificate(db, ctx, raw) {
  fields(raw, ['kind', 'certificate', 'audience', 'slot']);
  roleForReceipt(db, ctx.actor, raw.certificate);
  const observed = checkCertificate(db, ctx.actor, raw.certificate, raw.audience, ctx.at);
  expect(observed.current, 'certificate_inactive', '凭证只有历史效力，不能受理');
  const slot = code(raw.slot);
  expect(!db.get('SELECT id FROM verifications WHERE certificate=? AND slot=?', observed.id, slot),
    'receipt_reused', '此凭证在该核验场次已签收');
  db.run('INSERT INTO verifications VALUES(?,?,?,?,?,?)', ctx.id, observed.id, ctx.actor, observed.audience, slot, ctx.at);
  return { ...observed, receipt: ctx.id, slot, evidence: hash(raw.certificate) };
}

function roleForReceipt(db, actor, packet) {
  expect(packet?.body, 'certificate_receipt', '缺少发行凭证');
  roomRole(db, actor, code(packet.body.room), ['verifier']);
}

export function revokeCertificate(db, ctx, raw) {
  fields(raw, ['kind', 'certificate', 'note']);
  const entry = certificateBy(db, raw.certificate);
  const declaration = declarationBy(db, entry.declaration);
  roomRole(db, ctx.actor, declaration.room, ['reviewer', 'admin']);
  expect(entry.revoked === null, 'certificate_withdrawn', '凭证已经撤回');
  db.run('UPDATE certificates SET revoked=?,reason=? WHERE id=?', ctx.at, text(raw.note), entry.id);
  return { certificate: entry.id, status: 'withdrawn' };
}
