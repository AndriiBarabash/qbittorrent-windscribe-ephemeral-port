/**
 * Live integration test for the Windscribe flow: login -> port read. Each stage is its own test, so a failure points straight at the call
 * that broke. Read-only: it never creates, deletes, or changes a port.
 *
 * Requires WINDSCRIBE_USERNAME / WINDSCRIBE_PASSWORD (and WINDSCRIBE_TOTP_SECRET
 * if the account uses 2FA); the suite skips itself otherwise.
 */
import {before, describe, it} from 'node:test';
import assert from 'node:assert/strict';
import type {WindscribeClient} from '../src/WindscribeClient.js';
import {hasWindscribeCreds, newWindscribeClient} from './helpers.js';

describe('Windscribe (live)', {skip: hasWindscribeCreds ? false : 'WINDSCRIBE_USERNAME/PASSWORD not set'}, () => {
  let client: WindscribeClient;

  before(() => {
    client = newWindscribeClient();
  });

  it('logs in via api.windscribe.com', async () => {
    const sessionHash = await client.verifyLogin();
    // session_auth_hash looks like userId:sessionType:issuedAt:...
    assert.match(sessionHash, /^\d+:\d+:\d+:/, `unexpected session hash: ${sessionHash}`);
  });

  it('reads the port-forwarding state (GET EphPortForwarding)', async () => {
    const info = await client.getPortForwardingInfo();
    if (info) {
      assert.ok(info.id, 'an active port should have an id');
      assert.ok(info.startTs > 0, 'an active port should have a creation time');
      assert.ok(info.ports.every(port => port > 0), 'an active port should expose both port numbers');
    }
  });
});
