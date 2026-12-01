/**
 * Deterministic "why is this failing and how do I fix it" guidance for each control in an uploaded
 * report. No AI is involved: the text is assembled from ScubaGear's own result, the Conditional
 * Access policies and config captured in the report, and the bundled CISA baseline.
 *
 * Output is plain text (bullets and numbered steps separated by newlines) so a Power Apps label or
 * HTML text control can show it without needing a Markdown renderer.
 */

import type { ConditionalAccessPolicySummary, ExclusionContext, ParsedControl } from './types.js';
import { getControlById, HIGHLY_PRIVILEGED_ROLES } from './baseline-data.js';
import type { BaselineControl } from './baseline-data.js';
import { SCUBAGEAR_CURRENT_VERSION, stripHtml } from './scubagear-parser.js';
import { buildConfigSnippet, parseNearMisses, stateLabel, unapprovedFor } from './analysis.js';
import type { NearMiss, ScanMap } from './analysis.js';

export interface FixGuidance {
  /** Short category for filtering or colouring, e.g. "Edit policy". Empty when nothing needs fixing. */
  fixType: string;
  /** One-line version of the diagnosis. */
  fixSummary: string;
  whyFailing: string;
  howToFix: string;
  /** True when ScubaGear says one config change would make the control pass. */
  quickWin: boolean;
}

const NONE: FixGuidance = { fixType: '', fixSummary: '', whyFailing: '', howToFix: '', quickWin: false };

const MAX_WHY = 1800;
const MAX_HOW = 3200;

const clip = (s: string, n: number): string => {
  const t = (s ?? '').trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};

const oneLine = (s: string): string => (s ?? '').replace(/\s+/g, ' ').trim();

/** Trims a trailing full stop so a title can be embedded mid-sentence. */
const noStop = (s: string): string => s.replace(/[.\s]+$/, '');

/** Markdown / HTML from the baseline source turned into plain text. */
function plain(text: string): string {
  return stripHtml(text ?? '')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '$1')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function clipLines(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastBreak = cut.lastIndexOf('\n');
  return `${(lastBreak > max / 2 ? cut.slice(0, lastBreak) : cut).trimEnd()}\n…(continued in the baseline document linked below)`;
}

const bullets = (items: string[]): string => items.map((i) => `• ${i}`).join('\n');
const numbered = (items: string[]): string => items.map((s, i) => `${i + 1}. ${s}`).join('\n');

// ── Where to make changes ───────────────────────────────────

const PORTALS: Record<string, string> = {
  AAD: 'Microsoft Entra admin center (entra.microsoft.com)',
  EXO: 'Exchange admin center (admin.exchange.microsoft.com) or Exchange Online PowerShell',
  SHAREPOINT: 'SharePoint admin center (admin.microsoft.com → SharePoint)',
  TEAMS: 'Teams admin center (admin.teams.microsoft.com)',
  POWERPLATFORM: 'Power Platform admin center (admin.powerplatform.microsoft.com)',
  POWERBI: 'Power BI admin portal (app.powerbi.com → Settings → Admin portal)',
  SECURITYSUITE: 'Microsoft Defender portal (security.microsoft.com) and Microsoft Purview (purview.microsoft.com)',
  DEFENDER: 'Microsoft Defender portal (security.microsoft.com)',
};

const CONFIG_KEY: Record<string, string> = {
  AAD: 'Aad',
  EXO: 'Exo',
  SECURITYSUITE: 'SecuritySuite',
  DEFENDER: 'Defender',
  SHAREPOINT: 'SharePoint',
  TEAMS: 'Teams',
  POWERPLATFORM: 'PowerPlatform',
  POWERBI: 'PowerBi',
};

const PLACEHOLDERS: Record<string, string> = {
  AllowedForwardingDomains: 'partner.example.com',
  SensitiveUsers: 'user@example.com',
  PartnerDomains: 'partner.example.com',
};

const productOf = (id: string): string => id.match(/^MS\.([A-Z0-9]+)\./i)?.[1].toUpperCase() ?? '';
const stemOf = (id: string): string => id.replace(/^MS\./i, '').replace(/v\d+$/i, '').toUpperCase();

// ── Conditional Access checks ───────────────────────────────

interface Gap {
  /** What is wrong with the policy. */
  text: string;
  /** What to change in the policy editor. */
  fix: string;
}

interface CapRule {
  /** Plain description of the policy ScubaGear looks for. */
  looksFor: string;
  allUsers: boolean;
  allApps: boolean;
  onTopic: (p: ConditionalAccessPolicySummary) => boolean;
  specific: (p: ConditionalAccessPolicySummary) => Gap[];
  create: string[];
}

const PHISHING_RESISTANT = new Set(['windowsHelloForBusiness', 'fido2', 'x509CertificateMultiFactor']);
const BLOCK_GAP = (p: ConditionalAccessPolicySummary): Gap[] =>
  p.grantControls.includes('block')
    ? []
    : [{ text: `does not block access (grant: ${p.grantControls.join(' + ') || 'none'})`, fix: 'Grant → select Block access' }];

function phishingResistantGaps(p: ConditionalAccessPolicySummary): Gap[] {
  const combos = p.authStrengthCombinations;
  const named = /phishing/i.test(p.authStrengthName);
  const fix = 'Grant → Grant access → Require authentication strength → Phishing-resistant MFA';
  if (!combos.length && !named) {
    const how = p.grantControls.length
      ? `requires ${p.grantControls.join(' + ')} instead of a phishing-resistant authentication strength`
      : 'has no phishing-resistant authentication strength';
    return [{ text: how, fix }];
  }
  const weak = combos.filter((c) => !PHISHING_RESISTANT.has(c));
  if (weak.length) {
    return [{ text: `authentication strength "${p.authStrengthName || 'custom'}" also allows methods that are not phishing-resistant (${weak.slice(0, 3).join(', ')}${weak.length > 3 ? ', …' : ''})`, fix }];
  }
  return [];
}

const CAP_RULES: Record<string, CapRule> = {
  'AAD.1.1': {
    looksFor: 'blocks legacy authentication (Exchange ActiveSync and "Other" clients) for all users',
    allUsers: true,
    allApps: true,
    onTopic: (p) => p.clientAppTypes.some((c) => c === 'other' || c === 'exchangeActiveSync'),
    specific: (p) => {
      const gaps: Gap[] = [];
      const missing = ['exchangeActiveSync', 'other'].filter((c) => !p.clientAppTypes.includes(c));
      if (missing.length) {
        gaps.push({ text: `does not cover the client type(s): ${missing.join(', ')}`, fix: 'Conditions → Client apps → Configure Yes → tick both "Exchange ActiveSync clients" and "Other clients"' });
      }
      return [...gaps, ...BLOCK_GAP(p)];
    },
    create: [
      'Users → Include → All users',
      'Target resources → Include → All resources',
      'Conditions → Client apps → Configure Yes → tick only "Exchange ActiveSync clients" and "Other clients"',
      'Grant → Block access',
    ],
  },
  'AAD.2.1': {
    looksFor: 'blocks users detected as high risk',
    allUsers: true,
    allApps: true,
    onTopic: (p) => p.userRiskLevels.length > 0,
    specific: (p) => [
      ...(p.userRiskLevels.includes('high')
        ? []
        : [{ text: `user risk is ${p.userRiskLevels.join('/')}, not High`, fix: 'Conditions → User risk → Configure Yes → High' }]),
      ...BLOCK_GAP(p),
    ],
    create: ['Users → Include → All users', 'Target resources → Include → All resources', 'Conditions → User risk → Configure Yes → High', 'Grant → Block access'],
  },
  'AAD.2.3': {
    looksFor: 'blocks sign-ins detected as high risk',
    allUsers: true,
    allApps: true,
    onTopic: (p) => p.signInRiskLevels.length > 0,
    specific: (p) => [
      ...(p.signInRiskLevels.includes('high')
        ? []
        : [{ text: `sign-in risk is ${p.signInRiskLevels.join('/')}, not High`, fix: 'Conditions → Sign-in risk → Configure Yes → High' }]),
      ...BLOCK_GAP(p),
    ],
    create: ['Users → Include → All users', 'Target resources → Include → All resources', 'Conditions → Sign-in risk → Configure Yes → High', 'Grant → Block access'],
  },
  'AAD.3.1': {
    looksFor: 'requires phishing-resistant MFA for all users on all resources',
    allUsers: true,
    allApps: true,
    onTopic: (p) => p.authStrengthCombinations.length > 0 || !!p.authStrengthName,
    specific: phishingResistantGaps,
    create: ['Users → Include → All users', 'Target resources → Include → All resources', 'Grant → Grant access → Require authentication strength → Phishing-resistant MFA'],
  },
  'AAD.3.2': {
    looksFor: 'requires MFA for all users on all resources',
    allUsers: true,
    allApps: true,
    onTopic: (p) => p.grantControls.includes('mfa') || p.authStrengthCombinations.length > 0 || !!p.authStrengthName,
    specific: (p) =>
      p.grantControls.includes('mfa') || p.authStrengthCombinations.length > 0 || p.authStrengthName
        ? []
        : [{ text: 'does not require MFA', fix: 'Grant → Grant access → Require multifactor authentication' }],
    create: ['Users → Include → All users', 'Target resources → Include → All resources', 'Grant → Grant access → Require multifactor authentication (or an authentication strength)'],
  },
  'AAD.3.6': {
    looksFor: 'requires phishing-resistant MFA for the highly privileged roles',
    allUsers: false,
    allApps: true,
    onTopic: (p) => p.includeRoles.length > 0,
    specific: (p) => {
      const gaps = phishingResistantGaps(p);
      if (p.includeRoles.length < HIGHLY_PRIVILEGED_ROLES.length) {
        gaps.push({
          text: `includes only ${p.includeRoles.length} directory role(s); every highly privileged role must be included`,
          fix: `Users → Include → Select users and groups → Directory roles → add: ${HIGHLY_PRIVILEGED_ROLES.join(', ')}`,
        });
      }
      return gaps;
    },
    create: [
      `Users → Include → Select users and groups → Directory roles → ${HIGHLY_PRIVILEGED_ROLES.join(', ')}`,
      'Target resources → Include → All resources',
      'Grant → Grant access → Require authentication strength → Phishing-resistant MFA',
    ],
  },
  'AAD.3.7': {
    looksFor: 'requires a managed (compliant or hybrid-joined) device for all users on all resources',
    allUsers: true,
    allApps: true,
    onTopic: (p) => p.grantControls.some((g) => g === 'compliantDevice' || g === 'domainJoinedDevice') && p.includeUserActions.length === 0,
    specific: (p) => {
      const gaps: Gap[] = [];
      const missing = ['compliantDevice', 'domainJoinedDevice'].filter((g) => !p.grantControls.includes(g));
      if (missing.length) {
        gaps.push({ text: `does not require both device states (missing: ${missing.join(', ')})`, fix: 'Grant → tick both "Require device to be marked as compliant" and "Require Microsoft Entra hybrid joined device"' });
      }
      if (p.grantOperator && p.grantOperator.toUpperCase() !== 'OR') {
        gaps.push({ text: `grant controls are combined with ${p.grantOperator}, not OR`, fix: 'Grant → For multiple controls → Require one of the selected controls' });
      }
      return gaps;
    },
    create: [
      'Users → Include → All users',
      'Target resources → Include → All resources',
      'Grant → tick "Require device to be marked as compliant" and "Require Microsoft Entra hybrid joined device" → Require one of the selected controls',
    ],
  },
  'AAD.3.8': {
    looksFor: 'requires a managed device to register security information (MFA registration)',
    allUsers: true,
    allApps: false,
    onTopic: (p) => p.includeUserActions.length > 0 || p.grantControls.some((g) => g === 'compliantDevice' || g === 'domainJoinedDevice'),
    specific: (p) => {
      const gaps: Gap[] = [];
      if (!p.includeUserActions.includes('urn:user:registersecurityinfo')) {
        gaps.push({ text: 'is not scoped to the "Register security information" user action', fix: 'Target resources → User actions → tick "Register security information"' });
      }
      if (!p.grantControls.some((g) => g === 'compliantDevice' || g === 'domainJoinedDevice')) {
        gaps.push({ text: 'does not require a managed device', fix: 'Grant → tick "Require device to be marked as compliant" and/or "Require Microsoft Entra hybrid joined device"' });
      }
      return gaps;
    },
    create: ['Users → Include → All users', 'Target resources → User actions → Register security information', 'Grant → Require device to be marked as compliant and/or Require Microsoft Entra hybrid joined device'],
  },
  'AAD.3.9': {
    looksFor: 'blocks the device code authentication flow for all users',
    allUsers: true,
    allApps: true,
    onTopic: (p) => p.hasDeviceCodeFlowCondition,
    specific: BLOCK_GAP,
    create: ['Users → Include → All users', 'Target resources → Include → All resources', 'Conditions → Authentication flows → Configure Yes → Device code flow', 'Grant → Block access'],
  },
};

function describeScope(p: ConditionalAccessPolicySummary): string {
  const bits: string[] = [];
  if (p.includeGroups.length) bits.push(`${p.includeGroups.length} group(s)`);
  if (p.includeUsers.length && !p.includeUsers.includes('None')) bits.push(`${p.includeUsers.length} user(s)`);
  if (p.includeRoles.length) bits.push(`${p.includeRoles.length} role(s)`);
  return bits.join(', ') || 'no users';
}

function policyGaps(rule: CapRule, p: ConditionalAccessPolicySummary, ctx: ExclusionContext): Gap[] {
  const gaps: Gap[] = [];
  const state = p.state.toLowerCase();
  if (state !== 'enabled') {
    gaps.push({
      text: state === 'disabled' ? 'is turned off' : 'is in report-only mode, so it is not enforced',
      fix: 'Enable policy → On',
    });
  }
  if (rule.allUsers && !p.includeUsers.includes('All')) {
    gaps.push({ text: `applies to ${describeScope(p)} instead of all users`, fix: 'Users → Include → All users' });
  }
  if (rule.allApps && !p.includeApps.includes('All')) {
    gaps.push({ text: 'does not cover all resources', fix: 'Target resources → Include → All resources' });
  }
  if (p.excludeRoles.length) {
    gaps.push({
      text: `excludes ${p.excludeRoles.length} directory role(s); ScubaGear does not accept role exclusions`,
      fix: 'Users → Exclude → remove the Directory roles selection',
    });
  }
  gaps.push(...rule.specific(p));
  const un = unapprovedFor(p, ctx);
  const unapproved = un.users.length + un.groups.length;
  if (unapproved > 0) {
    gaps.push({
      text: `excludes ${unapproved} account(s) the ScubaGear config has not approved`,
      fix: 'Remove the exclusion, or approve it in the ScubaGear config (see the YAML below)',
    });
  }
  return gaps;
}

function nameFor(id: string, ctx: ExclusionContext): string {
  const known = ctx.privilegedUsers.find((u) => u.id.toLowerCase() === id.toLowerCase());
  return known ? `${known.displayName} (${id})` : id;
}

// ── Pieces shared by every status ───────────────────────────

function baselineSection(baseline: BaselineControl | undefined, controlId: string): string[] {
  const parts: string[] = [];
  if (baseline?.implementation) {
    const steps = plain(baseline.implementation);
    if (steps) parts.push(`CISA baseline guidance:\n${clipLines(steps, 1300)}`);
  }
  if (baseline?.licenseRequirements && !/^n\/?a\.?$/i.test(baseline.licenseRequirements.trim())) {
    parts.push(`Licensing: ${plain(baseline.licenseRequirements)}`);
  }

  const links: string[] = [];
  const product = productOf(controlId).toLowerCase();
  if (product) {
    links.push(
      `https://github.com/cisagov/ScubaGear/blob/v${SCUBAGEAR_CURRENT_VERSION}/PowerShell/ScubaGear/baselines/${product}.md#${controlId.toLowerCase().replace(/\./g, '')}`,
    );
  }
  const learn = baseline?.resources.find((r) => /learn\.microsoft\.com/i.test(r));
  if (learn) links.push(learn);
  if (links.length) parts.push(`More information:\n${links.join('\n')}`);
  return parts;
}

function annotateSnippet(controlId: string, hint: string): string {
  return ['AnnotatePolicy:', `  ${controlId}:`, `    Comment: "${hint}"`, '    RemediationDate: "YYYY-MM-DD"'].join('\n');
}

function finish(g: Omit<FixGuidance, 'whyFailing' | 'howToFix'> & { why: string[]; how: string[] }): FixGuidance {
  return {
    fixType: g.fixType,
    fixSummary: clip(g.fixSummary, 220),
    quickWin: g.quickWin,
    whyFailing: clip(g.why.join('\n'), MAX_WHY),
    howToFix: clipLines(g.how.join('\n\n'), MAX_HOW),
  };
}

// ── Non-failing statuses ────────────────────────────────────

function guidanceForOmitted(c: ParsedControl, baseline: BaselineControl | undefined, ctx: ExclusionContext | null): FixGuidance {
  const entry = ctx?.omittedPolicies.find((o) => o.controlId.toLowerCase() === c.controlId.toLowerCase());
  const why = ['This control was skipped on purpose: it is listed under OmitPolicy in the ScubaGear config, so ScubaGear did not evaluate it.'];
  if (entry?.rationale) why.push(`Rationale recorded: ${oneLine(entry.rationale)}`);
  if (entry?.expiration) why.push(`The omission expires on ${entry.expiration}; after that ScubaGear evaluates the control again.`);
  if (c.omittedEvaluationResult) why.push(`When last evaluated without the omission it was: ${c.omittedEvaluationResult}.`);
  return finish({
    fixType: 'Omitted by config',
    fixSummary: 'Omitted in the ScubaGear config; nothing to fix unless the omission should end.',
    quickWin: false,
    why,
    how: [
      numbered([
        `Open your ScubaGear config file and find ${c.controlId} under OmitPolicy.`,
        'Delete the entry (or let it expire) when you are ready to have the control evaluated.',
        'Re-run ScubaGear and upload the new report.',
      ]),
      ...baselineSection(baseline, c.controlId).filter((p) => p.startsWith('More information')),
    ],
  });
}

function guidanceForManual(c: ParsedControl, baseline: BaselineControl | undefined): FixGuidance {
  const why = ['ScubaGear cannot check this control automatically, so it reports no pass or fail. It needs a person to confirm it.'];
  const detail = oneLine(c.reportDetails);
  if (detail) why.push(`ScubaGear says: ${clip(detail, 400)}`);
  const portal = PORTALS[productOf(c.controlId)];
  return finish({
    fixType: 'Manual check',
    fixSummary: 'Verify this by hand and document the result.',
    quickWin: false,
    why,
    how: [
      numbered([
        `Open the ${portal ?? 'relevant admin portal'}.`,
        `Confirm the requirement is met: ${baseline ? noStop(clip(baseline.title, 200)) : c.controlId}.`,
        'If it is not met, follow the baseline guidance below to configure it.',
        'Keep evidence (screenshot or export) of the setting for your assessment records.',
      ]),
      ...baselineSection(baseline, c.controlId),
    ],
  });
}

function guidanceForThirdParty(c: ParsedControl, baseline: BaselineControl | undefined): FixGuidance {
  const detail = oneLine(c.reportDetails);
  return finish({
    fixType: 'Third-party tool',
    fixSummary: 'Confirm this requirement in the third-party product you use for it.',
    quickWin: false,
    why: [
      'This requirement can be met by a product outside Microsoft 365, so ScubaGear cannot verify it.',
      ...(detail ? [`ScubaGear says: ${clip(detail, 400)}`] : []),
    ],
    how: [
      numbered([
        'Identify the third-party tool that covers this requirement.',
        `Check that it meets: ${baseline ? noStop(clip(baseline.title, 200)) : c.controlId}.`,
        'Record the tool and evidence for your assessment.',
      ]),
      ...baselineSection(baseline, c.controlId).filter((p) => p.startsWith('More information')),
    ],
  });
}

const PERMISSION_RE = /access denied|unauthori[sz]ed|forbidden|insufficient (?:privileges|permissions)|permission/i;
const LICENSE_RE = /licen[sc]e/i;

function guidanceForError(c: ParsedControl, baseline: BaselineControl | undefined): FixGuidance {
  const detail = oneLine(c.reportDetails);
  const why = ['ScubaGear could not finish this check, so the result is unknown (this is not a pass).'];
  if (detail) why.push(`ScubaGear says: ${clip(detail, 500)}`);
  const steps: string[] = [];
  if (PERMISSION_RE.test(detail)) {
    why.push('The message points to missing permissions for the account or app that ran ScubaGear.');
    steps.push('Re-run ScubaGear with an account (or service principal) that has the permissions the product needs; see the ScubaGear prerequisites for this product.');
  }
  if (LICENSE_RE.test(detail)) {
    why.push('The message points to a missing licence for the feature being checked.');
    steps.push('Confirm the tenant has the licence for this feature (see Licensing below); without it the setting cannot be read.');
  }
  steps.push('Re-run ScubaGear for this product and upload the new report.');
  steps.push('If it errors again, run ScubaGear with -Verbose (or check the ProviderSettingsExport.json in the output folder) to see which call failed.');
  return finish({
    fixType: 'Fix permissions or licence',
    fixSummary: 'The check did not run; fix permissions or licensing and re-run ScubaGear.',
    quickWin: false,
    why,
    how: [numbered(steps), ...baselineSection(baseline, c.controlId).filter((p) => p.startsWith('Licensing'))],
  });
}

// ── Failing controls ────────────────────────────────────────

const LIST_RE = /(\d+)\s+([^:]{4,160}?):\s*(.+)$/s;
const NEEDS_CONFIG_RE = /(?:scubagear )?config(?:uration)? file|not defined|no [a-z ]+ defined/i;
const NOT_APPLICABLE_RE = /not applicable to (?:gcc|the)|not applicable in/i;

function nearMissGuidance(
  c: ParsedControl,
  near: NearMiss,
  ctx: ExclusionContext | null,
  scans: ScanMap,
): { why: string[]; how: string[]; summary: string } | null {
  const policy = ctx?.conditionalAccessPolicies.find((p) => p.displayName.toLowerCase() === near.policyName.toLowerCase());
  const why = [`ScubaGear found a near miss: policy "${near.policyName}" would satisfy this control if the config file approved: ${near.missing}.`];
  if (!policy || !ctx) {
    return {
      why,
      how: [numbered([`Run Start-SCuBAConfigAnalyzer against this report to list the exclusions ScubaGear wants approved for "${near.policyName}".`, 'Approve the ones that are intentional, or remove them from the policy.'])],
      summary: `Near miss: "${near.policyName}" passes once its exclusions are approved or removed.`,
    };
  }

  const un = unapprovedFor(policy, ctx);
  const wantUsers = /user/i.test(near.missing);
  const wantGroups = /group/i.test(near.missing);
  const users = wantUsers || !wantGroups ? un.users : [];
  const groups = wantGroups || !wantUsers ? un.groups : [];
  why.push(`Policy state: ${stateLabel(policy.state)}. Accounts it excludes that the config has not approved: ${users.length} user(s), ${groups.length} group(s).`);
  const named = [...users.map((u) => nameFor(u, ctx)), ...groups.map((g) => `${g} (group)`)];
  if (named.length) why.push(`Unapproved: ${named.slice(0, 5).join('; ')}${named.length > 5 ? `; and ${named.length - 5} more` : ''}.`);

  const sharing = Object.keys(scans)
    .filter((id) => id !== c.controlId && parseNearMisses(scans[id].reportDetails).some((n) => n.policyName.toLowerCase() === near.policyName.toLowerCase()))
    .sort();

  const how: string[] = [];
  const steps = [
    `Decide for each excluded account above whether the exemption is intentional (for example a break-glass account).`,
    `To make the control pass without changing the policy, approve the intentional ones in your ScubaGear config (YAML below), then re-run ScubaGear.`,
    `To fix the root cause instead (the stronger fix), remove the account from the policy: Entra admin center → Protection → Conditional Access → Policies → "${near.policyName}" → Users → Exclude.`,
  ];
  how.push(numbered(steps));
  const unknownUser = users.find((u) => !ctx.privilegedUsers.some((p) => p.id.toLowerCase() === u.toLowerCase()));
  if (unknownUser) {
    how.push(`To see who an account is (the report only names privileged users): az ad user show --id ${unknownUser} --query "{name:displayName, upn:userPrincipalName}" -o json`);
  }
  if (groups[0]) how.push(`To see what a group is: az ad group show --group ${groups[0]} --query displayName -o tsv`);
  if (users.length || groups.length) {
    how.push(`Config to merge into your ScubaGear config file:\n${buildConfigSnippet([c.controlId, ...sharing], users, groups)}`);
    if (sharing.length) how.push(`The same policy is also a near miss for ${sharing.join(', ')}, so this snippet covers them too.`);
  } else {
    how.push(`Add the excluded application or guest types under CapExclusions for ${c.controlId} in the ScubaGear config (keys: Applications, GuestUserTypes).`);
  }
  how.push('Only approve exclusions you can justify; approval tells ScubaGear the exemption is acceptable.');
  return { why, how, summary: `Near miss: "${near.policyName}" passes once ${users.length + groups.length || 'its'} exclusion(s) are approved or removed.` };
}

function capGuidance(
  c: ParsedControl,
  rule: CapRule,
  ctx: ExclusionContext,
): { why: string[]; how: string[]; summary: string; fixType: string } {
  const candidates = ctx.conditionalAccessPolicies
    .filter(rule.onTopic)
    .map((p) => ({ p, gaps: policyGaps(rule, p, ctx) }))
    .sort((a, b) => a.gaps.length - b.gaps.length || a.p.displayName.localeCompare(b.p.displayName))
    .slice(0, 3);

  const why = ['No Conditional Access policy in this report satisfies the control.', `ScubaGear looks for a policy that ${rule.looksFor}.`];

  if (candidates.length === 0) {
    return {
      why: [why[0], why[1], 'None of the policies in the report is aimed at this requirement, so it looks like the policy has not been created.'],
      how: [
        `Create a new Conditional Access policy (Entra admin center → Protection → Conditional Access → Policies → New policy) with:\n${numbered(rule.create)}`,
        'Start with Enable policy → Report-only, check the sign-in logs for impact, then switch it to On. ScubaGear only counts policies that are On.',
        'Exclude only an emergency-access (break-glass) group if you must, and approve that exclusion in the ScubaGear config.',
      ],
      summary: `Create a policy that ${rule.looksFor}.`,
      fixType: 'Create policy',
    };
  }

  why.push('Closest policies found:');
  for (const { p, gaps } of candidates) {
    why.push(
      gaps.length
        ? `• "${p.displayName}" (${stateLabel(p.state)}) — ${gaps.map((g) => g.text).join('; ')}.`
        : `• "${p.displayName}" (${stateLabel(p.state)}) — nothing wrong in the fields this report summarises. ScubaGear also rejects policies that are narrowed by other conditions (device platforms, locations, device filters), so check those.`,
    );
  }

  const best = candidates[0];
  const how: string[] = [];
  if (best.gaps.length) {
    how.push(
      `Edit the closest policy, "${best.p.displayName}" (Entra admin center → Protection → Conditional Access → Policies):\n${numbered(best.gaps.map((g) => g.fix))}`,
    );
    how.push('Alternatively create a new policy with:\n' + numbered(rule.create));
  } else {
    how.push(`Open "${best.p.displayName}" and look for conditions that limit who or what it applies to (device platforms, locations, client apps, device filters) and remove them, or create a new policy with:\n${numbered(rule.create)}`);
  }
  how.push('Test in Report-only mode first, then switch the policy to On; ScubaGear only counts enabled policies.');

  const unapproved = unapprovedFor(best.p, ctx);
  if (best.gaps.some((g) => g.text.includes('not approved')) && (unapproved.users.length || unapproved.groups.length)) {
    how.push(`Config to approve the intentional exclusions:\n${buildConfigSnippet([c.controlId], unapproved.users, unapproved.groups)}`);
  }

  return {
    why,
    how,
    summary: best.gaps.length
      ? `Closest policy "${best.p.displayName}": ${best.gaps.length} change(s) needed (${best.gaps[0].text}).`
      : `Closest policy "${best.p.displayName}" looks right; check for narrowing conditions.`,
    fixType: best.gaps.length ? 'Edit policy' : 'Review policy',
  };
}

function guidanceForFailure(
  c: ParsedControl,
  baseline: BaselineControl | undefined,
  ctx: ExclusionContext | null,
  scans: ScanMap,
): FixGuidance {
  const must = /SHALL/i.test(c.criticality || baseline?.criticality || '');
  const bod = baseline?.bod2501 ?? false;
  const title = baseline?.title ?? c.controlId;
  const detail = oneLine(c.reportDetails);
  const product = productOf(c.controlId);
  const portal = PORTALS[product];

  const why: string[] = [`${must ? 'Required (SHALL)' : 'Recommended (SHOULD)'}${bod ? ' · CISA BOD 25-01' : ''}: ${clip(oneLine(title), 220)}`];
  const how: string[] = [];
  let fixType = 'Change tenant setting';
  let fixSummary = '';
  let quickWin = false;
  let handled = false;

  const annotated = ctx?.annotatedPolicies.find((a) => a.controlId.toLowerCase() === c.controlId.toLowerCase());
  if (annotated) {
    why.push(
      `Already annotated in the config${annotated.remediationDate ? ` (remediation due ${annotated.remediationDate})` : ''}${annotated.comment ? `: ${clip(oneLine(annotated.comment), 200)}` : ''}.`,
    );
  }

  if (c.baselineStatus && c.baselineStatus !== 'current' && c.baselineNote) {
    why.push(`This result comes from an older ScubaGear release: ${clip(oneLine(c.baselineNote), 300)}`);
    if (c.replacedBy?.length) how.push(`Use the current baseline control(s) instead: ${c.replacedBy.join(', ')}.`);
  }

  // Conditional Access controls: explain using the policies in the report.
  const near = parseNearMisses(c.reportDetails);
  const rule = CAP_RULES[stemOf(c.controlId)];
  if (near.length) {
    const result = nearMissGuidance(c, near[0], ctx, scans);
    if (result) {
      why.push(...result.why);
      how.push(...result.how);
      fixType = 'Approve or remove exclusion';
      fixSummary = result.summary;
      quickWin = true;
      handled = true;
    }
  } else if (rule && ctx && ctx.conditionalAccessPolicies.length > 0) {
    const result = capGuidance(c, rule, ctx);
    why.push(...result.why);
    how.push(...result.how);
    fixType = result.fixType;
    fixSummary = result.summary;
    handled = true;
  } else if (rule) {
    why.push(`ScubaGear reported: ${clip(detail, 400)}`, 'This report does not include the Conditional Access policy data, so the closest policy cannot be identified. Re-run ScubaGear and upload the merged ScubaResults.json.');
    how.push(`Create or fix a Conditional Access policy that ${rule.looksFor}:\n${numbered(rule.create)}`);
    fixType = 'Create policy';
    fixSummary = `Create or fix a policy that ${rule.looksFor}.`;
    handled = true;
  }

  // Controls driven by values in the ScubaGear config (allowed domains, sensitive users, partners).
  const variable = baseline?.exclusionType && !/^(Cap|Role|AgentCap)/.test(baseline.exclusionType) ? baseline.exclusionType : '';
  if (!handled && variable) {
    const configured = ctx?.policyVariables.some((v) => v.controlId.toLowerCase() === c.controlId.toLowerCase());
    const key = CONFIG_KEY[product] ?? product;
    const listed = detail.match(LIST_RE);
    const values = listed
      ? listed[3].split(/,\s*/).map((v) => v.trim()).filter(Boolean).slice(0, 10)
      : [PLACEHOLDERS[variable] ?? '<value>'];
    const snippet = [`${key}:`, `  ${baseline!.id}:`, `    ${variable}:`, ...values.map((v) => `      - ${v}`)].join('\n');
    if (NEEDS_CONFIG_RE.test(detail) || (baseline?.requiresConfiguration && !configured)) {
      const placeholder = [`${key}:`, `  ${baseline!.id}:`, `    ${variable}:`, `      - ${PLACEHOLDERS[variable] ?? '<value>'}`].join('\n');
      why.push(`ScubaGear reported: ${clip(detail, 400)}`, `This control needs ${variable} set in the ScubaGear config file, and none is set.`);
      how.push(`Add ${variable} to your ScubaGear config, then re-run ScubaGear:\n${placeholder}`);
      fixType = 'Add to ScubaGear config';
      fixSummary = `Set ${variable} in the ScubaGear config file.`;
      quickWin = true;
      handled = true;
    } else {
      why.push(`ScubaGear reported: ${clip(detail, 500)}`);
      how.push(
        numbered([
          'Remove or correct the items listed above in the tenant, which is the stronger fix.',
          `If they are intentional, approve exactly those items with ${variable} in the ScubaGear config and re-run:\n${snippet}`,
        ]),
      );
      fixType = 'Change setting or approve in config';
      fixSummary = `Fix the listed items, or approve them via ${variable} in the config.`;
      handled = true;
    }
  }

  if (!handled) {
    const list = detail.match(LIST_RE);
    if (detail) why.push(`ScubaGear reported: ${clip(detail, 600)}`);
    if (list) {
      why.push(`Affected (${list[1]}): ${clip(list[3], 400)}`);
      fixSummary = `Change the ${list[1]} item(s) listed so they meet the requirement.`;
    }
    if (PERMISSION_RE.test(detail) || (LICENSE_RE.test(detail) && /unable|not found|cannot/i.test(detail))) {
      why.push('The message suggests the setting could not be read (permissions or licensing), which is treated as not meeting the requirement.');
      how.push(numbered(['Check the account or app that ran ScubaGear has the permissions this product needs.', 'Confirm the tenant has the licence for this feature (see Licensing below).', 'Re-run ScubaGear and upload the new report.']));
      fixType = 'Fix permissions or licence';
      fixSummary = 'The setting could not be read; fix permissions or licensing and re-run.';
    } else if (NOT_APPLICABLE_RE.test(detail)) {
      why.push('The message says this policy is not applicable to your cloud environment.');
      how.push(`If it genuinely does not apply, omit it so it stops counting against you:\nOmitPolicy:\n  ${c.controlId}:\n    Rationale: "Not applicable to this environment"\n    Expiration: "YYYY-MM-DD"`);
      fixType = 'Not applicable';
      fixSummary = 'Not applicable to this environment; omit it in the config with a rationale.';
    } else {
      how.push(
        numbered([
          `Open the ${portal ?? 'relevant admin portal'}.`,
          list
            ? `Change each item listed under "Affected" so that it meets: ${clip(oneLine(title), 160)}`
            : `Change the setting named in the requirement above so that it meets: ${clip(oneLine(title), 160)}`,
          'Follow the CISA baseline guidance below for the exact values.',
        ]),
      );
    }
    if (c.actualValue) {
      const value = oneLine(c.actualValue);
      if (value && value !== 'null' && value !== '[]' && value.length <= 300) why.push(`Value ScubaGear read from the tenant: ${value}`);
    }
    if (!fixSummary) fixSummary = `Update the tenant setting: ${clip(oneLine(title), 140)}`;
  }

  if (!must) {
    why.push('This is a recommendation (SHOULD). Fixing it improves your posture but is not mandatory; if you accept the risk, record that decision.');
    how.push(`To record an accepted risk or planned fix date, document it in the ScubaGear config:\n${annotateSnippet(c.controlId, 'Why this is accepted or when it will be fixed')}`);
  }

  how.push(...baselineSection(baseline, c.controlId));
  how.push('After making the change, re-run ScubaGear and upload the new report to confirm the control now passes.');

  return finish({ fixType, fixSummary, quickWin, why, how });
}

/** Builds the why / how-to-fix guidance for one control. Controls that pass get empty guidance. */
export function buildFixGuidance(control: ParsedControl, ctx: ExclusionContext | null, scans: ScanMap): FixGuidance {
  const baseline = getControlById(control.controlId);
  switch (control.status) {
    case 'Pass':
      return NONE;
    case 'Omitted':
      return guidanceForOmitted(control, baseline, ctx);
    case 'Not-Implemented':
    case 'Manual':
      return guidanceForManual(control, baseline);
    case '3rd Party':
      return guidanceForThirdParty(control, baseline);
    case 'Error':
      return guidanceForError(control, baseline);
    default:
      return guidanceForFailure(control, baseline, ctx, scans);
  }
}
