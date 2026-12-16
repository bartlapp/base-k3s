import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

// Execute the documented native commands with a synthetic API; never use live credentials/network.
const doc = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const blocks = [...doc.matchAll(/```bash\n([\s\S]*?)```/g)].map(m => m[1]);
const setup = blocks.find(b => b.includes('hostingde_request()'));
const create = blocks.find(b => b.includes('DNS_TTL=${DNS_TTL:-3600}'));
const replace = blocks.find(b => b.includes('DNS_RECORD=$(jq -ce'));
const remove = blocks.find(b => b.includes('DNS_DELETE=$(jq -ce'));
const publication = blocks.find(b => b.includes('for type in A AAAA CNAME'));
assert.ok(setup && create && replace && remove && publication);
const dir = mkdtempSync(join(tmpdir(), 'base-service-dns-'));
const record = {id:'record-1', name:'login.example.test', type:'A', ttl:300, content:'192.0.2.1'};
const unrelated = {id:'keep', name:'_acme-challenge.other.example.test', type:'TXT', ttl:600, content:'keep'};
try {
  writeFileSync(join(dir, 'curl'), `#!/usr/bin/env node
const fs = require('node:fs');
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
assert(!args.some(a => a.includes('fixture-operator-token')));
assert(args.includes('--fail') && args.includes('--max-time') && args.includes('@-'));
const body = JSON.parse(fs.readFileSync(0, 'utf8'));
assert.equal(body.authToken, 'fixture-operator-token');
assert.equal(body.ownerAccountId, undefined);
const state = JSON.parse(fs.readFileSync(process.env.DNS_STATE, 'utf8'));
const method = args.at(-1).split('/').at(-1);
state.calls.push({method, body});
if (process.env.SCENARIO === 'http-error') process.exit(22);
if (process.env.SCENARIO === 'api-error') { console.log(JSON.stringify({status:'error'})); process.exit(); }
let result;
if (method === 'recordsUpdate') {
  assert.equal(body.zoneName, 'example.test');
  for (const key of ['recordsToAdd','recordsToModify','recordsToDelete']) assert(Array.isArray(body[key]));
  assert.equal(body.recordsToAdd.length + body.recordsToModify.length + body.recordsToDelete.length, 1);
  for (const r of body.recordsToAdd) {
    assert.deepEqual(r, {name:'login.example.test',type:'A',content:'192.0.2.2',ttl:300});
    state.records.push({...r,id:'new-record'});
  }
  for (const r of body.recordsToModify) {
    assert.deepEqual(r, {id:'record-1',name:'login.example.test',type:'A',ttl:300,content:'192.0.2.2'});
    state.records[state.records.findIndex(old => old.id === r.id)] = r;
  }
  for (const r of body.recordsToDelete) {
    assert.deepEqual(r, {id:'record-1',name:'login.example.test',type:'A',ttl:300,content:'192.0.2.1'});
    state.records = state.records.filter(old => old.id !== r.id);
  }
  if (process.env.SCENARIO === 'changed-id') state.records.find(r => r.id === 'record-1').id = 'changed';
  if (process.env.SCENARIO === 'normalized') state.records.find(r => r.id === 'new-record').ttl = 600;
  if (process.env.SCENARIO.startsWith('ip-suffix-')) state.records.find(r => r.content === '192.0.2.2').content = '192.0.2.20';
  if (process.env.SCENARIO === 'id-suffix-replace') state.records.find(r => r.id === 'record-1').id = 'record-10';
  if (process.env.SCENARIO === 'id-suffix-delete') state.records.find(r => r.id === 'record-2').id = 'record-20';
  state.readsAfterWrite = 0;
  result = {status:'pending',warnings:process.env.SCENARIO === 'normalized' ? [{code:123}] : []};
} else {
  assert.equal(method, 'zonesFind');
  assert.deepEqual(body.filter, {field:'zoneName',value:'example.test'});
  assert.equal(body.page, 1);
  const written = state.calls.some(c => c.method === 'recordsUpdate');
  if (written) state.readsAfterWrite++;
  const pending = process.env.SCENARIO === 'inactive' || written &&
    (state.readsAfterWrite === 1 || process.env.SCENARIO === 'timeout');
  result = {status:'success',response:{totalEntries:process.env.SCENARIO === 'ambiguous' ? 2 : 1,
    totalPages:process.env.SCENARIO === 'pagination' ? 2 : 1,
    data:[{zoneConfig:{name:'example.test',status:pending ? 'pending' : 'active'},records:state.records}]}};
}
fs.writeFileSync(process.env.DNS_STATE, JSON.stringify(state));
console.log(JSON.stringify(result));
`, {mode:0o700});
  const cases = [
    ['create', 'create', [], true, 1],
    ['reuse', 'create', [{...record,content:'192.0.2.2',ttl:900}], true, 0],
    ['replace', 'replace', [record], true, 1],
    ['inventory-zone', 'create', [], true, 1],
    ['matching', 'replace', [{...record,content:'192.0.2.2'}], true, 0],
    ['delete-multi', 'remove', [record,{...record,id:'other',content:'192.0.2.8',ttl:900}], true, 1],
    ['delete-replaced', 'remove', [{...record,content:'192.0.2.2'}], true, 0],
    ['delete-absent', 'remove', [], true, 0],
    ['wrong-source', 'replace', [{...record,content:'192.0.2.9'}], false, 0],
    ['missing-source', 'replace', [record], false, 0],
    ['multiple', 'replace', [record,{...record,id:'other'}], false, 0],
    ['AAAA', 'create', [{...record,type:'AAAA',content:'2001:db8::1'}], false, 0],
    ['CNAME', 'create', [{...record,type:'CNAME',content:'other.example.test'}], false, 0],
    ['wrong-initial', 'create', [record], false, 0],
    ['ambiguous', 'create', [], false, 0],
    ['pagination', 'create', [], false, 0],
    ['inactive', 'create', [], false, 0],
    ['http-error', 'create', [], false, 0],
    ['api-error', 'create', [], false, 0],
    ['timeout', 'replace', [record], false, 1],
    ['changed-id', 'replace', [record], false, 1],
    ['normalized', 'create', [], false, 1],
    ['ip-suffix-create', 'create', [], false, 1],
    ['ip-suffix-replace', 'replace', [record], false, 1],
    ['id-suffix-replace', 'replace', [record], false, 1],
    ['id-suffix-delete', 'remove', [record,{...record,id:'record-2',content:'192.0.2.8'}], false, 1],
    ['out-of-zone', 'create', [], false, 0],
    ['invalid-ip', 'create', [], false, 0],
  ];
  for (const [scenario, operation, records, accepted, writes] of cases) {
    const stateFile = join(dir, 'state.json');
    writeFileSync(stateFile, JSON.stringify({records:[unrelated,...records],calls:[]}));
    const values = join(dir, 'installation.json');
    writeFileSync(values, JSON.stringify({
      dns:{root:'service.example.test',provider:'dns'},
      providers:{dns:{type:'hostingde',scope:{zone:'example.test'}}},
    }));
    const script = `set -euo pipefail
DNS_HOST=${scenario === 'out-of-zone' ? 'login.other.test' : 'login.example.test'}
DNS_ZONE=${scenario === 'inventory-zone' ? '' : 'example.test'}
VALUES=${values}
DNS_IPV4=${scenario === 'invalid-ip' ? '192.0.2.999' : '192.0.2.2'}
DNS_SOURCE_IPV4=${scenario === 'missing-source' ? '' : '192.0.2.1'}
DNS_TYPE=A
DNS_RETIRED_VALUE=192.0.2.1
DNS_TTL=300
export HOSTINGDE_OPERATOR_API_KEY=fixture-operator-token
sleep() { :; }
${setup}
${{create,replace,remove}[operation]}`;
    assert.equal(spawnSync('bash', ['-n'], {input:script,encoding:'utf8'}).status, 0);
    // Fixture shells must retain synthetic curl/dig on PATH, never global startup replacements.
    const result = spawnSync('bash', ['--noprofile', '--norc'], {input:script,encoding:'utf8', env:{
      PATH:dir + ':' + process.env.PATH,HOME:dir,SCENARIO:scenario,DNS_STATE:stateFile,
    }});
    assert.equal(result.status === 0, accepted, scenario + ': ' + result.stderr);
    assert(!result.stdout.includes('fixture-operator-token') && !result.stderr.includes('fixture-operator-token'));
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(state.calls.filter(c => c.method === 'recordsUpdate').length, writes, scenario);
    assert.deepEqual(state.records.find(r => r.id === 'keep'), unrelated);
    if (scenario === 'delete-multi') assert.deepEqual(state.records.find(r => r.id === 'other'), records[1]);
    if (scenario === 'reuse') assert.equal(state.records.find(r => r.id === 'record-1').ttl, 900);
    if (['timeout','changed-id','normalized','ip-suffix-create','ip-suffix-replace',
      'id-suffix-replace','id-suffix-delete'].includes(scenario)) {
      assert.equal(state.calls.filter(c => c.method === 'zonesFind').length, 31, 'bounded readback');
    }
  }
  writeFileSync(join(dir, 'dig'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.DNS_QUERIES, JSON.stringify(args) + '\\n');
if (args[0] === '+short') console.log('ns1.hosting.de\\nns2.hosting.de\\nns3.hosting.de');
else console.log(';; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1\\n;; flags: qr aa;');
`, {mode:0o700});
  const queryLog = join(dir, 'queries.jsonl');
  const published = spawnSync('bash', ['--noprofile', '--norc', '-c', `set -euo pipefail
DNS_HOST=login.example.test DNS_ZONE=example.test DNS_IPV4=192.0.2.2
${publication}`], {encoding:'utf8',env:{PATH:dir + ':' + process.env.PATH,DNS_QUERIES:queryLog}});
  assert.equal(published.status, 0, published.stderr);
  const queries = readFileSync(queryLog, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(queries.shift(), ['+short','example.test','NS']);
  for (const server of ['ns1.hosting.de','ns2.hosting.de','ns3.hosting.de','1.1.1.1','8.8.8.8']) {
    for (const type of ['A','AAAA','CNAME']) {
      assert.deepEqual(queries.shift(), [`@${server}`,'login.example.test',type,
        ...(server.endsWith('hosting.de') ? ['+norecurse'] : []),
        '+noall','+comments','+answer','+authority']);
    }
  }
  assert.equal(queries.length, 0);
  console.log(`Shared service DNS: ${cases.length} offline native API fixtures passed.`);
} finally {
  rmSync(dir, {recursive:true,force:true});
}
