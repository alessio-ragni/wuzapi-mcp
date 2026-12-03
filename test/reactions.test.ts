import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Archive } from '../src/archive/archive.ts';
import { run } from '../src/cli.ts';
import { reactionFromEvent } from '../src/ingest/normalize.ts';
import { handleEvent } from '../src/ingest/webhook.ts';
import { messageLine } from '../src/tools/format.ts';
import type { Wuzapi } from '../src/wuzapi/client.ts';
import { ALICE, ALICE_LID, GROUP, ME, liveText } from './fixtures.ts';

const noHooks = { onPaired: () => {}, onLoggedOut: () => {} };

/** Someone reacts to a message in a group; an empty emoji takes it back. */
function liveReaction(opts: { target: string; emoji: string; sender?: string; senderAlt?: string; fromMe?: boolean; at?: string }) {
  return {
    Info: {
      Chat: GROUP,
      Sender: opts.sender ?? (opts.fromMe ? ME : ALICE),
      ...(opts.senderAlt ? { SenderAlt: opts.senderAlt } : {}),
      IsFromMe: opts.fromMe ?? false,
      IsGroup: true,
      ID: `R-${opts.target}-${opts.emoji}`,
      Timestamp: opts.at ?? '2026-01-02T11:00:00Z',
    },
    Message: { reactionMessage: { key: { remoteJID: GROUP, fromMe: true, ID: opts.target }, text: opts.emoji } },
  };
}

test('a reaction is recognised, filed under the phone number when the sender is a LID', () => {
  const r = reactionFromEvent(liveReaction({ target: 'M1', emoji: '👍', sender: ALICE_LID, senderAlt: ALICE }));
  assert.deepEqual(r, { chatJid: GROUP, targetId: 'M1', reactorJid: ALICE, emoji: '👍', timestamp: 1767351600 });
  assert.equal(reactionFromEvent(liveText({ id: 'X', text: 'hi' })), null);
});

test('reactions are stored, replaced, taken back, and shown on the message line', () => {
  const a = new Archive(':memory:');
  a.claimAccount(ME);
  handleEvent(a, { type: 'Message', event: liveText({ id: 'M1', chat: GROUP, fromMe: true, text: 'Paper tonight' }) }, noHooks);
  assert.equal(handleEvent(a, { type: 'Message', event: liveReaction({ target: 'M1', emoji: '👍' }) }, noHooks), 'message: reaction stored');
  handleEvent(a, { type: 'Message', event: liveReaction({ target: 'M1', emoji: '✅', fromMe: true, at: '2026-01-02T11:01:00Z' }) }, noHooks);
  assert.deepEqual(a.reactionsFor('M1', GROUP).map((r) => [r.reactorJid, r.emoji]), [[ALICE, '👍'], [ME, '✅']]);
  assert.match(messageLine(a, a.getMessage('M1', GROUP)!), /\[reactions: 👍 .+, ✅ Me\]/);
  // An older event does not undo a newer one.
  assert.equal(handleEvent(a, { type: 'Message', event: liveReaction({ target: 'M1', emoji: '', at: '2026-01-02T10:59:00Z' }) }, noHooks), 'message: older reaction');
  assert.equal(handleEvent(a, { type: 'Message', event: liveReaction({ target: 'M1', emoji: '', at: '2026-01-02T11:02:00Z' }) }, noHooks), 'message: reaction removed');
  assert.deepEqual(a.reactionsFor('M1').map((r) => r.reactorJid), [ME]);
  a.wipe();
  assert.equal(a.reactionsFor('M1').length, 0);
});

test('the command line sends and files a message, then reads its reactions and the replies', async () => {
  const a = new Archive(':memory:');
  a.claimAccount(ME);
  const sentTo: string[] = [];
  const fake = { sendText: async (to: string) => (sentTo.push(to), { Id: 'S1', Timestamp: 1767351000 }) } as unknown as Wuzapi;
  assert.deepEqual(await run(['send', '--to', GROUP, '--text', 'Paper tonight'], a, () => fake), { id: 'S1', chat: GROUP, timestamp: 1767351000 });
  assert.deepEqual(sentTo, [GROUP]);
  assert.equal(a.getMessage('S1', GROUP)?.fromMe, true);
  handleEvent(a, { type: 'Message', event: liveReaction({ target: 'S1', emoji: '👍' }) }, noHooks);
  assert.deepEqual(await run(['reactions', '--message', 'S1', '--chat', GROUP], a, () => fake), [{ reactor: ALICE, me: false, emoji: '👍', timestamp: 1767351600 }]);
  handleEvent(a, { type: 'Message', event: liveText({ id: 'M2', chat: GROUP, text: 'done', at: '2026-01-02T11:05:00Z' }) }, noHooks);
  const messages = (await run(['messages', '--chat', GROUP, '--after', '1767351000'], a, () => fake)) as { id: string }[];
  assert.deepEqual(messages.map((m) => m.id), ['S1', 'M2']);
  await assert.rejects(run(['nope'], a, () => fake), /usage/);
});
