'use strict';

// Turns a route or SSH failure into an explanation a user can act on:
// a short title, the most likely cause, and ordered steps, some with a
// copyable command. Commands are read-only checks unless a step says
// otherwise, and only validated hosts and ports are interpolated so a
// copied command can never carry shell syntax from configuration or from a
// SOCKS client's requested destination.

const STAGES = Object.freeze({
  SSH: 'ssh',
  SSH_LOST: 'ssh-lost',
  LOCAL_LISTEN: 'local-listen',
  REMOTE_LISTEN: 'remote-listen',
  DIAL: 'dial',
});

// SSH_MSG_CHANNEL_OPEN_FAILURE reason codes (RFC 4254 section 5.1).
const CHANNEL_OPEN_FAILURE = Object.freeze({
  ADMINISTRATIVELY_PROHIBITED: 1,
  CONNECT_FAILED: 2,
  UNKNOWN_CHANNEL_TYPE: 3,
  RESOURCE_SHORTAGE: 4,
});

const SAFE_HOST = /^[A-Za-z0-9._:%\-[\]]{1,253}$/;
const SAFE_PATH = /^[^"'`$;&|<>\r\n]{1,1024}$/;

function safeHost(value, placeholder = '<host>') {
  const text = String(value ?? '').trim();
  return SAFE_HOST.test(text) ? text : placeholder;
}

function safePort(value, placeholder = '<port>') {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? String(port) : placeholder;
}

function displayEndpoint(host, port) {
  const text = String(host ?? '');
  const shown = text.includes(':') && !text.startsWith('[') ? `[${text}]` : text;
  return `${shown}:${port}`;
}

function localShell(platform) {
  if (platform === 'win32') return 'PowerShell';
  return 'terminal';
}

function localWhere(context) {
  return `On ${context.localName} (${localShell(context.platform)})`;
}

function serverWhere(server) {
  return `On ${server?.name || 'the SSH server'} (Linux shell)`;
}

const localCommands = {
  listeners(platform, port) {
    const p = safePort(port);
    if (platform === 'win32') {
      return `Get-NetTCPConnection -LocalPort ${p} -State Listen | Select-Object LocalAddress, OwningProcess, @{n='Process';e={(Get-Process -Id $_.OwningProcess).ProcessName}}`;
    }
    if (platform === 'darwin') return `lsof -nP -iTCP:${p} -sTCP:LISTEN`;
    return `ss -ltnp 'sport = :${p}'`;
  },
  reach(platform, host, port) {
    const h = safeHost(host);
    const p = safePort(port);
    if (platform === 'win32') return `Test-NetConnection ${h} -Port ${p}`;
    return `nc -vz ${h} ${p}`;
  },
  resolve(platform, host) {
    const h = safeHost(host);
    if (platform === 'win32') return `Resolve-DnsName ${h}`;
    if (platform === 'darwin') return `dscacheutil -q host -a name ${h}`;
    return `getent hosts ${h}`;
  },
  addresses(platform) {
    if (platform === 'win32') return 'Get-NetIPAddress | Select-Object IPAddress, InterfaceAlias';
    if (platform === 'darwin') return 'ifconfig | grep inet';
    return 'ip -brief address';
  },
  sshVerbose(server) {
    const port = safePort(server?.port || 22, '22');
    const user = SAFE_HOST.test(String(server?.username || '')) ? server.username : '<user>';
    const key = server?.authMode === 'key' && SAFE_PATH.test(String(server?.keyPath || ''))
      ? ` -i "${server.keyPath}"`
      : '';
    return `ssh -v${key} -p ${port} ${user}@${safeHost(server?.host)}`;
  },
};

const serverCommands = {
  listeners: (port) => `sudo ss -ltnp 'sport = :${safePort(port)}'`,
  forwardingPolicy: () => "sudo sshd -T | grep -Ei '^(allowtcpforwarding|disableforwarding|permitlisten|permitopen|gatewayports)'",
  logs: () => 'sudo journalctl -u ssh -u sshd -n 50 --no-pager',
  reach: (host, port) => `nc -vz ${safeHost(host)} ${safePort(port)}`,
  hostKeys: () => 'for key in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$key"; done',
  addresses: () => 'ip -brief address',
  sshdStatus: () => 'systemctl status ssh sshd --no-pager',
};

function result(id, title, summary, steps, error) {
  return {
    id,
    title,
    summary,
    steps: steps.filter(Boolean),
    detail: error?.message ? String(error.message) : null,
  };
}

function errorText(error) {
  return String(error?.message || '');
}

function sshDiagnosis(error, context) {
  const server = context.node || {};
  const name = server.name || 'the SSH server';
  const endpoint = displayEndpoint(server.host || '<host>', server.port || 22);
  const message = errorText(error);
  const code = error?.code;
  const platform = context.platform;
  const where = localWhere(context);
  const verbose = { text: 'Compare with a direct SSH login from this computer:', command: localCommands.sshVerbose(server), where };

  if (code === 'UNTRUSTED_HOST') {
    return result('ssh-host-unverified', `The host key of ${name} has not been verified`, 'PortPatch does not send credentials to a server until its host key is trusted.', [
      { text: `Open the settings of ${name}, select Test connection, and trust the fingerprint only after comparing it with a trusted source.` },
    ], error);
  }
  if (code === 'HOST_KEY_MISMATCH' || /host denied \(verification failed\)/i.test(message)) {
    return result('ssh-host-key-changed', `The host key of ${name} changed`, 'The server presented a different host key than the one PortPatch trusted. This happens after a server reinstall, but it can also indicate a man-in-the-middle attack, so PortPatch refuses to connect.', [
      { text: 'Ask the server administrator for the current fingerprints, or print them on the server through another trusted channel:', command: serverCommands.hostKeys(), where: serverWhere(server) },
      error?.offeredFingerprint ? { text: `The fingerprint the server presented was ${error.offeredFingerprint}.` } : null,
      { text: 'Do not trust the new key until it matches what the administrator reports.' },
    ], error);
  }
  if (code === 'MISSING_PASSWORD') {
    return result('ssh-password-missing', `No password is saved for ${name}`, 'This server uses password authentication, but no password is stored for its current address and user.', [
      { text: `Open the settings of ${name} and enter the SSH password again.` },
    ], error);
  }
  if (code === 'MISSING_KEY' || code === 'KEY_READ_FAILED') {
    const keyPath = SAFE_PATH.test(String(server.keyPath || '')) ? server.keyPath : '<key file>';
    return result('ssh-key-unreadable', 'The private key file cannot be read', `PortPatch could not read the private key configured for ${name}. The file may have moved, been renamed, or lack read permission for your account.`, [
      { text: 'Check that the file exists and is readable:', command: platform === 'win32' ? `Get-Item "${keyPath}"` : `ls -l "${keyPath}"`, where },
      { text: `Then select the correct file under Private key options in the settings of ${name}.` },
    ], error);
  }
  if (/no passphrase given/i.test(message)) {
    return result('ssh-key-passphrase-missing', 'The private key is encrypted, but no passphrase is saved', `The key configured for ${name} is protected by a passphrase that PortPatch does not have.`, [
      { text: `Open the settings of ${name}, expand Private key options, and enter the key passphrase.` },
      { text: 'Alternatively, load the key into an SSH agent once and switch the server to SSH Agent authentication.' },
    ], error);
  }
  if (/bad passphrase|invalid passphrase|integrity check failed/i.test(message)) {
    return result('ssh-key-passphrase-wrong', 'The saved key passphrase is wrong', `The private key for ${name} could not be decrypted with the saved passphrase.`, [
      { text: `Open the settings of ${name}, expand Private key options, and enter the passphrase again.` },
    ], error);
  }
  if (/cannot parse privatekey|unsupported key format|malformed .*private key/i.test(message)) {
    return result('ssh-key-unsupported', 'The private key file is not a supported key', `The file configured for ${name} is not a private key format that PortPatch can read.`, [
      { text: 'Make sure the file is the private key, not the .pub public key or a certificate.' },
      { text: 'OpenSSH and PuTTY (.ppk) private keys are supported. Convert other formats with ssh-keygen or PuTTYgen.' },
    ], error);
  }
  if (code === 'MISSING_AGENT' || /failed to connect to agent|failed to retrieve identities from agent/i.test(message)) {
    return result('ssh-agent-unavailable', 'No usable SSH agent was found', `${name} uses SSH Agent authentication, but PortPatch could not reach a running agent.`, platform === 'win32' ? [
      { text: 'Check that the OpenSSH Authentication Agent service is running:', command: 'Get-Service ssh-agent', where },
      { text: 'If it is stopped, enable and start it from an administrator PowerShell:', command: 'Get-Service ssh-agent | Set-Service -StartupType Automatic; Start-Service ssh-agent', where: `On ${context.localName} (administrator PowerShell)` },
      { text: 'Then add your key and confirm it is listed:', command: 'ssh-add; ssh-add -l', where },
      { text: 'Pageant also works if it is running and holds the key.' },
    ] : [
      { text: 'Check that an agent is reachable and holds a key:', command: 'echo "$SSH_AUTH_SOCK"; ssh-add -l', where },
      { text: 'PortPatch inherits SSH_AUTH_SOCK from the session that launched it. If you started the agent later, quit and relaunch PortPatch from that session.' },
    ], error);
  }
  if (error?.level === 'client-authentication' || /authentication methods failed/i.test(message)) {
    const credential = server.authMode === 'password'
      ? 'the saved password is wrong or password login is disabled on the server'
      : server.authMode === 'agent'
        ? 'none of the keys in your SSH agent is authorized for this user'
        : 'the public key is not in the user\'s ~/.ssh/authorized_keys on the server';
    return result('ssh-auth-rejected', `${name} rejected the login`, `The server is reachable, but it did not accept ${server.username || 'the user'}. Most likely ${credential}.`, [
      verbose,
      { text: 'The server log usually states the exact reason:', command: serverCommands.logs(), where: serverWhere(server) },
      { text: `Check the username and authentication method in the settings of ${name}.` },
    ], error);
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || error?.level === 'client-dns') {
    return result('ssh-host-not-found', `The address of ${name} cannot be resolved`, `This computer cannot find an IP address for ${server.host || 'the server'}. The name may be misspelled, or it may only resolve on a VPN or internal network.`, [
      { text: 'Check name resolution:', command: localCommands.resolve(platform, server.host), where },
      { text: 'Connect the VPN or tailnet that provides this name, or use the server IP address instead.' },
    ], error);
  }
  if (code === 'ECONNREFUSED') {
    return result('ssh-port-refused', `Nothing accepts SSH connections at ${endpoint}`, 'The server answered but refused the connection. SSH is probably not running on that port, or the port number is wrong.', [
      { text: 'Check the port from this computer:', command: localCommands.reach(platform, server.host, server.port || 22), where },
      { text: 'On the server, check that the SSH service is running:', command: serverCommands.sshdStatus(), where: serverWhere(server) },
    ], error);
  }
  if (code === 'ETIMEDOUT' || error?.level === 'client-timeout' || /timed out/i.test(message)) {
    return result('ssh-unreachable', `${name} does not respond`, `No SSH response arrived from ${endpoint}. The server may be off, a firewall may drop the traffic, or a required VPN is disconnected.`, [
      { text: 'Check whether the port is reachable:', command: localCommands.reach(platform, server.host, server.port || 22), where },
      { text: 'Make sure the server is running and that any required VPN or tailnet is connected.' },
    ], error);
  }
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return result('ssh-network-unreachable', `There is no network route to ${name}`, 'This computer has no path to the server address. The network or VPN that reaches it may be disconnected.', [
      { text: 'Check connectivity:', command: localCommands.reach(platform, server.host, server.port || 22), where },
    ], error);
  }
  if (code === 12 || /too many connections/i.test(message)) {
    return result('ssh-too-many-connections', `${name} refused more connections`, 'The SSH server reached its connection limit (MaxStartups or MaxSessions).', [
      { text: 'Retry later, or ask the administrator to review the limit:', command: serverCommands.logs(), where: serverWhere(server) },
    ], error);
  }
  return result('ssh-connection-failed', `The SSH connection to ${name} failed`, 'The connection closed before SSH was ready.', [
    verbose,
    { text: 'The server log may contain the reason:', command: serverCommands.logs(), where: serverWhere(server) },
  ], error);
}

function localListenDiagnosis(error, context) {
  const { bindHost, port, platform } = context;
  const endpoint = displayEndpoint(bindHost, port);
  const where = localWhere(context);
  if (error?.code === 'EADDRINUSE') {
    return result('local-port-in-use', `Port ${port} is already in use on ${context.localName}`, `Another program is already listening on ${endpoint}, so this route cannot open it.`, [
      { text: 'Find the program that owns the port:', command: localCommands.listeners(platform, port), where },
      platform === 'win32' ? { text: 'If the owner is wslrelay.exe, a WSL program is listening on this port. Stop it inside WSL.' } : null,
      { text: 'Stop that program, or edit this route to use a different listen port.' },
    ], error);
  }
  if (error?.code === 'EACCES' && platform === 'win32') {
    return result('local-port-reserved', `Windows does not allow listening on port ${port}`, 'Windows reserves port ranges for Hyper-V, WSL, and Docker. Ports inside a reserved range cannot be opened even though no program appears to use them.', [
      { text: 'List the reserved ranges:', command: 'netsh interface ipv4 show excludedportrange protocol=tcp', where },
      { text: 'Edit this route to use a port outside every listed range.' },
    ], error);
  }
  if (error?.code === 'EACCES') {
    return result('local-port-privileged', `Opening port ${port} requires elevated privileges`, 'Ports below 1024 are privileged on this system.', [
      { text: 'Edit this route to use a listen port of 1024 or higher.' },
      platform === 'linux' ? { text: 'Check the lowest unprivileged port:', command: 'sysctl net.ipv4.ip_unprivileged_port_start', where } : null,
    ], error);
  }
  if (error?.code === 'EADDRNOTAVAIL' || error?.code === 'ENOTFOUND') {
    return result('local-bind-address-invalid', `${bindHost} is not an address of ${context.localName}`, 'A listener can only bind to an address that belongs to this computer.', [
      { text: 'List this computer\'s addresses:', command: localCommands.addresses(platform), where },
      { text: 'Use 127.0.0.1 for this computer only, 0.0.0.0 for every interface, or one of the listed addresses.' },
    ], error);
  }
  return result('local-listen-failed', `Could not open ${endpoint} on ${context.localName}`, 'The operating system refused to open the listener.', [
    { text: 'Check what is listening on the port:', command: localCommands.listeners(platform, port), where },
  ], error);
}

function remoteListenDiagnosis(error, context) {
  const server = context.node || {};
  const { bindHost, port } = context;
  const endpoint = displayEndpoint(bindHost, port);
  const where = serverWhere(server);
  if (/unable to bind/i.test(errorText(error))) {
    return result('remote-listen-refused', `${server.name || 'The server'} would not open ${endpoint}`, 'The SSH server refused the request without giving a reason. The causes below are listed from most to least likely.', [
      { text: `The port may already be in use on the server. A previous PortPatch or ssh -R session that dropped can keep holding it for a while. Check the owner (an sshd process means an old forwarding session):`, command: serverCommands.listeners(port), where },
      { text: 'The server may forbid remote forwarding. AllowTcpForwarding must be yes or remote, DisableForwarding must be no, and PermitListen must allow this port:', command: serverCommands.forwardingPolicy(), where },
      Number(port) < 1024 ? { text: `Port ${port} is privileged on the server, so only a root login may open it. Use a port of 1024 or higher.` } : null,
      { text: 'After changing the server, select Start route again.' },
    ], error);
  }
  return sshDiagnosis(error, context);
}

function dialDiagnosis(error, context) {
  const target = context.node || {};
  const remote = target.kind === 'server';
  const { targetHost: host, targetPort: port, platform } = context;
  const endpoint = displayEndpoint(host, port);
  const holder = remote ? (target.name || 'the SSH server') : context.localName;
  const where = remote ? serverWhere(target) : localWhere(context);
  const reachCommand = remote ? serverCommands.reach(host, port) : localCommands.reach(platform, host, port);
  const listenersCommand = remote ? serverCommands.listeners(port) : localCommands.listeners(platform, port);

  if (remote && error?.reason === CHANNEL_OPEN_FAILURE.ADMINISTRATIVELY_PROHIBITED) {
    return result('dial-prohibited', `${holder} does not allow forwarding to ${endpoint}`, 'The SSH server refused to open the connection because of its forwarding policy (AllowTcpForwarding, DisableForwarding, or PermitOpen).', [
      { text: 'Check the server policy. AllowTcpForwarding must be yes or local, and PermitOpen must allow this destination:', command: serverCommands.forwardingPolicy(), where },
    ], error);
  }
  if ((remote && error?.reason === CHANNEL_OPEN_FAILURE.CONNECT_FAILED) || error?.code === 'ECONNREFUSED') {
    const summary = remote
      ? `${holder} could not connect to ${endpoint}. Usually no service is listening there: it may be stopped, use another port, or listen on another address. Less often, ${holder} cannot reach that host at all.`
      : `No service accepted the connection at ${endpoint}. It may be stopped, use another port, or listen on another address.`;
    return result('dial-refused', `Nothing is listening at ${endpoint} on ${holder}`, summary, [
      { text: 'Check whether the service is listening and on which address:', command: listenersCommand, where },
      { text: 'A service that listens only on ::1 or only on 127.0.0.1 is not reachable through the other. Match the route target address to the listed address.' },
      { text: 'Test the target directly:', command: reachCommand, where },
    ], error);
  }
  if (remote && error?.reason === CHANNEL_OPEN_FAILURE.RESOURCE_SHORTAGE) {
    return result('dial-resource-shortage', `${holder} is out of resources for new connections`, 'The SSH server could not open another channel, often because it reached MaxSessions or ran short of file descriptors.', [
      { text: 'Close unused connections, or ask the administrator to check the server log:', command: serverCommands.logs(), where },
    ], error);
  }
  if (error?.code === 'ETIMEDOUT') {
    return result('dial-timeout', `${endpoint} did not respond from ${holder}`, 'The target did not answer in time. A firewall may drop the traffic, or the host may be down.', [
      { text: 'Test the target:', command: reachCommand, where },
    ], error);
  }
  if (error?.code === 'ENOTFOUND' || error?.code === 'EAI_AGAIN') {
    return result('dial-host-not-found', `${host} cannot be resolved from ${holder}`, 'The target name has no address on the node that makes the connection.', [
      { text: 'Check name resolution:', command: remote ? `getent hosts ${safeHost(host)}` : localCommands.resolve(platform, host), where },
    ], error);
  }
  if (error?.code === 'EHOSTUNREACH' || error?.code === 'ENETUNREACH') {
    return result('dial-network-unreachable', `${holder} has no network route to ${host}`, 'The target address is not reachable from the node that makes the connection.', [
      { text: 'Test the target:', command: reachCommand, where },
    ], error);
  }
  if (error?.diagnosticContext?.stage === STAGES.SSH || error?.level) {
    return sshDiagnosis(error, context);
  }
  return result('dial-failed', `Could not connect to ${endpoint} from ${holder}`, 'The connection to the target failed.', [
    { text: 'Test the target:', command: reachCommand, where },
  ], error);
}

function sshLostDiagnosis(error, context) {
  const names = (context.nodes || []).map((node) => node.name).filter(Boolean);
  const subject = names.length ? names.join(', ') : 'the SSH server';
  return result('ssh-lost', `The SSH connection to ${subject} dropped`, 'The route stopped because its SSH connection closed. Network changes, sleep, server restarts, and idle timeouts are common causes.', [
    { text: 'If automatic reconnection is on, PortPatch keeps retrying. Otherwise, select Start route again.' },
    ...(context.nodes || []).slice(0, 1).map((server) => ({
      text: 'If it keeps dropping, check the server log around the time of the drop:',
      command: serverCommands.logs(),
      where: serverWhere(server),
    })),
  ], error);
}

function diagnose(error, context = {}) {
  const normalized = {
    platform: context.platform || process.platform,
    localName: context.localName || 'this computer',
    ...context,
  };
  switch (normalized.stage) {
    case STAGES.LOCAL_LISTEN: return localListenDiagnosis(error, normalized);
    case STAGES.REMOTE_LISTEN: return remoteListenDiagnosis(error, normalized);
    case STAGES.DIAL: return dialDiagnosis(error, normalized);
    case STAGES.SSH_LOST: return sshLostDiagnosis(error, normalized);
    case STAGES.SSH: return sshDiagnosis(error, normalized);
    default:
      return result('unknown', 'The route failed', 'PortPatch could not identify the cause of this error.', [
        { text: 'Open Logs for the full sequence of events.' },
      ], error);
  }
}

function annotate(error, context) {
  const target = error instanceof Error ? error : new Error(String(error));
  if (!target.diagnosticContext) target.diagnosticContext = context;
  return target;
}

module.exports = {
  CHANNEL_OPEN_FAILURE,
  STAGES,
  annotate,
  diagnose,
  safeHost,
  safePort,
};
