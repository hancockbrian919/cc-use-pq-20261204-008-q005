import { liveRoom, roomBy, roomRole } from '../identity/roster.mjs';
import { code, expect, fields, hash, integer, ordered, text, utc } from '../trust/values.mjs';
import { certificateBy, checkCertificate, currentState } from './certificates.mjs';
import { declarationBy } from './declarations.mjs';

function exhibitBy(db, id) {
  const exhibit = db.get('SELECT * FROM exhibits WHERE id=?', code(id));
  expect(exhibit, 'exhibit', '展评场次未登记');
  return exhibit;
}

function exhibitStatus(exhibit, at) {
  if (exhibit.closed !== null) return 'closed';
  if (!exhibit.approved_by) return 'waiting';
  if (at < exhibit.starts) return 'scheduled';
  if (at >= exhibit.ends) return 'elapsed';
  return 'open';
}

export function proposeExhibit(db, ctx, raw) {
  fields(raw, ['kind', 'room', 'label', 'starts', 'ends', 'capacity', 'desks'], ['crew']);
  const room = roomBy(db, raw.room);
  roomRole(db, ctx.actor, room.id, ['reviewer']);
  const starts = utc(raw.starts);
  const ends = utc(raw.ends);
  const capacity = integer(raw.capacity, 1, 80);
  expect(starts >= ctx.at && room.starts <= starts && starts < ends && ends <= room.ends && room.closed === null,
    'exhibit_window', '展评须在课堂开放时间内安排');
  const desks = ordered(raw.desks, 1, 12, code);
  const crew = ordered(raw.crew ?? [], 0, 6, code);
  expect(crew.every((member) => db.get('SELECT role FROM staff WHERE id=?', member)?.role === 'verifier'),
    'exhibit_crew', '场次值勤人员须为核验人');
  const label = text(raw.label);
  db.run('INSERT INTO exhibits(id,room,label,starts,ends,capacity,owner) VALUES(?,?,?,?,?,?,?)',
    ctx.id, room.id, label, starts, ends, capacity, ctx.actor);
  for (const desk of desks) db.run('INSERT INTO exhibit_desks VALUES(?,?)', ctx.id, desk);
  for (const member of crew) db.run('INSERT INTO exhibit_staff VALUES(?,?)', ctx.id, member);
  return { exhibit: ctx.id, room: room.id, label, capacity, desks, crew, status: 'waiting' };
}

function assigned(db, exhibit, actor) {
  const crew = db.all('SELECT staff FROM exhibit_staff WHERE exhibit=?', exhibit.id);
  return actor === exhibit.owner || (crew.length === 0
    ? Boolean(db.get('SELECT staff FROM room_staff WHERE room=? AND staff=?', exhibit.room, actor))
    : Boolean(db.get('SELECT staff FROM exhibit_staff WHERE exhibit=? AND staff=?', exhibit.id, actor)));
}

export function openExhibit(db, ctx, raw) {
  fields(raw, ['kind', 'exhibit', 'note']);
  const exhibit = exhibitBy(db, raw.exhibit);
  roomRole(db, ctx.actor, exhibit.room, ['admin']);
  const room = roomBy(db, exhibit.room);
  expect(!exhibit.approved_by && exhibit.closed === null && ctx.at < exhibit.ends && room.closed === null,
    'exhibit_approval', '不能批准此展评场次');
  db.run('UPDATE exhibits SET approved_by=?,approval_note=? WHERE id=?', ctx.actor, text(raw.note), exhibit.id);
  return { exhibit: exhibit.id, status: exhibit.starts > ctx.at ? 'scheduled' : 'open' };
}

export function closeExhibit(db, ctx, raw) {
  fields(raw, ['kind', 'exhibit', 'reason']);
  const exhibit = exhibitBy(db, raw.exhibit);
  roomRole(db, ctx.actor, exhibit.room, ['admin']);
  expect(exhibit.closed === null, 'exhibit_closed', '场次已关闭');
  db.run('UPDATE exhibits SET closed=?,close_note=? WHERE id=?', ctx.at, text(raw.reason), exhibit.id);
  return { exhibit: exhibit.id, status: 'closed' };
}

export function exhibitCheckin(db, ctx, raw) {
  fields(raw, ['kind', 'exhibit', 'desk', 'certificate']);
  const exhibit = exhibitBy(db, raw.exhibit);
  roomRole(db, ctx.actor, exhibit.room, ['verifier']);
  expect(assigned(db, exhibit, ctx.actor), 'exhibit_scope', '核验人不在本场次值勤名单');
  liveRoom(db, exhibit.room, ctx.at);
  expect(exhibitStatus(exhibit, ctx.at) === 'open', 'exhibit_closed', '场次当前不受理签到');
  const desk = code(raw.desk);
  expect(db.get('SELECT desk FROM exhibit_desks WHERE exhibit=? AND desk=?', exhibit.id, desk),
    'exhibit_desk', '本工位不办理该场次');
  const verified = checkCertificate(db, ctx.actor, raw.certificate, 'showcase', ctx.at);
  expect(verified.current && verified.exhibit === exhibit.id && raw.certificate.body.room === exhibit.room,
    'exhibit_certificate', '凭证未获当前场次受理资格');
  const used = db.get('SELECT COUNT(*) AS used FROM exhibit_arrivals WHERE exhibit=?', exhibit.id).used;
  expect(used < exhibit.capacity, 'exhibit_capacity', '场次已经满员');
  const basis = exhibitBasis(db, exhibit, raw.certificate, verified, ctx.at);
  const evidence = hash(raw.certificate);
  const copy = db.get('SELECT id,checked,alias FROM exhibit_arrivals WHERE exhibit=? AND certificate=? AND evidence=?',
    exhibit.id, verified.id, evidence);
  const shown = verifierBasis(basis);
  if (copy) return { exhibit: exhibit.id, checkin: copy.id, desk, alias: copy.alias,
    seatsLeft: exhibit.capacity - used, duplicate: true, firstSeen: copy.checked, basis: shown };
  expect(!db.get('SELECT id FROM exhibit_arrivals WHERE exhibit=? AND alias=?', exhibit.id, verified.alias),
    'exhibit_duplicate', '此课内身份本场已经签到');
  expect(!db.get('SELECT id FROM exhibit_arrivals WHERE exhibit=? AND certificate=?', exhibit.id, verified.id),
    'exhibit_duplicate', '此发行件本场已经签到');
  db.run('INSERT INTO exhibit_arrivals VALUES(?,?,?,?,?,?,?,?,?)', ctx.id, exhibit.id, desk,
    verified.id, verified.alias, basis.consent, evidence, ctx.actor, ctx.at);
  return { exhibit: exhibit.id, checkin: ctx.id, desk, alias: verified.alias, seatsLeft: exhibit.capacity - used - 1,
    duplicate: false, evidence, basis: shown };
}

function exhibitBasis(db, exhibit, presented, verified) {
  const record = certificateBy(db, verified.id);
  const body = JSON.parse(record.body);
  const consent = db.get('SELECT id,ends,issued FROM display_consents WHERE id=?', record.consent);
  const holding = db.get('SELECT withdrawn FROM display_consent_exhibits WHERE consent=? AND exhibit=?',
    record.consent, exhibit.id);
  const listed = db.get('SELECT declaration,material,revision FROM display_consent_contents WHERE consent=? AND declaration=?',
    record.consent, record.declaration);
  expect(consent && holding && holding.withdrawn === null && listed && listed.material === body.material &&
    listed.revision === body.revision, 'exhibit_basis', '签到时缺少本场有效同意或版本不符');
  return { evidence: hash(presented), version: body.version, material: body.material, revision: body.revision,
    consent: record.consent, consentEnds: consent.ends };
}

function verifierBasis(basis) {
  return { evidence: basis.evidence, version: basis.version };
}

export function exhibitView(db, ctx, raw) {
  fields(raw, ['exhibit'], ['after', 'limit']);
  const exhibit = exhibitBy(db, raw.exhibit);
  roomRole(db, ctx.actor, exhibit.room, ['admin', 'reviewer', 'verifier', 'audit']);
  expect(['admin', 'reviewer', 'audit'].includes(db.get('SELECT role FROM staff WHERE id=?', ctx.actor).role) ||
    assigned(db, exhibit, ctx.actor), 'exhibit_scope', '核验人不在本场次值勤名单');
  const after = raw.after === undefined ? '' : code(raw.after);
  const limit = integer(raw.limit ?? 25, 1, 60);
  const privileged = ['admin', 'reviewer', 'audit'].includes(db.get('SELECT role FROM staff WHERE id=?', ctx.actor).role);
  const hits = db.all('SELECT id,desk,certificate,alias,evidence,verifier,checked FROM exhibit_arrivals ' +
    'WHERE exhibit=? AND id>? ORDER BY id LIMIT ?', exhibit.id, after, limit + 1);
  const items = hits.slice(0, limit).map((item) => {
    const record = certificateBy(db, item.certificate);
    const body = JSON.parse(record.body);
    const base = { id: item.id, desk: item.desk, alias: item.alias, evidence: item.evidence,
      verifier: item.verifier, checked: item.checked,
      current: currentState(db, record, ctx.at) === 'current' };
    if (!privileged) return base;
    return { ...base, material: body.material, revision: body.revision, version: body.version,
      exhibit: body.exhibit, consent: record.consent };
  });
  const { used } = db.get('SELECT COUNT(*) AS used FROM exhibit_arrivals WHERE exhibit=?', exhibit.id);
  const room = roomBy(db, exhibit.room);
  return { exhibit: exhibit.id, room: room.id, label: exhibit.label,
    state: room.closed === null ? exhibitStatus(exhibit, ctx.at) : 'closed',
    capacity: exhibit.capacity, attended: used, items, next: hits.length > limit ? items.at(-1).id : null };
}
