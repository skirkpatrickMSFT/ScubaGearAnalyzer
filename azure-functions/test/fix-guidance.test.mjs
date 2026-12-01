import { test } from 'node:test';
import assert from 'node:assert/strict';

import { detectAndParse, extractExclusionContext, annotateBaselineStatus } from '../dist/src/shared/scubagear-parser.js';
import { buildControlsList } from '../dist/src/shared/controls-list.js';

const USER = '11111111-2222-3333-4444-555555555555';

const policy = (o) => ({
  Id: o.Id,
  DisplayName: o.DisplayName,
  State: o.State ?? 'enabled',
  Conditions: {
    Users: {
      IncludeUsers: o.IncludeUsers ?? ['All'],
      IncludeRoles: o.IncludeRoles ?? [],
      ExcludeUsers: o.ExcludeUsers ?? [],
      ExcludeGroups: [],
      ExcludeRoles: o.ExcludeRoles ?? [],
    },
    Applications: { IncludeApplications: ['All'], IncludeUserActions: [] },
    ClientAppTypes: ['all'],
    UserRiskLevels: o.UserRisk ?? [],
    SignInRiskLevels: [],
  },
  GrantControls: {
    BuiltInControls: o.Grant ?? [],
    Operator: 'OR',
    AuthenticationStrength: o.Strength ? { DisplayName: o.Strength, AllowedCombinations: o.Combos ?? [] } : null,
  },
});

const row = (id, result, criticality, details) => ({
  'Control ID': id,
  Requirement: id,
  Result: result,
  Criticality: criticality,
  Details: details,
});

const NO_CAP = '0 conditional access policy(s) found that meet(s) all requirements.';

function guidanceFor(controls) {
  const data = {
    MetaData: { ToolVersion: '2.0.0' },
    Raw: {
      scuba_config: {},
      privileged_users: {},
      conditional_access_policies: [
        policy({ Id: 'p1', DisplayName: 'high user risk PR', Strength: 'Phishing-resistant MFA', Combos: ['fido2'], ExcludeUsers: [USER] }),
        policy({ Id: 'p2', DisplayName: 'MFA for admins', IncludeUsers: [], IncludeRoles: ['62e90394-69f5-4237-9190-012177145e10'], Grant: ['mfa'], State: 'enabledForReportingButNotEnforced' }),
        policy({ Id: 'p3', DisplayName: 'Block medium risk', UserRisk: ['medium'], Grant: ['block'] }),
      ],
    },
    Results: {
      AAD: [{ GroupName: 'a', GroupNumber: 1, Controls: controls.AAD ?? [] }],
      EXO: [{ GroupName: 'e', GroupNumber: 1, Controls: controls.EXO ?? [] }],
      SECURITYSUITE: [{ GroupName: 's', GroupNumber: 1, Controls: controls.SECURITYSUITE ?? [] }],
    },
  };
  const { controls: parsed } = detectAndParse(data);
  annotateBaselineStatus(parsed);
  const list = buildControlsList(parsed, extractExclusionContext(data));
  return Object.fromEntries(list.map((c) => [c.controlId, c]));
}

const g = guidanceFor({
  AAD: [
    row('MS.AAD.3.1v1', 'Fail', 'Shall', `${NO_CAP} Near miss: high user risk PR would pass if the config file is updated to include: user exclusions.`),
    row('MS.AAD.3.6v1', 'Fail', 'Shall', NO_CAP),
    row('MS.AAD.2.1v1', 'Fail', 'Shall', NO_CAP),
    row('MS.AAD.1.1v1', 'Fail', 'Shall', NO_CAP),
    row('MS.AAD.3.9v1', 'Warning', 'Should', NO_CAP),
    row('MS.AAD.5.1v1', 'Fail', 'Shall', 'Requirement not met'),
    row('MS.AAD.4.1v1', 'Not-Implemented', 'Shall/Not-Implemented', 'Currently cannot be checked automatically.'),
    row('MS.AAD.3.4v1', 'Pass', 'Shall', 'Requirement met'),
    row('MS.AAD.5.2v1', 'Error', 'Shall', 'Access Denied while reading the tenant'),
  ],
  EXO: [row('MS.EXO.1.1v2', 'Fail', 'Shall', '1 domain(s) allow automatic forwarding: contoso.com')],
  SECURITYSUITE: [row('MS.SECURITYSUITE.2.1v1', 'Fail', 'Shall', 'No users defined as sensitive users in the ScubaGear config file.')],
});

test('passing controls carry no guidance', () => {
  const pass = g['MS.AAD.3.4v1'];
  assert.equal(pass.whyFailing, '');
  assert.equal(pass.howToFix, '');
  assert.equal(pass.fixType, '');
});

test('a near miss is a quick win with the unapproved account and ready-to-paste config', () => {
  const c = g['MS.AAD.3.1v1'];
  assert.equal(c.quickWin, true);
  assert.equal(c.fixType, 'Approve or remove exclusion');
  assert.match(c.whyFailing, /near miss: policy "high user risk PR"/);
  assert.ok(c.whyFailing.includes(USER), 'the unapproved account is named');
  assert.match(c.howToFix, /Aad:\n {2}MS\.AAD\.3\.1v1:\n {4}CapExclusions:\n {6}Users:\n {8}- 11111111/);
  assert.match(c.howToFix, /remove the account from the policy/);
  assert.match(c.howToFix, /az ad user show --id 11111111/, 'unresolved accounts come with a lookup command');
});

test('Conditional Access failures name the closest policy and the exact gaps', () => {
  const roles = g['MS.AAD.3.6v1'];
  assert.equal(roles.fixType, 'Edit policy');
  assert.match(roles.whyFailing, /"MFA for admins" \(report-only \(not enforced\)\)/);
  assert.match(roles.whyFailing, /instead of a phishing-resistant authentication strength/);
  assert.match(roles.whyFailing, /includes only 1 directory role/);
  assert.match(roles.howToFix, /1\. Enable policy → On/);

  const risk = g['MS.AAD.2.1v1'];
  assert.match(risk.whyFailing, /user risk is medium, not High/);
  assert.match(risk.howToFix, /Conditions → User risk → Configure Yes → High/);
});

test('when no policy is aimed at the requirement, the guidance says to create one', () => {
  const c = g['MS.AAD.1.1v1'];
  assert.equal(c.fixType, 'Create policy');
  assert.match(c.whyFailing, /has not been created/);
  assert.match(c.howToFix, /Client apps → Configure Yes/);
  assert.match(c.howToFix, /Report-only/);
});

test('SHOULD controls are labelled as recommendations and offer an annotation', () => {
  const c = g['MS.AAD.3.9v1'];
  assert.match(c.whyFailing, /^Recommended \(SHOULD\)/);
  assert.match(c.whyFailing, /not mandatory/);
  assert.match(c.howToFix, /AnnotatePolicy:\n {2}MS\.AAD\.3\.9v1:/);
});

test('settings controls fall back to the baseline guidance with a link to the baseline', () => {
  const c = g['MS.AAD.5.1v1'];
  assert.equal(c.fixType, 'Change tenant setting');
  assert.match(c.howToFix, /Microsoft Entra admin center/);
  assert.match(c.howToFix, /CISA baseline guidance:/);
  assert.match(c.howToFix, /baselines\/aad\.md#msaad51v1/);
});

test('config-driven controls produce the right config key and use the listed items', () => {
  const missing = g['MS.SECURITYSUITE.2.1v1'];
  assert.equal(missing.fixType, 'Add to ScubaGear config');
  assert.match(missing.howToFix, /SecuritySuite:\n {2}MS\.SECURITYSUITE\.2\.1v1:\n {4}SensitiveUsers:/);

  const forwarding = g['MS.EXO.1.1v2'];
  assert.match(forwarding.howToFix, /Exo:\n {2}MS\.EXO\.1\.1v2:\n {4}AllowedForwardingDomains:\n {6}- contoso\.com/);
});

test('manual and errored controls get appropriate non-fail guidance', () => {
  assert.equal(g['MS.AAD.4.1v1'].fixType, 'Manual check');
  assert.match(g['MS.AAD.4.1v1'].whyFailing, /cannot check this control automatically/);

  const err = g['MS.AAD.5.2v1'];
  assert.equal(err.fixType, 'Fix permissions or licence');
  assert.match(err.whyFailing, /missing permissions/);
});

test('guidance stays within the size limits Power Apps handles comfortably', () => {
  for (const c of Object.values(g)) {
    assert.ok(c.whyFailing.length <= 1800, `${c.controlId} why is ${c.whyFailing.length}`);
    assert.ok(c.howToFix.length <= 3300, `${c.controlId} how is ${c.howToFix.length}`);
  }
});
