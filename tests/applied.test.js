import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { reportApplied, syncPlayer } from '../console/player.js';
import { appliedDigest, playbackToken } from '../protocol/applied.js';
import { caption, createFixture, MAIN, publish, SIDE } from './harness.js';

function statePath(scene, principal = 'screen') {
  return join(scene.base, principal + '.json');
}

async function poll(scene, url, principal = 'screen', room = MAIN) {
  return syncPlayer(statePath(scene, principal), url, scene.keys[principal],
    scene.trust.rooms.get(room), 'poll-' + principal);
}

async function report(scene, url, principal = 'screen', operation = 'report-' + principal) {
  return reportApplied(statePath(scene, principal), url, scene.keys[principal],
    scene.trust.rooms.get(MAIN), operation);
}

function savedState(scene, principal = 'screen') {
  return JSON.parse(readFileSync(statePath(scene, principal), 'utf8'));
}

function withdraw(scene, revision) {
  return scene.act('manager', MAIN, 'withdraw', { cue: 'opening', revision }).result;
}

function acknowledgement(scene, revision) {
  return scene.act('manager', MAIN, 'acknowledgement', { cue: 'opening', revision }).result;
}

test('delivery alone leaves both screens pending until each reports its own applied state', async t => {
  const scene = createFixture(t, { now: Date.now() });
  const url = await scene.open();
  publish(scene, caption('opening', 0, 0, 2300, 'Visible line to withdraw'));
  publish(scene, caption('opening', 1, 0, 2300, 'Replacement visible line'));
  await poll(scene, url);
  await poll(scene, url, 'stage-screen');
  assert.equal(withdraw(scene, 2).sequence, 3);
  const pending = acknowledgement(scene, 2);
  assert.equal(pending.sequence, 3);
  assert.equal(pending.complete, false);
  assert.deepEqual(pending.pending.sort(), ['screen', 'stage-screen']);
  assert.deepEqual(pending.devices.map(item => item.state), ['awaiting', 'awaiting']);
});

test('a screen that receives but never applies cannot report the withdrawn position', async t => {
  const scene = createFixture(t, { now: Date.now() });
  const url = await scene.open();
  publish(scene, caption('opening', 0, 0, 2300, 'Visible line to withdraw'));
  publish(scene, caption('opening', 1, 0, 2300, 'Replacement visible line'));
  await poll(scene, url);
  await poll(scene, url, 'stage-screen');
  const replacement = savedState(scene, 'stage-screen').captions[0];
  withdraw(scene, 2);

  // `screen` really applies the withdrawal and reports it.
  await poll(scene, url);
  await report(scene, url);
  // `stage-screen` fetched the withdrawal but discarded it.  Its local file
  // still names position 2 and the still-visible replacement, so it can only
  // produce an honest report for the old position, never for the withdrawal.
  const stale = savedState(scene, 'stage-screen');
  const rewound = { ...stale, cursor: { after: 2, token: playbackToken(scene.trust.digest, MAIN, 2) },
    mode: 'apply', captions: [replacement] };
  rewound.applied = appliedDigest(MAIN, rewound.captions);
  writeFileSync(statePath(scene, 'stage-screen'), JSON.stringify(rewound) + '\n', { mode: 0o600 });
  await report(scene, url, 'stage-screen', 'stale-report');
  const check = acknowledgement(scene, 2);
  assert.equal(check.complete, false);
  assert.deepEqual(check.pending, ['stage-screen']);
  assert.equal(check.devices.find(item => item.principal === 'screen').state, 'confirmed');
  assert.equal(check.devices.find(item => item.principal === 'stage-screen').sequence, 2);
});

test('a screen that applied but lost its report is completed only when the real report arrives', async t => {
  const scene = createFixture(t, { now: Date.now() });
  const url = await scene.open();
  publish(scene, caption('opening', 0, 0, 2300, 'Visible line to withdraw'));
  publish(scene, caption('opening', 1, 0, 2300, 'Replacement visible line'));
  await poll(scene, url);
  await poll(scene, url, 'stage-screen');
  withdraw(scene, 2);
  // Both screens apply the withdrawal locally; only `screen`'s report lands.
  await poll(scene, url);
  await poll(scene, url, 'stage-screen');
  await report(scene, url);
  const check = acknowledgement(scene, 2);
  assert.equal(check.complete, false);
  assert.deepEqual(check.pending, ['stage-screen']);
  assert.equal(check.devices.find(item => item.principal === 'stage-screen').state, 'awaiting');
  // The gateway restarts; durable evidence survives and the screen re-submits
  // the real report from the state it actually applied.
  const restarted = await scene.restart();
  await poll(scene, restarted, 'screen');
  await report(scene, restarted, 'stage-screen', 'recovered-report');
  const done = acknowledgement(scene, 2);
  assert.equal(done.complete, true);
  assert.deepEqual(done.pending, []);
  assert.deepEqual(done.devices.map(item => [item.principal, item.state]),
    [['screen', 'confirmed'], ['stage-screen', 'confirmed']]);
  assert.equal(scene.audit().applied, 2);
  // The unrelated room keeps accepting ordinary playback throughout.
  const side = scene.act('other-screen', SIDE, 'playback', { after: null, token: null }).result;
  assert.equal(side.mode, 'replace');
  assert.deepEqual(side.captions, []);
});

test('another device or an older confirmation never substitutes for the current withdrawal', async t => {
  const scene = createFixture(t, { now: Date.now() });
  const url = await scene.open();
  publish(scene, caption('opening', 0, 0, 2300, 'Visible line to withdraw'));
  await poll(scene, url);
  await poll(scene, url, 'stage-screen');
  // Both confirm the first position; that earlier withdrawal is not a
  // withdrawal this check can cite.
  await report(scene, url);
  await report(scene, url, 'stage-screen');
  assert.throws(() => acknowledgement(scene, 1), { code: 'withdrawal-missing' });
  // A later replacement and withdrawal reuse neither confirmation.
  publish(scene, caption('opening', 1, 0, 2300, 'Replacement visible line'));
  withdraw(scene, 2);
  const check = acknowledgement(scene, 2);
  assert.equal(check.complete, false);
  assert.deepEqual(check.pending.sort(), ['screen', 'stage-screen']);
  assert.equal(check.devices.every(item => item.sequence === 1), true);
});

test('a report is bound to this device, this room and this exact position', async t => {
  const scene = createFixture(t, { now: Date.now() });
  const url = await scene.open();
  publish(scene, caption('opening', 0, 0, 2300, 'Only synthetic line'));
  const local = await poll(scene, url);
  const body = { after: local.cursor.after, token: local.cursor.token, mode: 'apply',
    digest: appliedDigest(MAIN, local.captions) };
  assert.equal(scene.act('screen', MAIN, 'applied', body).result.current, true);
  assert.throws(() => scene.act('screen', MAIN, 'applied', { ...body, digest: '0'.repeat(64) }),
    { code: 'applied-state' });
  assert.throws(() => scene.act('screen', MAIN, 'applied', { ...body, after: 0,
    token: playbackToken(scene.trust.digest, MAIN, 0) }), { code: 'applied-state' });
  assert.throws(() => scene.act('screen', MAIN, 'applied', { ...body,
    token: playbackToken(scene.trust.digest, SIDE, 1) }), { code: 'applied-token' });
  // Another device's report is recorded under that device, not the reporter's
  // identity; the same body forwarded by stage-screen is stage-screen's claim.
  assert.equal(scene.act('stage-screen', MAIN, 'applied', body).result.principal, 'stage-screen');
  // The player role is required.
  assert.throws(() => scene.act('manager', MAIN, 'applied', body), { code: 'forbidden' });
  assert.throws(() => scene.act('screen', MAIN, 'applied', { ...body, mode: 'replace' }),
    { code: 'applied-conflict' });
});

test('a screen beyond the incremental window reconverges by replacement and then confirms', async t => {
  const scene = createFixture(t, { now: Date.now(), retention: 1 });
  const url = await scene.open();
  publish(scene, caption('opening', 0, 0, 2300, 'Line one'));
  await poll(scene, url);
  await poll(scene, url, 'stage-screen');
  publish(scene, caption('opening', 1, 0, 2300, 'Line two'));
  publish(scene, caption('opening', 2, 0, 2300, 'Line three'));
  withdraw(scene, 3);
  // `stage-screen` slept past the window and receives a full replacement.
  const replacement = await poll(scene, url, 'stage-screen');
  assert.equal(replacement.mode, 'replace');
  assert.equal(replacement.cursor.after, 4);
  assert.deepEqual(replacement.captions, []);
  await poll(scene, url);
  // A report from the replacement is valid evidence for the position it names.
  await report(scene, url);
  await report(scene, url, 'stage-screen', 'recovered-stage');
  const check = acknowledgement(scene, 3);
  assert.equal(check.complete, true);
  assert.equal(check.sequence, 4);
});

test('operator evidence is paged from recorded reports without caption bodies', async t => {
  const scene = createFixture(t, { now: Date.now() });
  const url = await scene.open();
  publish(scene, caption('opening', 0, 0, 2300, 'Withheld synthetic line'));
  await poll(scene, url);
  await poll(scene, url, 'stage-screen');
  await report(scene, url, 'screen', 'first-report');
  await report(scene, url, 'stage-screen', 'second-report');
  const first = scene.act('manager', MAIN, 'evidence', { after: 0, limit: 1 }).result;
  assert.equal(first.evidence[0].principal, 'screen');
  assert.equal(first.evidence[0].sequence, 1);
  assert.ok(first.hasMore);
  const next = scene.act('manager', MAIN, 'evidence', { after: first.next, limit: 1 }).result;
  assert.equal(next.evidence[0].principal, 'stage-screen');
  assert.ok(!JSON.stringify(first).includes('Withheld'));
  assert.throws(() => scene.act('manager', MAIN, 'evidence', { after: 99, limit: 1 }), { code: 'cursor' });
});

test('a blocked device stops holding the withdrawal and is reported separately', async t => {
  const scene = createFixture(t, { now: Date.now() });
  const url = await scene.open();
  publish(scene, caption('opening', 0, 0, 2300, 'Visible line to withdraw'));
  publish(scene, caption('opening', 1, 0, 2300, 'Replacement visible line'));
  await poll(scene, url);
  await poll(scene, url, 'stage-screen');
  withdraw(scene, 2);
  await poll(scene, url);
  await report(scene, url);
  scene.act('manager', MAIN, 'block', { principal: 'stage-screen', reason: 'lost-device' });
  const check = acknowledgement(scene, 2);
  assert.equal(check.complete, true);
  assert.deepEqual(check.pending, []);
  assert.equal(check.devices.map(item => item.principal).join(), 'screen');
  assert.deepEqual(check.blocked.map(item => [item.principal, item.state]),
    [['stage-screen', 'blocked']]);
});
