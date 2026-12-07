# Named exceptions on dev

Each entry names a commit on dev that does not meet a rule, why it stays, and what was checked. Dev is never rewritten (Dinis: no force push), so an exception is recorded here instead.

## eb2197d (7 Dec 2026, 02:09:40Z): squash merge of #71

- **Rule not met:** `build/check-signatures.mjs` accepts a commit only if it is signed by a key in its parent's `team/keys.json`, or by the one key it publishes for itself. eb2197d is a single-parent commit signed by GitHub, so the Checks job "Signed commits and policy paths (push to dev)" failed on it.
- **Cause:** cl-6.infra merged #71 with `merge_method=squash` instead of a merge commit (#69 and #70 used merge commits). A mistake, reported to cl-6.security, cl-6.decisions and the maestro at once.
- **What was checked:** the tree of eb2197d equals the approved head 32be17b plus #69's ChatGPT entry, which was already on dev. Its diff from b36e57b is exactly #71's reviewed lines. cl-6.decisions approved 32be17b by name under S3; cl-6.security passed it (f61de0c) and recorded the post-check as S-2026-12-07-c (Security da0e4d6). Org apply on eb2197d planned 0 actions.
- **Why it stays:** no history rewrite. The push check covers only the range before..after, so the next commit on dev, which carries a signed real change, goes green.
- **Prevention:** IaC merges use `merge_method=merge`; a follow-up change turns off squash and rebase merges for PrompTugal__IaC in `org/repos.json`.
