// Plan: compare org/repos.json with the PrompTugal organisation and write the actions needed.
// On the pattern of SovereignWebsite__IaC build/org-plan.mjs, narrowed to creating and configuring.
// Without GH_TOKEN it plans as if no repository exists (the dry plan run by Checks).
// Usage: node build/org-plan.mjs [out.json]   prints a Markdown plan, writes the plan JSON.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gh } from './github.mjs';

// Settings Org apply may set. On create: the defaults merged with the entry. On an existing repository: only the
// fields the entry itself names, so a repository is kept as it is unless its entry says otherwise.
export const SETTINGS = ['description', 'homepage', 'has_wiki', 'has_projects', 'delete_branch_on_merge', 'allow_merge_commit', 'allow_squash_merge', 'allow_rebase_merge'];
const OWN = new Set(['description', 'homepage', 'allow_merge_commit', 'allow_squash_merge', 'allow_rebase_merge', 'has_wiki', 'has_projects', 'delete_branch_on_merge']);

export const wanted = (org) => org.repos.map((r) => ({ ...org.defaults, ...r, _own: Object.keys(r) }));

// opts.nudge: re-set a stuck site's domain (a nudge) only when asked (a dispatched run with nudge), never on a push; and
// never more than once a day per site: cname_changed_at is the last commit to its CNAME file (each nudge makes two).
export const NUDGE_GAP_MS = 24 * 3600 * 1000;
export function plan(org, live, opts = {}) {
  const actions = [], notes = [];
  for (const r of wanted(org)) {
    const l = live[r.name];
    if (!l) {
      actions.push({ action: 'repo.create', target: r.name });
      actions.push({ action: 'branch.create_dev', target: r.name });
      actions.push({ action: 'repo.set_default_branch', target: r.name });
      if (r.pages_site) actions.push({ action: 'pages.enable', target: r.name });
      if (r.pages_site && r.pages_build === 'workflow') actions.push({ action: 'pages.env_dev_only', target: r.name });
      if (r.pages_site && r.site) actions.push({ action: 'pages.set_cname', target: r.name, cname: r.site });
      for (const [t, perm] of Object.entries(r.teams || {})) if (perm === 'push') actions.push({ action: 'team.grant_push', target: r.name, team: t });
      continue;
    }
    if (l.archived) { notes.push(`${r.name}: archived, left as it is`); continue; }
    if (l.visibility && l.visibility !== r.visibility) notes.push(`${r.name}: is ${l.visibility}, org/repos.json says ${r.visibility}; visibility is never changed by Org apply`);
    const diff = SETTINGS.filter((k) => OWN.has(k) && r._own.includes(k) && (l[k] ?? null) !== (r[k] ?? null));
    if (diff.length) actions.push({ action: 'repo.update_settings', target: r.name, fields: diff });
    if (r.pages_site && !l.has_pages) actions.push({ action: 'pages.enable', target: r.name });
    if (r.pages_site && r.pages_build === 'workflow' && l.env_dev_only !== true) actions.push({ action: 'pages.env_dev_only', target: r.name });
    if (r.pages_site && r.site && (l.cname ?? null) !== r.site) actions.push({ action: 'pages.set_cname', target: r.name, cname: r.site });
    // HTTPS only once GitHub has the certificate for this site; until then it is reported, and the next run tries again.
    if (r.pages_site && r.site && l.cname === r.site && !l.https_enforced) {
      if (['approved', 'issued'].includes(l.cert_state)) actions.push({ action: 'pages.enforce_https', target: r.name, cname: r.site });
      // No certificate, or a failed one: re-set the same domain so GitHub checks DNS again and requests it (the domains were
      // set before their DNS records existed). Never while one is pending, so a request in progress is not restarted.
      else if (!l.cert_state || ['errored', 'bad_authz', 'authorization_revoked', 'dns_changed'].includes(l.cert_state)) {
        const state = l.cert_state || 'none', last = l.cname_changed_at ? Date.parse(l.cname_changed_at) : NaN, now = opts.now ?? Date.now();
        if (!opts.nudge) notes.push(`${r.name}: certificate for ${r.site} is ${state}; a nudge runs only on a dispatched run with nudge`);
        else if (!(now - last >= NUDGE_GAP_MS)) notes.push(`${r.name}: certificate for ${r.site} is ${state}; its domain changed ${l.cname_changed_at || 'at an unknown time'}, under a day ago, so no nudge`);
        else actions.push({ action: 'pages.nudge_certificate', target: r.name, cname: r.site, state });
      }
      else notes.push(`${r.name}: certificate for ${r.site} is ${l.cert_state}; HTTPS waits`);
    }
    for (const [t, perm] of Object.entries(r.teams || {})) if (perm === 'push' && !['push', 'maintain', 'admin'].includes((l.teams || {})[t])) actions.push({ action: 'team.grant_push', target: r.name, team: t });
    // Rulesets its entry names: created when missing (by name), never changed or deleted here. One that needs the App's
    // status first ("after_status") waits until dev's head carries that status, so it never blocks before the poster works.
    for (const rs of r.rulesets || []) {
      if ((l.rulesets || []).includes(rs.name)) continue;
      if (rs.after_status && l.dev_status !== 'success') { notes.push(`${r.name}: ruleset ${rs.name} waits for ${rs.after_status} on dev`); continue; }
      actions.push({ action: 'ruleset.create', target: r.name, ruleset: rs.name });
    }
    if (l.default_branch !== 'dev') {
      if (!l.has_dev) actions.push({ action: 'branch.create_dev', target: r.name, from: l.default_branch });
      actions.push({ action: 'repo.set_default_branch', target: r.name, from: l.default_branch });
    }
  }
  const names = new Set(org.repos.map((r) => r.name));
  const unlisted = Object.keys(live).filter((n) => !names.has(n));
  return { pipeline: 'org-apply', org: org.org, actions, unlisted, notes };
}

export async function liveRepos(org, spec = null) {
  const out = {};
  for (let page = 1; ; page++) {
    const r = await gh('GET', `/orgs/${org}/repos?per_page=100&page=${page}`);
    if (r.status !== 200) throw new Error(`listing repositories: HTTP ${r.status}`);
    for (const listed of r.data) {
      // The list leaves out the merge settings; the repository's own record has them.
      const full = await gh('GET', `/repos/${org}/${listed.name}`);
      const x = full.status === 200 ? { ...listed, ...full.data } : listed;
      const dev = await gh('GET', `/repos/${org}/${x.name}/branches/dev`);
      let cname = null, https_enforced = false, cert_state = null;
      if (x.has_pages) { const pg = await gh('GET', `/repos/${org}/${x.name}/pages`); cname = pg.data?.cname ?? null; https_enforced = !!pg.data?.https_enforced; cert_state = pg.data?.https_certificate?.state ?? null; }
      const tm = await gh('GET', `/repos/${org}/${x.name}/teams`);
      const teams = Object.fromEntries((Array.isArray(tm.data) ? tm.data : []).map((t) => [t.slug, t.permission]));
      // when the site's domain last changed (only read for a site still without a certificate; unknown counts as recent)
      let cname_changed_at = null;
      if (x.has_pages && !https_enforced && !['approved', 'issued'].includes(cert_state)) { const c = await gh('GET', `/repos/${org}/${x.name}/commits?path=CNAME&per_page=1&sha=${x.default_branch}`); cname_changed_at = c.status === 200 ? (c.data?.[0]?.commit?.committer?.date ?? '1970-01-01T00:00:00Z') : null; }
      let rulesets = [], dev_status = null;
      const want = spec?.[x.name];
      if (want?.rulesets?.length) {
        const rs = await gh('GET', `/repos/${org}/${x.name}/rulesets`);
        rulesets = (Array.isArray(rs.data) ? rs.data : []).map((q) => q.name);
        const ctx = want.rulesets.find((q) => q.after_status)?.after_status;
        if (ctx && dev.status === 200) { const st = await gh('GET', `/repos/${org}/${x.name}/commits/dev/status`); dev_status = (st.data?.statuses || []).find((q) => q.context === ctx)?.state ?? null; }
      }
      // A workflow-built site: its github-pages environment must deploy from dev only (cl-6.security, 1 Dec 2026).
      let env_dev_only = null;
      if (x.has_pages && want?.pages_build === 'workflow') {
        const env = await gh('GET', `/repos/${org}/${x.name}/environments/github-pages`);
        const dbp = env.status === 200 ? env.data?.deployment_branch_policy : null;
        const pol = dbp?.custom_branch_policies ? await gh('GET', `/repos/${org}/${x.name}/environments/github-pages/deployment-branch-policies`) : null;
        env_dev_only = devOnly(dbp, pol?.data?.branch_policies);
      }
      out[x.name] = { ...x, has_dev: dev.status === 200, cname, teams, https_enforced, cert_state, cname_changed_at, rulesets, dev_status, env_dev_only };
    }
    if (r.data.length < 100) break;
  }
  return out;
}

export function markdown(p) {
  const l = [`### Plan for ${p.org} (${p.actions.length} actions)`];
  for (const a of p.actions) l.push(`- \`${a.action}\` ${a.target}${a.fields ? ` (${a.fields.join(', ')})` : a.from ? ` (from ${a.from})` : a.state ? ` (${a.cname}, certificate ${a.state})` : a.cname ? ` (${a.cname})` : a.team ? ` (${a.team}, push)` : a.ruleset ? ` (${a.ruleset})` : ''}`);
  if (!p.actions.length) l.push('- nothing to do');
  for (const n of p.notes || []) l.push(`- note: ${n}`);
  if (p.unlisted?.length) l.push(`\nNot in org/repos.json (reported, never deleted): ${p.unlisted.join(', ')}`);
  return l.join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const org = JSON.parse(readFileSync('org/repos.json', 'utf8'));
  const live = process.env.GH_TOKEN ? await liveRepos(org.org, Object.fromEntries(wanted(org).map((r) => [r.name, r]))) : {};
  const p = plan(org, live, { nudge: process.env.ORG_NUDGE === '1' });
  if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(p, null, 2));
  console.log(markdown(p));
}

// The github-pages environment deploys from dev only: custom branch policies on, protected-branches mode off, and
// exactly one policy, the branch dev. Anything else (no environment, other policies) is not dev-only.
export function devOnly(dbp, policies) {
  return !!dbp && dbp.custom_branch_policies === true && dbp.protected_branches === false && Array.isArray(policies)
    && policies.length === 1 && policies[0]?.name === 'dev' && (policies[0]?.type ?? 'branch') === 'branch';
}
