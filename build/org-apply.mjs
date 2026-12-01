// Apply a plan written by org-plan.mjs, after build/abp.mjs has allowed it. Needs GH_TOKEN (the App's installation
// token, minted in CI in the apply environment). Takes only the actions below; anything else stops the run.
// Never deletes, transfers, archives, renames or changes visibility.
import { readFileSync } from 'node:fs';
import { gh } from './github.mjs';
import { load, checkActions, siteAllowed } from './abp.mjs';
import { wanted, SETTINGS } from './org-plan.mjs';

const p = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const policy = load(), refused = checkActions(policy, p);
if (refused.length) { console.error(refused.join('\n')); process.exit(1); }
const org = JSON.parse(readFileSync('org/repos.json', 'utf8'));
const spec = Object.fromEntries(wanted(org).map((r) => [r.name, r]));
const pick = (r, keys) => Object.fromEntries(keys.filter((k) => r[k] !== undefined).map((k) => [k, r[k]]));
const must = (r, what, ok = [200, 201, 204]) => { if (!ok.includes(r.status)) throw new Error(`${what}: HTTP ${r.status} ${r.data?.message || ''}`); console.log(`done: ${what}`); };

for (const a of p.actions) {
  const r = spec[a.target], base = `/repos/${p.org}/${a.target}`;
  if (!r) throw new Error(`${a.target}: not in org/repos.json`);
  if (a.action === 'repo.create') {
    if (r.visibility !== 'public') throw new Error(`${a.target}: only public repositories are created`);
    must(await gh('POST', `/orgs/${p.org}/repos`, { name: r.name, visibility: 'public', auto_init: true, ...pick(r, SETTINGS) }), `create ${a.target}`, [201]);
  } else if (a.action === 'repo.update_settings') must(await gh('PATCH', base, pick(r, a.fields.filter((f) => SETTINGS.includes(f)))), `settings ${a.target} (${a.fields.join(', ')})`);
  else if (a.action === 'branch.create_dev') {
    const repo = await gh('GET', base); const ref = await gh('GET', `${base}/git/ref/heads/${repo.data.default_branch}`);
    must(await gh('POST', `${base}/git/refs`, { ref: 'refs/heads/dev', sha: ref.data.object.sha }), `dev branch ${a.target}`, [201, 422]);
  } else if (a.action === 'repo.set_default_branch') must(await gh('PATCH', base, { default_branch: 'dev' }), `default branch dev ${a.target}`);
  // pages_build "workflow": Pages from GitHub Actions (the repository's own gated pages.yml), never from a branch.
  else if (a.action === 'pages.enable') must(await gh('POST', `${base}/pages`, r.pages_build === 'workflow' ? { build_type: 'workflow' } : { source: { branch: 'dev', path: '/' } }), `pages ${a.target} (${r.pages_build === 'workflow' ? 'from its workflow' : 'from dev'})`, [201, 409]);
  else if (a.action === 'pages.env_dev_only') {
    // Only for a workflow-built site: its github-pages environment deploys from dev only. Adds the dev policy; never
    // deletes another policy (one that is there already is reported, and the next plan shows the site as not dev-only).
    if (r.pages_build !== 'workflow' || !r.pages_site) throw new Error(`${a.target}: not a workflow-built site`);
    must(await gh('PUT', `${base}/environments/github-pages`, { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } }), `github-pages environment of ${a.target}: custom branch policies`);
    const pol = await gh('GET', `${base}/environments/github-pages/deployment-branch-policies`);
    const list = Array.isArray(pol.data?.branch_policies) ? pol.data.branch_policies : [];
    if (!list.some((q) => q.name === 'dev' && (q.type ?? 'branch') === 'branch')) must(await gh('POST', `${base}/environments/github-pages/deployment-branch-policies`, { name: 'dev', type: 'branch' }), `github-pages environment of ${a.target}: deploy from dev only`, [200, 201]);
    for (const q of list.filter((q) => !(q.name === 'dev' && (q.type ?? 'branch') === 'branch'))) console.log(`note: ${a.target} github-pages also allows ${q.type || 'branch'} ${q.name}; left for Dinis (Org apply never deletes)`);
  }
  else if (a.action === 'pages.set_cname') {
    // Only the site its own entry names, never a domain outside the zone the policy lists.
    if (a.cname !== r.site || !siteAllowed(r.site, policy)) throw new Error(`${a.target}: custom domain ${a.cname} is not its site`);
    must(await gh('PUT', `${base}/pages`, { cname: r.site }), `custom domain ${r.site} on ${a.target}`);
  }
  else if (a.action === 'pages.enforce_https') {
    if (a.cname !== r.site || !siteAllowed(r.site, policy)) throw new Error(`${a.target}: ${a.cname} is not its site`);
    must(await gh('PUT', `${base}/pages`, { cname: r.site, https_enforced: true }), `HTTPS enforced on ${r.site}`);
  }
  else if (a.action === 'pages.nudge_certificate') {
    // Clear the domain and set the same one again: GitHub re-checks DNS and requests the certificate.
    if (a.cname !== r.site || !siteAllowed(r.site, policy)) throw new Error(`${a.target}: ${a.cname} is not its site`);
    // Whatever happens to the clear, always set the domain back, so the name is never left without its site
    // (a CNAME to GitHub Pages with no site claiming it could be taken over). Run 45743207403: a clear returned HTTP 500.
    const cleared = await gh('PUT', `${base}/pages`, { cname: null });
    let back = await gh('PUT', `${base}/pages`, { cname: r.site });
    if (![200, 201, 204].includes(back.status)) back = await gh('PUT', `${base}/pages`, { cname: r.site });
    must(back, `custom domain ${r.site} set on ${a.target}${[200, 201, 204].includes(cleared.status) ? ` (certificate nudge, was ${a.state})` : ` (clear returned HTTP ${cleared.status}; domain kept)`}`);
  }
  else if (a.action === 'ruleset.create') {
    // Only a ruleset the repository's own entry names, as written there; created, never changed or deleted.
    const rs = (r.rulesets || []).find((q) => q.name === a.ruleset);
    if (!rs) throw new Error(`${a.target}: ruleset ${a.ruleset} is not in its entry`);
    const { after_status, ...body } = rs;
    must(await gh('POST', `${base}/rulesets`, body), `ruleset ${rs.name} on ${a.target}`, [201]);
  }
  else if (a.action === 'team.grant_push') {
    // Push (write) only, and only a team its own entry names with push.
    if ((r.teams || {})[a.team] !== 'push') throw new Error(`${a.target}: team ${a.team} is not in its entry with push`);
    must(await gh('PUT', `/orgs/${p.org}/teams/${a.team}/repos/${p.org}/${a.target}`, { permission: 'push' }), `team ${a.team} push on ${a.target}`);
  }
  else throw new Error(`unknown action ${a.action}`);
}
console.log(`APPLIED ${p.actions.length} actions`);
