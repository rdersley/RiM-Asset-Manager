import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

let groupsResponse = null; // null: /myself answers like the permission call
let permissionResponse = { ok: true, body: { permissions: { ADMINISTER: { havePermission: false } } } };
const requests = [];
mock.module('@forge/api', {
  defaultExport: { asUser: () => ({ requestJira: async (path) => { requests.push(String(path)); const r = groupsResponse && String(path).includes('/myself') ? groupsResponse : permissionResponse; return { ok: r.ok, status: r.status, json: async () => r.body }; } }) },
  namedExports: { route: (strings, ...values) => strings.reduce((out, s, i) => out + s + (values[i] ?? ''), '') }
});
const { guardResolver, isJiraAdmin, isAssetAdmin, ASSET_ADMIN_GROUP } = await import('../src/auth.js');

const asAdmin = (isAdmin) => { permissionResponse = { ok: true, body: { permissions: { ADMINISTER: { havePermission: isAdmin } } } }; };
function fakeResolver() { const defs = {}; return { defs, define: (key, handler) => { defs[key] = handler; } }; }

test('admin check asks Jira for the caller\'s ADMINISTER permission', async () => {
  requests.length = 0; asAdmin(true);
  assert.equal(await isJiraAdmin(), true);
  assert.match(requests[0], /\/rest\/api\/3\/mypermissions\?permissions=ADMINISTER/);
});

test('failed or malformed permission responses are treated as not admin', async () => {
  permissionResponse = { ok: false, body: {} };
  assert.equal(await isJiraAdmin(), false);
  permissionResponse = { ok: true, body: {} };
  assert.equal(await isJiraAdmin(), false);
});

test('listed resolvers reject non-admins without running the handler', async () => {
  const resolver = guardResolver(fakeResolver(), new Set(['saveSettings']));
  let ran = false;
  resolver.define('saveSettings', async () => { ran = true; return 'saved'; });
  asAdmin(false);
  await assert.rejects(resolver.defs.saveSettings({ payload: {} }), /Only Jira administrators/);
  assert.equal(ran, false);
  asAdmin(true);
  assert.equal(await resolver.defs.saveSettings({ payload: {} }), 'saved');
});

test('unlisted resolvers stay open and skip the permission call', async () => {
  const resolver = guardResolver(fakeResolver(), new Set(['saveSettings']));
  resolver.define('listAssets', async () => 'assets');
  requests.length = 0; asAdmin(false);
  assert.equal(await resolver.defs.listAssets({}), 'assets');
  assert.equal(requests.length, 0);
});

test('"all" guards every resolver', async () => {
  const resolver = guardResolver(fakeResolver(), 'all');
  resolver.define('getCrewReport', async () => 'report');
  asAdmin(false);
  await assert.rejects(resolver.defs.getCrewReport({}), /Only Jira administrators/);
});

test('backends register the expected admin guards', () => {
  const backend = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const crew = fs.readFileSync(new URL('../src/crew.js', import.meta.url), 'utf8');
  for (const key of ['saveSettings', 'syncAssetsFromJira', 'bulkImportAssets', 'previewAssetImportReconciliation', 'reconcileAssetImport', 'bulkRemoveAssets', 'getDataConflicts', 'resolveDataConflict']) assert.match(backend, new RegExp(`ADMIN_RESOLVERS = new Set\\(\\[[^\\]]*'${key}'`));
  assert.match(backend, /guardResolver\(licensedResolver\(new Resolver\(\)\), ADMIN_RESOLVERS, \{ jiraAdminOnly: new Set\(BACKUP_RESOLVERS\) \}\)/);
  assert.match(crew, /guardResolver\(new Resolver\(\), 'all'\)/);
});

test('a busy Jira is asked again; if it stays busy the error says so instead of "not an administrator"', async () => {
  const { ADMIN_CHECK_RETRY } = await import('../src/auth.js');
  const saved = ADMIN_CHECK_RETRY.delays; ADMIN_CHECK_RETRY.delays = [0, 0];
  try {
    const resolver = guardResolver(fakeResolver(), 'all');
    resolver.define('bulkRemoveAssets', async () => 'removed');
    let calls = 0;
    const answers = [{ ok: false, status: 429, body: {} }, { ok: true, body: { permissions: { ADMINISTER: { havePermission: true } } } }];
    permissionResponse = { get ok() { return answers[Math.min(calls++, 1)].ok; }, get status() { return answers[Math.min(calls - 1, 1)].status; }, get body() { return answers[Math.min(calls - 1, 1)].body; } };
    assert.equal(await resolver.defs.bulkRemoveAssets({ payload: {} }), 'removed');
    permissionResponse = { ok: false, status: 503, body: {} };
    await assert.rejects(resolver.defs.bulkRemoveAssets({ payload: {} }), /Jira is busy and couldn't confirm/);
    permissionResponse = { ok: false, status: 403, body: {} };
    await assert.rejects(resolver.defs.bulkRemoveAssets({ payload: {} }), /Only Jira administrators/);
  } finally { ADMIN_CHECK_RETRY.delays = saved; }
});

const inGroups = (...names) => { groupsResponse = { ok: true, body: { groups: { size: names.length, items: names.map((name) => ({ name })) } } }; };

test('members of the asset-manager-admins group get admin actions without being Jira admins', async () => {
  try {
    assert.equal(ASSET_ADMIN_GROUP, 'asset-manager-admins');
    const resolver = guardResolver(fakeResolver(), new Set(['bulkImportAssets']));
    resolver.define('bulkImportAssets', async () => 'imported');
    asAdmin(false); inGroups('jira-software-users', 'Asset-Manager-Admins');
    requests.length = 0;
    assert.equal(await isAssetAdmin(), true);
    assert.ok(requests.some((r) => /\/rest\/api\/3\/myself\?expand=groups/.test(r)));
    assert.equal(await isJiraAdmin(), false);
    assert.equal(await resolver.defs.bulkImportAssets({ payload: {} }), 'imported');
    inGroups('jira-software-users');
    await assert.rejects(resolver.defs.bulkImportAssets({ payload: {} }), /Only Jira administrators and members of the asset-manager-admins group/);
    groupsResponse = { ok: false, status: 403, body: {} };
    await assert.rejects(resolver.defs.bulkImportAssets({ payload: {} }), /Only Jira administrators/);
  } finally { groupsResponse = null; }
});

test('the crew tools accept group members too', async () => {
  try {
    const resolver = guardResolver(fakeResolver(), 'all');
    resolver.define('getCrewReport', async () => 'report');
    asAdmin(false); inGroups('asset-manager-admins');
    assert.equal(await resolver.defs.getCrewReport({}), 'report');
  } finally { groupsResponse = null; }
});

test('backup and restore stay with Jira administrators, even for group members', async () => {
  try {
    const resolver = guardResolver(fakeResolver(), new Set(['saveSettings']), { jiraAdminOnly: new Set(['importBackupBatch']) });
    resolver.define('importBackupBatch', async () => 'restored');
    asAdmin(false); inGroups('asset-manager-admins');
    await assert.rejects(resolver.defs.importBackupBatch({ payload: {} }), { message: 'Only Jira administrators can perform this action.' });
    asAdmin(true);
    assert.equal(await resolver.defs.importBackupBatch({ payload: {} }), 'restored');
  } finally { groupsResponse = null; }
});

test('the Asset Operations page reaches the crew tools outside Jira settings', () => {
  const manifest = fs.readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
  assert.match(manifest, /key: retailinmotion-asset-operations\r?\n\s+resource: crew-tracking\r?\n\s+resolver:\r?\n\s+function: crew-tracking/);
});
