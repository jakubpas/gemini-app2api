import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

import { createPiErrorLogger } from '../extensions/pi/error-log.js';
import {
  geminiModel,
  isolatedPiEnv,
  makeDirectProviderHandler,
} from './helpers/pi-extension-helpers.mjs';

test('Pi error logger writes private sanitized JSONL with history correlation', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-error-log-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'errors.jsonl');
  const error = Object.assign(new Error('raw prompt must not be logged'), {
    code: 'NON_MONOTONIC_NATIVE_RESPONSE',
    status: 502,
    nativeEvidence: {
      phase: 'decode',
      nonMonotonicSite: 'snapshot_stream',
      snapshotPriorBytes: 4096,
      snapshotNextBytes: 2048,
      upstreamMessage: 'See https://example.com and user@example.com with ya29.secret',
      rawPrompt: 'private prompt',
    },
  });
  const handler = makeDirectProviderHandler(
    async () => { throw error; },
    { env: isolatedPiEnv({ GEMINI_PI_ERROR_LOG: filePath }) },
  );

  const result = await handler.streamSimple(
    geminiModel('gemini-auto'),
    { messages: [{ role: 'user', content: 'private prompt', timestamp: 1 }] },
    { apiKey: 'fixture-token', sessionId: 'session-test-123' },
  ).result();
  assert.equal(result.stopReason, 'error');

  const raw = fs.readFileSync(filePath, 'utf8');
  const entry = JSON.parse(raw.trim());
  assert.equal(entry.sessionId, 'session-test-123');
  assert.match(entry.turnId, /^[0-9a-f-]{36}$/);
  assert.equal(entry.code, 'NON_MONOTONIC_NATIVE_RESPONSE');
  assert.equal(entry.nativeEvidence.nonMonotonicSite, 'snapshot_stream');
  assert.doesNotMatch(raw, /private prompt|raw prompt|example\.com|user@example\.com|ya29\.secret|fixture-token/);
  assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
});

test('Pi error logger rotates at 1 MiB and retains three files', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-error-rotate-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'errors.jsonl');
  const logger = createPiErrorLogger({ env: { GEMINI_PI_ERROR_LOG: filePath } });

  fs.writeFileSync(filePath, Buffer.alloc(1024 * 1024), { mode: 0o600 });
  logger.write({ error: { code: 'NATIVE_TURN_FAILED', status: 502 }, model: 'gemini-auto', attempt: 1 });

  assert.equal(fs.existsSync(`${filePath}.1`), true);
  assert.equal(fs.statSync(`${filePath}.1`).size, 1024 * 1024);
  assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8').trim()).code, 'NATIVE_TURN_FAILED');
});
