import { deepStrictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { getDashboardCommitSha, hasWarningDiagnostic, shouldDisableGitAutocrlf } from './community_health.ts';

test('hasWarningDiagnostic detects warning lines with four digit codes', () => {
  deepStrictEqual(hasWarningDiagnostic('ok\nWarning: [1234], unused variable\n'), true);
  deepStrictEqual(hasWarningDiagnostic('Warning: [0000] something\n'), true);
});

test('hasWarningDiagnostic ignores non-leading or malformed warning codes', () => {
  deepStrictEqual(hasWarningDiagnostic('note: Warning: [1234], nested text\n'), false);
  deepStrictEqual(hasWarningDiagnostic('Warning: [123], too short\n'), false);
  deepStrictEqual(hasWarningDiagnostic('Warning: [12345], too long\n'), false);
});

test('shouldDisableGitAutocrlf only enables the git setting on Windows', () => {
  deepStrictEqual(shouldDisableGitAutocrlf('win32'), true);
  deepStrictEqual(shouldDisableGitAutocrlf('linux'), false);
  deepStrictEqual(shouldDisableGitAutocrlf('darwin'), false);
});

test('getDashboardCommitSha prefers GITHUB_SHA', async () => {
  const previous = process.env.GITHUB_SHA;
  process.env.GITHUB_SHA = '  abc123  ';
  try {
    deepStrictEqual(await getDashboardCommitSha(), 'abc123');
  } finally {
    if (previous === undefined) {
      delete process.env.GITHUB_SHA;
    } else {
      process.env.GITHUB_SHA = previous;
    }
  }
});
