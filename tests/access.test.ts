import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { decide, readAccessKeys, readEnforceMode, routeLevel, levelFromAuthorization } from '../src/access.js';

const KEYS = {
  PIAGENT_KEY_VIEW: 'key-view',
  PIAGENT_KEY_CONTENT_CREATION: 'key-content',
  PIAGENT_KEY_OPERATE: 'key-operate',
  PIAGENT_KEY_SETUP: 'key-setup',
  PIAGENT_KEY_ADMIN: 'key-admin',
};

async function appFor(mode: 'off' | 'log' | 'on') {
  const agentsFilePath = join(tmpdir(), `piagent-access-${process.pid}-${Date.now()}-${mode}.json`);
  const { app } = await createApp({ agentsFilePath, access: { mode, keys: readAccessKeys(KEYS, 'PIAGENT') } });
  return app;
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

test('piagent access: flag, keys, classes', () => {
  assert.equal(readEnforceMode({}, 'PIAGENT'), 'off');
  const keys = readAccessKeys(KEYS, 'PIAGENT');
  assert.equal(levelFromAuthorization('Bearer key-setup', keys), 'setup');
  assert.equal(routeLevel('POST', '/api/v1/agents/:id/chat'), 'operate');
  assert.equal(routeLevel('DELETE', '/api/v1/agents/:id'), 'setup');
  assert.equal(decide('POST', '/api/v1/agents/:id/chat', 'Bearer key-view', keys).status, 403);
});

test('piagent access off and log: unchanged for the caller', async (t) => {
  const off = await appFor('off');
  t.after(() => off.close());
  assert.equal((await off.inject({ method: 'GET', url: '/api/v1/agents' })).statusCode, 200);
  const log = await appFor('log');
  t.after(() => log.close());
  assert.equal((await log.inject({ method: 'GET', url: '/api/v1/agents' })).statusCode, 200);
});

test('piagent access on: levels enforced, health open', async (t) => {
  const app = await appFor('on');
  t.after(() => app.close());
  assert.equal((await app.inject({ method: 'GET', url: '/health' })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/agents' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/agents', headers: bearer('key-view') })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/agents/x/chat', headers: bearer('key-content'), payload: {} })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/v1/agents/x', headers: bearer('key-operate') })).statusCode, 403);
  const ok = await app.inject({ method: 'POST', url: '/api/v1/agents/x/stop', headers: bearer('key-operate') });
  assert.notEqual(ok.statusCode, 401);
  assert.notEqual(ok.statusCode, 403);
});
