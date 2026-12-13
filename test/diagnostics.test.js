'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CHANNEL_OPEN_FAILURE, STAGES, annotate, diagnose, safeHost } = require('../src/core/diagnostics');

const server = {
  kind: 'server', name: 'GPU Server', host: 'gpu.example.com', port: 22, username: 'ubuntu', authMode: 'key', keyPath: '~/.ssh/id_ed25519',
};

function errorWith(message, fields = {}) {
  return Object.assign(new Error(message), fields);
}

function commands(diagnosis) {
  return diagnosis.steps.filter((step) => step.command).map((step) => step.command);
}

test('a local port conflict names the port and a platform-specific owner lookup', () => {
  const error = errorWith('listen EADDRINUSE: address already in use 127.0.0.1:18000', { code: 'EADDRINUSE' });
  const windows = diagnose(error, { stage: STAGES.LOCAL_LISTEN, platform: 'win32', localName: 'Laptop', bindHost: '127.0.0.1', port: 18000 });
  assert.equal(windows.id, 'local-port-in-use');
  assert.match(windows.title, /Port 18000 is already in use on Laptop/);
  assert.ok(commands(windows).some((command) => command.startsWith('Get-NetTCPConnection -LocalPort 18000')));
  assert.equal(windows.detail, error.message);

  const linux = diagnose(error, { stage: STAGES.LOCAL_LISTEN, platform: 'linux', bindHost: '127.0.0.1', port: 18000 });
  assert.deepEqual(commands(linux), ["ss -ltnp 'sport = :18000'"]);
});

test('EACCES on Windows points at reserved port ranges, elsewhere at privileged ports', () => {
  const error = errorWith('listen EACCES: permission denied 127.0.0.1:50000', { code: 'EACCES' });
  const windows = diagnose(error, { stage: STAGES.LOCAL_LISTEN, platform: 'win32', bindHost: '127.0.0.1', port: 50000 });
  assert.equal(windows.id, 'local-port-reserved');
  assert.ok(commands(windows).includes('netsh interface ipv4 show excludedportrange protocol=tcp'));
  assert.equal(diagnose(error, { stage: STAGES.LOCAL_LISTEN, platform: 'linux', bindHost: '0.0.0.0', port: 80 }).id, 'local-port-privileged');
});

test('a refused remote bind lists the likely server-side causes', () => {
  const error = errorWith('Unable to bind to 127.0.0.1:8080');
  const diagnosis = diagnose(error, { stage: STAGES.REMOTE_LISTEN, platform: 'win32', node: server, bindHost: '127.0.0.1', port: 8080 });
  assert.equal(diagnosis.id, 'remote-listen-refused');
  const listed = commands(diagnosis);
  assert.ok(listed.includes("sudo ss -ltnp 'sport = :8080'"));
  assert.ok(listed.some((command) => command.includes('allowtcpforwarding')));
  assert.ok(diagnosis.steps.every((step) => !step.command || step.where === 'On GPU Server (Linux shell)'));

  const privileged = diagnose(errorWith('Unable to bind to 0.0.0.0:80'), { stage: STAGES.REMOTE_LISTEN, node: server, bindHost: '0.0.0.0', port: 80 });
  assert.ok(privileged.steps.some((step) => /Port 80 is privileged/.test(step.text)));
});

test('SSH channel-open failures are told apart by their RFC 4254 reason code', () => {
  const context = { stage: STAGES.DIAL, node: server, targetHost: '127.0.0.1', targetPort: 8000 };
  const prohibited = diagnose(errorWith('(SSH) Channel open failure: administratively prohibited', { reason: CHANNEL_OPEN_FAILURE.ADMINISTRATIVELY_PROHIBITED }), context);
  assert.equal(prohibited.id, 'dial-prohibited');
  const refused = diagnose(errorWith('(SSH) Channel open failure: Connection refused', { reason: CHANNEL_OPEN_FAILURE.CONNECT_FAILED }), context);
  assert.equal(refused.id, 'dial-refused');
  assert.match(refused.title, /Nothing is listening at 127\.0\.0\.1:8000 on GPU Server/);
  assert.ok(commands(refused).includes("sudo ss -ltnp 'sport = :8000'"));
});

test('a refused local target is diagnosed on this computer', () => {
  const error = errorWith('connect ECONNREFUSED 127.0.0.1:8000', { code: 'ECONNREFUSED' });
  const diagnosis = diagnose(error, { stage: STAGES.DIAL, platform: 'linux', localName: 'Laptop', node: { kind: 'local', name: 'Laptop' }, targetHost: '127.0.0.1', targetPort: 8000 });
  assert.equal(diagnosis.id, 'dial-refused');
  assert.match(diagnosis.title, /on Laptop$/);
  assert.ok(commands(diagnosis).includes('nc -vz 127.0.0.1 8000'));
});

test('SSH failures map to specific causes', () => {
  const cases = [
    [errorWith('All configured authentication methods failed', { level: 'client-authentication' }), 'ssh-auth-rejected'],
    [errorWith('Host denied (verification failed)'), 'ssh-host-key-changed'],
    [errorWith('x', { code: 'HOST_KEY_MISMATCH', offeredFingerprint: 'SHA256:abc' }), 'ssh-host-key-changed'],
    [errorWith('Cannot parse privateKey: Encrypted private OpenSSH key detected, but no passphrase given'), 'ssh-key-passphrase-missing'],
    [errorWith('Cannot parse privateKey: OpenSSH key integrity check failed -- bad passphrase?'), 'ssh-key-passphrase-wrong'],
    [errorWith('Cannot parse privateKey: Unsupported key format'), 'ssh-key-unsupported'],
    [errorWith('Could not read the SSH private key: ENOENT', { code: 'KEY_READ_FAILED' }), 'ssh-key-unreadable'],
    [errorWith('No running SSH agent was found.', { code: 'MISSING_AGENT' }), 'ssh-agent-unavailable'],
    [errorWith('No SSH password is stored.', { code: 'MISSING_PASSWORD' }), 'ssh-password-missing'],
    [errorWith('getaddrinfo ENOTFOUND gpu.example.com', { code: 'ENOTFOUND', level: 'client-socket' }), 'ssh-host-not-found'],
    [errorWith('connect ECONNREFUSED 10.0.0.5:22', { code: 'ECONNREFUSED', level: 'client-socket' }), 'ssh-port-refused'],
    [errorWith('Timed out while waiting for handshake', { level: 'client-timeout' }), 'ssh-unreachable'],
    [errorWith('Something unexpected'), 'ssh-connection-failed'],
  ];
  for (const [error, id] of cases) {
    assert.equal(diagnose(error, { stage: STAGES.SSH, platform: 'win32', node: server }).id, id, error.message);
  }
  const changed = diagnose(errorWith('x', { code: 'HOST_KEY_MISMATCH', offeredFingerprint: 'SHA256:abc' }), { stage: STAGES.SSH, node: server });
  assert.ok(changed.steps.some((step) => step.text.includes('SHA256:abc')));
});

test('SSH errors raised while listening or dialing fall back to the SSH diagnosis', () => {
  const auth = errorWith('All configured authentication methods failed', { level: 'client-authentication' });
  assert.equal(diagnose(auth, { stage: STAGES.REMOTE_LISTEN, node: server, bindHost: '127.0.0.1', port: 8080 }).id, 'ssh-auth-rejected');
  assert.equal(diagnose(auth, { stage: STAGES.DIAL, node: server, targetHost: '127.0.0.1', targetPort: 8000 }).id, 'ssh-auth-rejected');
});

test('agent guidance follows the local platform', () => {
  const error = errorWith('No running SSH agent was found.', { code: 'MISSING_AGENT' });
  assert.ok(commands(diagnose(error, { stage: STAGES.SSH, platform: 'win32', node: server })).includes('Get-Service ssh-agent'));
  assert.ok(commands(diagnose(error, { stage: STAGES.SSH, platform: 'linux', node: server })).some((command) => command.includes('SSH_AUTH_SOCK')));
});

test('a dropped SSH connection names the affected servers', () => {
  const diagnosis = diagnose(new Error('A required SSH connection was lost.'), { stage: STAGES.SSH_LOST, nodes: [server] });
  assert.equal(diagnosis.id, 'ssh-lost');
  assert.match(diagnosis.title, /GPU Server/);
});

test('untrusted hosts and ports never reach a copyable command', () => {
  assert.equal(safeHost('gpu.example.com'), 'gpu.example.com');
  assert.equal(safeHost('[2001:db8::1]'), '[2001:db8::1]');
  assert.equal(safeHost('x; rm -rf ~'), '<host>');
  assert.equal(safeHost('$(whoami)'), '<host>');
  const diagnosis = diagnose(errorWith('connect ECONNREFUSED', { code: 'ECONNREFUSED' }), {
    stage: STAGES.DIAL, platform: 'linux', node: { kind: 'local', name: 'Laptop' }, targetHost: 'evil.example;reboot', targetPort: '80 && reboot',
  });
  for (const command of commands(diagnosis)) {
    assert.doesNotMatch(command, /reboot/);
  }
  const keyed = diagnose(errorWith('All configured authentication methods failed', { level: 'client-authentication' }), {
    stage: STAGES.SSH, platform: 'linux', node: { ...server, keyPath: '/tmp/k"; reboot; "' },
  });
  for (const command of commands(keyed)) assert.doesNotMatch(command, /reboot/);
});

test('annotate keeps the innermost context', () => {
  const error = annotate(new Error('inner'), { stage: STAGES.DIAL });
  annotate(error, { stage: STAGES.SSH });
  assert.equal(error.diagnosticContext.stage, STAGES.DIAL);
  assert.equal(annotate('plain', { stage: STAGES.SSH }).message, 'plain');
});

test('an unknown stage still yields a usable diagnosis', () => {
  const diagnosis = diagnose(new Error('boom'));
  assert.equal(diagnosis.id, 'unknown');
  assert.equal(diagnosis.detail, 'boom');
});
