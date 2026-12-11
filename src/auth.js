import api, { route } from '@forge/api';

// Members of this Jira group get the same access as Jira administrators inside Asset Manager
// (imports, data conflicts, configuration, Internal Asset Operations) without being Jira admins.
// Create the group in Atlassian Administration and add people to it; nothing else to set up.
// Backup & restore stays with Jira administrators only (see guardResolver's jiraAdminOnly).
export const ASSET_ADMIN_GROUP = 'asset-manager-admins';

// Jira answers 429 (rate limited) or 5xx when busy, for example during a large import or scan.
// Those are asked again after a pause; they are not a "no".
export const ADMIN_CHECK_RETRY = { delays: [500, 1500, 3000] };
const busy = (status) => status === 429 || (status >= 500 && status < 600);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Asks Jira as the calling user, retrying while Jira is busy. { ok, body, status }.
async function askJira(path) {
  for (let attempt = 0; ; attempt += 1) {
    const response = await api.asUser().requestJira(path, { headers: { Accept: 'application/json' } });
    if (response.ok) return { ok: true, body: await response.json() };
    if (!busy(response.status) || attempt >= ADMIN_CHECK_RETRY.delays.length) return { ok: false, status: response.status };
    await pause(ADMIN_CHECK_RETRY.delays[attempt]);
  }
}

// { admin, status }: status is Jira's HTTP status when it could not answer.
// Checked as the calling user so the answer reflects their own Jira
// permissions, not the app's.
export async function adminCheck() {
  const answer = await askJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
  if (answer.ok) return { admin: answer.body?.permissions?.ADMINISTER?.havePermission === true };
  return { admin: false, status: answer.status };
}

// { member, status }: whether the caller is in ASSET_ADMIN_GROUP.
export async function assetAdminGroupCheck() {
  const answer = await askJira(route`/rest/api/3/myself?expand=groups`);
  if (!answer.ok) return { member: false, status: answer.status };
  const groups = Array.isArray(answer.body?.groups?.items) ? answer.body.groups.items : [];
  return { member: groups.some((g) => String(g?.name || '').trim().toLowerCase() === ASSET_ADMIN_GROUP) };
}

export async function isJiraAdmin() {
  return (await adminCheck()).admin;
}

// Jira administrator, or a member of ASSET_ADMIN_GROUP.
export async function assetAdminCheck() {
  const jira = await adminCheck();
  if (jira.admin) return { admin: true };
  const group = await assetAdminGroupCheck();
  if (group.member) return { admin: true };
  return { admin: false, status: busy(jira.status) ? jira.status : group.status };
}

export async function isAssetAdmin() {
  return (await assetAdminCheck()).admin;
}

// Fails closed either way; the message says whether Jira said no or was too busy to answer.
export async function requireAdmin() {
  const { admin, status } = await adminCheck();
  if (admin) return;
  if (busy(status)) throw new Error(`Jira is busy and couldn't confirm you're a Jira administrator (Jira returned ${status}). Try again in a minute.`);
  throw new Error('Only Jira administrators can perform this action.');
}

export async function requireAssetAdmin() {
  const { admin, status } = await assetAdminCheck();
  if (admin) return;
  if (busy(status)) throw new Error(`Jira is busy and couldn't confirm your access (Jira returned ${status}). Try again in a minute.`);
  throw new Error(`Only Jira administrators and members of the ${ASSET_ADMIN_GROUP} group can perform this action.`);
}

// Wraps resolver.define so every key in adminKeys (or every key, when
// adminKeys is 'all') rejects callers who are neither Jira administrators nor
// in ASSET_ADMIN_GROUP. Keys in jiraAdminOnly accept Jira administrators only.
// Any Jira user who can open a module can invoke its resolvers directly,
// so hiding a control in the UI is not enough.
export function guardResolver(resolver, adminKeys, { jiraAdminOnly = new Set() } = {}) {
  const define = resolver.define.bind(resolver);
  resolver.define = (key, handler) => {
    if (jiraAdminOnly.has(key)) return define(key, async (request) => { await requireAdmin(); return handler(request); });
    if (adminKeys === 'all' || adminKeys.has(key)) return define(key, async (request) => { await requireAssetAdmin(); return handler(request); });
    return define(key, handler);
  };
  return resolver;
}
