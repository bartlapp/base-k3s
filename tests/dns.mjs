import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// Exercise the documented observation gate offline, never the API mutation.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const text = fs.readFileSync(path.join(root, 'docs/qualification-dns.md'), 'utf8');
const blocks = [...text.matchAll(/^```bash\n([\s\S]*?)^```\s*$/gm)].map(match => match[1]);
const removal = blocks.find(block => block.includes('absent=false'));
assert.ok(removal, 'Expected documented DNS absence gate');
const gate = removal.slice(removal.indexOf('for authority in '));
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'base-dns-gate-'));
try {
  const bin = path.join(temporary, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  fs.writeFileSync(path.join(bin, 'dig'), `#!/bin/sh
set -eu
if [ "$1" = @ns1.desec.io ]; then
  printf '%s\\n' ';; ->>HEADER<<- status: NXDOMAIN' ';; flags: qr aa; QUERY: 1, ANSWER: 0'
else
  case "$DNS_CASE" in
    absent) printf '%s\\n' ';; ->>HEADER<<- status: NXDOMAIN' ';; flags: qr aa; QUERY: 1, ANSWER: 0';;
    nodata) printf '%s\\n' ';; ->>HEADER<<- status: NOERROR' ';; flags: qr aa; QUERY: 1, ANSWER: 0';;
    stale) printf '%s\\n' ';; ->>HEADER<<- status: NOERROR' ';; flags: qr aa; QUERY: 1, ANSWER: 1' 'probe.acme.fke.systems. 3600 IN A 192.0.2.10';;
    alias) printf '%s\\n' ';; ->>HEADER<<- status: NOERROR' ';; flags: qr aa; QUERY: 1, ANSWER: 1' 'probe.acme.fke.systems. 3600 IN CNAME other.acme.fke.systems.';;
    recursive) printf '%s\\n' ';; ->>HEADER<<- status: NXDOMAIN' ';; flags: qr rd ra; QUERY: 1, ANSWER: 0';;
    servfail) printf '%s\\n' ';; ->>HEADER<<- status: SERVFAIL' ';; flags: qr aa; QUERY: 1, ANSWER: 0';;
    empty) :;;
    timeout) exit 9;;
  esac
fi
`, {mode: 0o755});
  for (const scenario of ['absent', 'nodata', 'stale', 'alias', 'recursive', 'servfail', 'empty', 'timeout']) {
    const result = spawnSync('bash', ['-c', `set -euo pipefail\n${gate}\nprintf 'release-permitted\\n'`], {
      env: {PATH: `${bin}:${process.env.PATH}`, HOME: temporary,
        QUALIFICATION_HOST: 'probe.acme.fke.systems', DNS_CASE: scenario}, encoding: 'utf8',
    });
    const accepted = ['absent', 'nodata'].includes(scenario);
    assert.equal(result.status === 0, accepted, `${scenario}: ${result.stderr}`);
    assert.equal(result.stdout.includes('release-permitted'), accepted, scenario);
  }
  console.log('PASS: both-authority DNS absence gate accepts NXDOMAIN/NODATA and refuses stale A/CNAME, nonauthoritative, SERVFAIL, empty and failed queries; no network calls.');
} finally {
  fs.rmSync(temporary, {recursive: true, force: true});
}
