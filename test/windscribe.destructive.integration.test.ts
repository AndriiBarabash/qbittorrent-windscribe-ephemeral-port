/**
 * Destructive live integration test for the Windscribe port-forwarding write
 * endpoints: POST (create) and DELETE (delete) EphPortForwarding.
 *
 * This MUTATES your Windscribe account, so it only runs when RUN_DESTRUCTIVE is
 * set. It performs a create/delete round trip and, via an `after` hook, leaves
 * the account in the normal desired state (a matching ephemeral port present).
 *
 * Run with:  RUN_DESTRUCTIVE=1 yarn test   (or: yarn test:destructive)
 */
import {after, before, describe, it} from 'node:test';
import assert from 'node:assert/strict';
import type {WindscribeClient} from '../src/WindscribeClient.js';
import {hasWindscribeCreds, newWindscribeClient, runDestructive} from './helpers.js';

const skip = !hasWindscribeCreds
  ? 'WINDSCRIBE_USERNAME/PASSWORD not set'
  : !runDestructive
    ? 'set RUN_DESTRUCTIVE=1 to run (mutates your Windscribe ephemeral port)'
    : false;

describe('Windscribe port forwarding — write (destructive, live)', {skip}, () => {
  let client: WindscribeClient;

  before(() => {
    client = newWindscribeClient();
  });

  it('creates a matching ephemeral port (POST EphPortForwarding)', async () => {
    // Start from a clean slate so we exercise a real creation.
    const current = await client.getPortForwardingInfo();
    if (current) {
      await client.removeEphemeralPort(current.id);
    }

    const created = await client.requestMatchingEphemeralPort();
    assert.ok(created.startTs > 0, 'created port should have a creation time');
    assert.equal(created.ports[0], created.ports[1], 'created port should be a matching one');

    // Confirm it is visible via the read endpoint too.
    const readback = await client.getPortForwardingInfo();
    assert.equal(readback?.ports[0], created.ports[0], 'read-back port should match the created port');
  });

  it('deletes the ephemeral port (DELETE EphPortForwarding)', async () => {
    const current = await client.getPortForwardingInfo();
    assert.ok(current, 'a port should exist before deleting it');
    await client.removeEphemeralPort(current.id);

    const afterDelete = await client.getPortForwardingInfo();
    assert.equal(afterDelete, null, 'port should be gone after delete');
  });

  // Leave the account the way the app expects it: with a matching port active.
  after(async () => {
    if (!client || skip) {
      return;
    }
    const state = await client.getPortForwardingInfo();
    if (!state) {
      await client.requestMatchingEphemeralPort();
    }
  });
});
