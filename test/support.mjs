import { Desk } from '../src/db/desk.mjs';
import { at, consent, declaration, issue, presence, review, room, roster, setupIdentity, withdraw } from '../demo/fixture.mjs';

export function setup(t, options = {}) {
  const db = new Desk(options.path ?? ':memory:');
  if (t) t.after(() => db.close());
  const initialized = db.initialize('admin', at(0), 'init', options.roster ?? roster);
  const submit = (id, who, seconds, raw) => db.submit(who, at(seconds), id, raw);
  const put = (id, who, seconds, raw) => submit(id, who, seconds, raw).result;
  const view = (view, args, seconds, who = 'audit') => db.query(who, at(seconds), { view, args });
  put('east', 'admin', 1, room('east', options.room));
  put('west', 'admin', 1, room('west'));
  const identity = (who, target, seconds) => setupIdentity(put, who, target, seconds);
  const open = (who, seat, label, seconds, witness) => presence(put, who, seat, label, seconds, witness);
  const item = (id, who, session, seconds, options) => put(id, who.id, seconds, declaration(id, session, who, options));
  const decide = (value, seconds, actor, decision) => review(put, value, seconds, actor, decision);
  const packet = (value, seconds, audience, actor, options) => issue(put, value, seconds, audience, actor, options);
  const agree = (who, contents, exhibits, seconds, options = {}) =>
    consent(put, who, contents, exhibits, seconds, { site: initialized.result.site, credential: who.credential, ...options });
  const withdrawConsent = (who, id, exhibits, seconds, options = {}) =>
    withdraw(put, who, id, exhibits, seconds, { site: initialized.result.site, credential: who.credential, ...options });
  function full(options = {}) {
    const base = options.open ?? 10;
    const who = identity();
    put('fair', 'reviewer', 7, { kind: 'exhibit', room: 'east', label: '常设小型展评',
      starts: at(base + 10), ends: at(base + 190), capacity: 3, desks: ['desk-a', 'desk-b'] });
    put('fair-approved', 'admin', 8, { kind: 'approve-exhibit', exhibit: 'fair', note: '场次条件已核' });
    const session = open(who, 'east-a', 'base', base);
    const statement = item('first', who, session, base + 3);
    decide(statement, base + 4);
    const agreement = agree(who, [statement], ['fair'], base + 4);
    return { who, session, statement, consent: agreement.consent,
      cert: packet(statement, base + 5, options.audience ?? 'showcase', 'reviewer', { exhibit: 'fair' }) };
  }
  return { db, initialized, site: initialized.result.site, publicKey: initialized.result.publicKey,
    submit, put, view, identity, open, item, decide, packet, agree, withdraw: withdrawConsent, full };
}
