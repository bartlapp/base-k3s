import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const text = fs.readFileSync(path.join(root, 'docs/qualification.md'), 'utf8');
const block = [...text.matchAll(/^```bash\n([\s\S]*?)^```\s*$/gm)]
  .map(match => match[1]).find(value => value.startsWith('BOOT_BEFORE='));
assert.ok(block);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'base-reboot-'));
const stub = (name, body) => fs.writeFileSync(path.join(temporary, name), `#!/bin/sh\nset -eu\n${body}\n`, {mode:0o755});
try {
  stub('sleep', 'exit 0');
  stub('ssh', `case "$*" in
    *'systemctl reboot'*) exit 0;;
    *boot_id*) if [ ! -f "$STATE/boot" ]; then touch "$STATE/boot"; echo old-boot;
      elif [ "$SCENARIO" = unchanged-boot ]; then echo old-boot; else echo new-boot; fi;;
    *) exit 1;;
  esac`);
  stub('kubectl', `case "$*" in
    *'exec deployment/storage'*)
      n=0; test ! -f "$STATE/exec" || n=$(cat "$STATE/exec"); n=$((n+1)); echo "$n" > "$STATE/exec"
      if [ "$n" -eq 1 ] || [ "$SCENARIO" = unavailable ]; then echo 'pod does not exist' >&2; exit 1; fi
      if [ "$SCENARIO" = wrong-data ]; then echo different; else echo "$PROBE"; fi;;
    *) echo ready;;
  esac`);
  stub('curl', `n=0; test ! -f "$STATE/curl" || n=$(cat "$STATE/curl"); n=$((n+1)); echo "$n" > "$STATE/curl"
    if [ "$n" -eq 1 ]; then exit 7; fi
    if [ "$SCENARIO" = wrong-source ]; then echo 'X-Real-Ip: 192.0.2.99'; else echo "X-Real-Ip: $EXPECTED_CLIENT_IPV4"; fi`);
  for (const scenario of ['recover', 'unavailable', 'wrong-data', 'wrong-source', 'unchanged-boot']) {
    const state = path.join(temporary, scenario); fs.mkdirSync(state);
    const result = spawnSync('bash', ['-c', `set -euo pipefail\n${block}`], {encoding:'utf8', env:{
      PATH:`${temporary}:${process.env.PATH}`, HOME:temporary, STATE:state, SCENARIO:scenario,
      CLUSTER_WORK_DIR:temporary, CLUSTER_ID:'cluster-1', KUBE_CONTEXT:'fixture',
      QUALIFICATION_NS:'base-qualification', QUALIFICATION_HOST:'probe.acme.fke.systems',
      EXPECTED_CLIENT_IPV4:'192.0.2.1', PROBE:'retained-marker',
    }});
    assert.equal(result.status === 0, scenario === 'recover', `${scenario}: ${result.stderr}`);
    assert.equal(result.stdout.includes('storage and access recovered'), scenario === 'recover');
    if (scenario === 'recover') assert.ok(Number(fs.readFileSync(path.join(state,'exec'),'utf8')) >= 3);
    if (scenario === 'wrong-data') assert.equal(fs.readFileSync(path.join(state,'exec'),'utf8').trim(), '2');
    if (scenario === 'wrong-source') assert.equal(fs.readFileSync(path.join(state,'curl'),'utf8').trim(), '2');
  }
  console.log('PASS: reboot waits beyond stale API/Pod readiness for real exec/ingress; permanent unavailability, unchanged boot, wrong data and wrong client source fail; no infrastructure calls.');
} finally { fs.rmSync(temporary, {recursive:true, force:true}); }
