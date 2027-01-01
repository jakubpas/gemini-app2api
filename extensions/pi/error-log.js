import fs from 'node:fs';
import path from 'node:path';

import { safeNativeEvidence } from '../../src/gateway/native-evidence.mjs';

const MAX_LOG_BYTES = 1024 * 1024;
const RETAINED_LOGS = 3;
const CODE_RE = /^[A-Z0-9_]{1,80}$/;
const ID_RE = /^[A-Za-z0-9._:-]{1,160}$/;

function safeInteger(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

function safeId(value) {
  return typeof value === 'string' && ID_RE.test(value) ? value : null;
}

function assertRegularFile(filePath) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Refusing non-regular error log path: ${filePath}`);
  }
  return stat;
}

function ensurePrivateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Error log directory must be a real directory');
  }
  fs.chmodSync(directory, 0o700);
}

function rotateIfNeeded(filePath) {
  const stat = assertRegularFile(filePath);
  if (!stat || stat.size < MAX_LOG_BYTES) return;
  for (let index = RETAINED_LOGS; index >= 1; index--) {
    const destination = `${filePath}.${index}`;
    const destinationStat = assertRegularFile(destination);
    if (index === RETAINED_LOGS && destinationStat) fs.unlinkSync(destination);
    const source = index === 1 ? filePath : `${filePath}.${index - 1}`;
    if (assertRegularFile(source)) fs.renameSync(source, destination);
  }
}

export function createPiErrorLogger({ env = process.env, stderr = process.stderr } = {}) {
  const configured = typeof env?.GEMINI_PI_ERROR_LOG === 'string'
    ? env.GEMINI_PI_ERROR_LOG.trim()
    : '';
  if (!configured || configured === '0') return { write() {} };

  const filePath = path.resolve(configured);
  let warned = false;
  const warn = (error) => {
    if (warned) return;
    warned = true;
    try {
      stderr?.write?.(`gemini-app: error logging disabled: ${error?.message || String(error)}\n`);
    } catch {}
  };

  return {
    write({
      error,
      model,
      sessionId,
      turnId,
      responseId,
      attempt,
      retryScheduled = false,
      salvaged = false,
      durationMs,
    }) {
      try {
        const directory = path.dirname(filePath);
        ensurePrivateDirectory(directory);
        rotateIfNeeded(filePath);
        const entry = {
          timestamp: new Date().toISOString(),
          model: safeId(model),
          sessionId: safeId(sessionId),
          turnId: safeId(turnId),
          responseId: safeId(responseId),
          code: typeof error?.code === 'string' && CODE_RE.test(error.code) ? error.code : 'UNKNOWN_ERROR',
          status: safeInteger(error?.status, 400, 599),
          attempt: safeInteger(attempt, 1, 64),
          retryScheduled: retryScheduled === true,
          salvaged: salvaged === true,
          durationMs: safeInteger(durationMs, 0, 24 * 60 * 60 * 1000),
          nativeEvidence: safeNativeEvidence(error?.nativeEvidence),
        };
        const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND |
          (fs.constants.O_NOFOLLOW || 0);
        const fd = fs.openSync(filePath, flags, 0o600);
        try {
          fs.writeSync(fd, `${JSON.stringify(entry)}\n`);
          fs.fchmodSync(fd, 0o600);
        } finally {
          fs.closeSync(fd);
        }
      } catch (error) {
        warn(error);
      }
    },
  };
}
