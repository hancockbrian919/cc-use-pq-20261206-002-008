import { appliedDigest, playbackToken } from '../protocol/applied.js';
import { append } from '../journal/audit.js';
import { enumOf, hex, insist, integer, shape, slug } from '../protocol/value.js';
import { loadEdition, readEdition } from './edition.js';

// Rebuild the captions a managed player must be showing after applying all
// publication positions through `sequence`.  This is deliberately derived
// from the room's own output history so an acknowledgement can be judged
// against the position it names, not against whatever is current later.
export function captionsAt(q, room, sequence) {
  const rows = q.all('SELECT sequence,cue,revision FROM output WHERE room=? AND sequence<=? ORDER BY sequence',
    room, sequence);
  insist(rows.length === sequence, 'applied-integrity',
    'Playback history is incomplete below the reported position', 500);
  const visible = new Map();
  for (const row of rows) {
    if (row.revision === null) visible.delete(row.cue);
    else visible.set(row.cue, row.revision);
  }
  const captions = [];
  for (const [cue, revision] of visible) {
    const edition = loadEdition(q, room, cue, revision);
    const review = q.get('SELECT digest,disposition FROM reviews WHERE room=? AND cue=? AND revision=?',
      room, cue, revision);
    insist(review?.disposition === 'publish' && review.digest === edition.digest, 'applied-integrity',
      'Acknowledged position references an edition without its matching approval', 500);
    captions.push(readEdition(edition));
  }
  return captions;
}

export function roomHead(q, room) {
  const row = q.get('SELECT sequence FROM rooms WHERE name=?', room);
  insist(row, 'room-integrity', 'Programme room is absent from the store', 500);
  return row.sequence;
}

function expectedAt(q, room, sequence) {
  return appliedDigest(room, captionsAt(q, room, sequence));
}

function stored(q, room, principal, sequence) {
  return q.get('SELECT * FROM applied WHERE room=? AND principal=? AND sequence=?', room, principal, sequence);
}

function save(q, room, principal, sequence, mode, digest, now) {
  const previous = stored(q, room, principal, sequence);
  insist(!previous || (previous.digest === digest && previous.mode === mode), 'applied-conflict',
    'A different result was already recorded for this device and position', 409);
  if (previous) return { row: previous, created: false };
  q.run('INSERT INTO applied(room,principal,sequence,digest,mode,occurred) VALUES (?,?,?,?,?,?)',
    room, principal, sequence, digest, mode, now);
  return { row: stored(q, room, principal, sequence), created: true };
}

// A report is accepted for any position up to the current head, so a late
// report from a screen that genuinely applied an earlier position remains
// useful evidence.  Only a report for the current head can confirm that the
// screen has applied the current state.
export function recordApplied(q, room, actor, raw, now, binding) {
  shape(raw, ['after', 'token', 'mode', 'digest'], 'applied playback report');
  const sequence = integer(raw.after, 0, Number.MAX_SAFE_INTEGER, 'applied position');
  const head = roomHead(q, room.id);
  insist(sequence <= head, 'applied-position', 'Report is ahead of the published position', 409);
  insist(hex(raw.token, 'applied token') === playbackToken(binding, room.id, sequence),
    'applied-token', 'Report does not name this room and position', 409);
  const mode = enumOf(raw.mode, ['replace', 'apply'], 'applied mode');
  const digest = hex(raw.digest, 'applied state digest');
  insist(digest === expectedAt(q, room.id, sequence), 'applied-state',
    'Reported display state does not match the published position', 409);
  const saved = save(q, room.id, actor, sequence, mode, digest, now);
  if (saved.created) append(q, room.id, now, actor, 'applied', actor, { sequence, mode, digest });
  return {
    room: room.id, principal: actor, sequence, token: raw.token, mode, digest, at: saved.row.occurred,
    current: sequence === head,
  };
}

function activePlayers(trust, room, now, blocked) {
  return [...trust.principals.values()]
    .filter(item => item.record.grants.some(grant => grant.room === room && grant.role === 'player' &&
      grant.from <= now && now < grant.until))
    .map(item => item.record.id)
    .filter(principal => !blocked.has(principal))
    .sort();
}

function blockedPlayers(q, room) {
  return new Set(q.all('SELECT principal FROM blocked WHERE room=?', room).map(row => row.principal));
}

function deviceState(q, room, principal, head, digest, withdrawnSequence) {
  // The withdrawal is a removal at `withdrawnSequence`, and `acknowledge`
  // guarantees the cue has not been published again since.  A device whose
  // most recent authenticated report names a position at or after that
  // removal has therefore applied it and no longer shows the old line.
  // Reports from earlier positions are not evidence for this withdrawal.
  // A report exactly at the current head is additionally checked against the
  // current applied-state digest and marked current.
  const latest = q.get('SELECT * FROM applied WHERE room=? AND principal=? ORDER BY sequence DESC, occurred DESC LIMIT 1',
    room, principal);
  const applied = !!latest && latest.sequence >= withdrawnSequence;
  const current = applied && latest.sequence === head && latest.digest === digest;
  return {
    principal,
    state: applied ? 'confirmed' : 'awaiting',
    current,
    sequence: latest?.sequence ?? null,
    mode: latest?.mode ?? null,
    digest: latest?.digest ?? null,
    at: latest?.occurred ?? null,
  };
}

// An operator's withdrawal check.  Evidence is qualified by device, by the
// authoritative position it names and by the applied-state digest.  A report
// for another device or an older position is never a substitute for this one.
export function acknowledge(q, trust, room, raw, now) {
  shape(raw, ['cue', 'revision'], 'withdrawal acknowledgement');
  const cue = slug(raw.cue, 'cue');
  const revision = integer(raw.revision, 1, Number.MAX_SAFE_INTEGER, 'withdrawn revision');
  const withdrawn = q.get(`SELECT details,occurred FROM audit WHERE room=? AND event='withdraw' AND reference=?
    AND json_extract(details,'$.revision')=? ORDER BY number DESC LIMIT 1`, room.id, cue, revision);
  insist(withdrawn, 'withdrawal-missing', 'No withdrawal of this revision is recorded in the room', 404);
  const state = q.get('SELECT latest,published FROM cues WHERE room=? AND cue=?', room.id, cue);
  insist(state, 'cue-missing', 'Caption cue is missing', 404);
  insist(state.published === null, 'publication-conflict', 'The withdrawn revision is visible again', 409);
  // The withdrawal must still be the last publication action for this cue;
  // a newer publication supersedes it, while a merely drafted successor does
  // not bring the withdrawn caption back.
  const last = q.get('SELECT sequence,revision FROM output WHERE room=? AND cue=? ORDER BY sequence DESC LIMIT 1',
    room.id, cue);
  const withdrawnSequence = JSON.parse(withdrawn.details).sequence;
  insist(last?.sequence === withdrawnSequence && last.revision === null, 'publication-conflict',
    'This withdrawal is no longer the current published state', 409);
  const head = roomHead(q, room.id);
  const digest = expectedAt(q, room.id, head);
  const blocked = blockedPlayers(q, room.id);
  const players = activePlayers(trust, room.id, now, blocked);
  const devices = players.map(principal => deviceState(q, room.id, principal, head, digest, withdrawnSequence));
  const pending = devices.filter(item => item.state !== 'confirmed').map(item => item.principal);
  // A blocked device is no longer a managed player for this room, so it
  // cannot hold up settlement; it is reported separately for the operator.
  const excluded = [...blocked].filter(principal => trust.principals.get(principal)?.record.grants
    .some(grant => grant.room === room.id && grant.role === 'player')).sort()
    .map(principal => deviceState(q, room.id, principal, head, digest, withdrawnSequence));
  return {
    room: room.id, cue, revision, sequence: head, appliedDigest: digest,
    complete: pending.length === 0, pending, devices,
    blocked: excluded.map(item => ({ ...item, state: 'blocked' })),
  };
}

export function evidence(q, room, raw) {
  shape(raw, ['after', 'limit'], 'applied evidence request');
  const after = integer(raw.after, 0, Number.MAX_SAFE_INTEGER, 'evidence cursor');
  const limit = integer(raw.limit, 1, 64, 'evidence page size');
  const last = q.get('SELECT max(rowid) AS n FROM applied WHERE room=?', room.id)?.n ?? 0;
  insist(after <= last, 'cursor', 'Evidence cursor is ahead of recorded reports', 409);
  // Evidence is paged in insertion order so a late report stored for an
  // older room position is still reachable and ordered after earlier ones.
  const rows = q.all('SELECT rowid AS number,* FROM applied WHERE room=? AND rowid>? ORDER BY rowid LIMIT ?',
    room.id, after, limit + 1);
  const hasMore = rows.length > limit;
  if (hasMore) rows.pop();
  return {
    room: room.id, sequence: roomHead(q, room.id),
    evidence: rows.map(row => ({ number: row.number, sequence: row.sequence, principal: row.principal,
      mode: row.mode, digest: row.digest, at: row.occurred })),
    next: rows.at(-1)?.number ?? after, hasMore,
  };
}
