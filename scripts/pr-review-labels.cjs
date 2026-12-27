const AGENT_LABELS = [
  'agent/antigravity',
  'agent/claude-code',
  'agent/codex',
  'agent/devin',
  'agent/dsbot',
  'agent/other',
];
const REVIEW_STATUS_LABELS = [
  'review/approved',
  'review/changes-requested',
  'review/needs-decision',
  'review/re-review',
];
const REVIEWED_BY_LABELS = [
  'reviewed-by/antigravity',
  'reviewed-by/claude-code',
  'reviewed-by/codex',
  'reviewed-by/devin',
  'reviewed-by/dsbot',
  'reviewed-by/other',
];
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

function stripNonProse(text) {
  const normalized = String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '');
  const out = [];
  let fenceChar = null;
  let fenceLen = 0;
  for (const line of normalized.split('\n')) {
    if (!fenceChar) {
      const open = line.match(/^[ ]{0,3}(`{3,}|~{3,})/);
      if (open && !(open[1][0] === '`' && line.slice(open[0].length).includes('`'))) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        continue;
      }
      out.push(line);
    } else {
      const closeRe = new RegExp(`^[ ]{0,3}\\${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  return out.join('\n');
}

function unwrapInline(raw) {
  let s = String(raw || '').trim();
  for (let i = 0; i < 4; i++) {
    const next = s
      .replace(/^(?:\*\*|__|[*_`])/, '')
      .replace(/(?:\*\*|__|[*_`])$/, '')
      .trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

function matchKnownAgent(text) {
  if (/\bantigravity\b|\bagy\b/i.test(text)) return 'antigravity';
  if (/\bclaude[\s_-]*code\b/i.test(text)) return 'claude-code';
  if (/\bcodex\b/i.test(text)) return 'codex';
  if (/\bdevin\b/i.test(text)) return 'devin';
  if (/\bds[\s_-]*bot\b/i.test(text)) return 'dsbot';
  return null;
}

function mapAgentSlug(raw) {
  const cleaned = unwrapInline(raw);
  if (!cleaned) return null;
  const primary = unwrapInline(cleaned.split(/[（(@]/)[0]);
  if (!primary) return null;
  if (/^<[^>]+>/.test(primary) || /^<[^>]+>/.test(cleaned)) return null;
  if (/^(?:none|n\/a|human|manual|无)$/i.test(primary)) return null;
  if (/^(?:none|n\/a|human|manual|无)$/i.test(cleaned)) return null;
  return matchKnownAgent(primary) || 'other';
}

function parseAgentLine(text) {
  const prose = stripNonProse(text);
  const re = /^[ ]{0,3}(?:\*\*)?Agent(?:\*\*)?[ \t]*[:：](?:\*\*)?[ \t]*([^\n]+)$/gim;
  for (const m of prose.matchAll(re)) {
    const slug = mapAgentSlug(m[1]);
    if (slug) return slug;
  }
  return null;
}

const STATUS_BOUNDARY = '(?=$|[\\s*_`·–.,;:!/()（），。：；！、—-])';
const STATUS_RULES = [
  [new RegExp(`^(?:approved|approve|lgtm|可合)${STATUS_BOUNDARY}`, 'i'), 'review/approved'],
  [new RegExp(`^(?:changes[- ]requested|request[- ]changes|needs[- ]changes|需改)${STATUS_BOUNDARY}`, 'i'), 'review/changes-requested'],
  [new RegExp(`^(?:needs[- ]decision|需拍板|需你拍板|需用户拍板)${STATUS_BOUNDARY}`, 'i'), 'review/needs-decision'],
  [new RegExp(`^(?:re[- ]?review|待复审)${STATUS_BOUNDARY}`, 'i'), 'review/re-review'],
];
const STANDALONE_REREVIEW_RE = /^(?:re[- ]?review|待复审)[.!。！]?$/i;

function extractReviewedSha(raw) {
  const cleaned = unwrapInline(raw);
  let last = null;
  for (const m of cleaned.matchAll(/@[ \t]*[`*_]*([0-9a-f]{7,40})[`*_]*(?=$|[\s.,;:)/）\]—–-])/gi)) {
    last = m[1].toLowerCase();
  }
  return last;
}

function parseReviewComment(text) {
  const prose = stripNonProse(text);
  const statusRe = /^[ ]{0,3}(?:[-*][ \t]+)?(?:\*\*)?(?:Independent[ \t]+)?Review(?:\*\*)?[ \t]*[:：](?:\*\*)?[ \t]*([^\n]+)$/gim;
  let status = null;
  let statusCandidate = null;
  for (const m of prose.matchAll(statusRe)) {
    const candidate = unwrapInline(m[1]);
    if (!candidate || candidate.includes('|') || /[?？]/.test(candidate)) continue;
    for (const [pattern, label] of STATUS_RULES) {
      if (pattern.test(candidate)) {
        status = label;
        statusCandidate = candidate;
        break;
      }
    }
    if (status) break;
  }
  if (!status) return null;

  const reviewerRe = /^[ ]{0,3}(?:[-*][ \t]+)?(?:\*\*)?Reviewer(?:\*\*)?[ \t]*[:：](?:\*\*)?[ \t]*([^\n]+)$/gim;
  let hasReviewerLine = false;
  let reviewerSlug = null;
  let reviewedSha = null;
  for (const m of prose.matchAll(reviewerRe)) {
    const cleaned = unwrapInline(m[1]);
    if (!cleaned || /^<[^>]+>/.test(cleaned)) continue;
    const primary = unwrapInline(cleaned.split(/[（(@]/)[0]);
    if (!primary || /^<[^>]+>/.test(primary)) continue;
    hasReviewerLine = true;
    reviewerSlug = mapAgentSlug(cleaned);
    reviewedSha = extractReviewedSha(cleaned);
    break;
  }

  if (status === 'review/re-review') {
    if (!hasReviewerLine && !STANDALONE_REREVIEW_RE.test(statusCandidate)) {
      return null;
    }
  } else if (!hasReviewerLine) {
    return null;
  }

  return {
    status,
    reviewedBy: reviewerSlug ? `reviewed-by/${reviewerSlug}` : null,
    reviewedSha,
  };
}

function parseTrustedReview(source) {
  if (!source?.user || source.user.type === 'Bot' || !TRUSTED_ASSOCIATIONS.has(source.author_association)) {
    return null;
  }
  return parseReviewComment(source.body);
}

function matchesReviewHead(parsed, liveHeadSha, reviewCommitId) {
  if (parsed.status === 'review/re-review') return true;
  if (!liveHeadSha || (reviewCommitId && reviewCommitId !== liveHeadSha)) return false;
  return parsed.reviewedSha ? liveHeadSha.startsWith(parsed.reviewedSha) : Boolean(reviewCommitId);
}

function createLabelWriter({ github, core }) {
  async function getCurrentLabels(owner, repo, issueNumber) {
    const { data } = await github.rest.issues.listLabelsOnIssue({
      owner,
      repo,
      issue_number: issueNumber,
      per_page: 100,
    });
    return new Set(data.map((l) => l.name));
  }

  async function applyLabelDiff(owner, repo, issueNumber, current, toRemove, toAdd) {
    const removed = [];
    const added = [];
    for (const name of toRemove) {
      if (!current.has(name)) continue;
      try {
        await github.rest.issues.removeLabel({
          owner,
          repo,
          issue_number: issueNumber,
          name,
        });
        current.delete(name);
        removed.push(name);
      } catch (err) {
        if (err?.status === 404) continue;
        if (err?.status === 403) {
          core.warning(`PR #${issueNumber}: insufficient permissions to remove label ${name}; skipping.`);
          return { removed, added };
        }
        throw err;
      }
    }
    const addList = [...new Set(toAdd)].filter((name) => !current.has(name));
    if (addList.length > 0) {
      try {
        await github.rest.issues.addLabels({
          owner,
          repo,
          issue_number: issueNumber,
          labels: addList,
        });
        for (const name of addList) {
          current.add(name);
          added.push(name);
        }
      } catch (err) {
        if (err?.status === 403) {
          core.warning(`PR #${issueNumber}: insufficient permissions to add labels ${addList.join(', ')}; skipping.`);
          return { removed, added };
        }
        throw err;
      }
    }
    return { removed, added };
  }

  async function syncReviewLabels(owner, repo, issueNumber, parsed) {
    const current = await getCurrentLabels(owner, repo, issueNumber);
    const toRemove = REVIEW_STATUS_LABELS.filter((label) => label !== parsed.status);
    const toAdd = [parsed.status];
    if (parsed.status === 'review/re-review') {
      toRemove.push(...REVIEWED_BY_LABELS);
    } else if (parsed.reviewedBy) {
      toAdd.push(parsed.reviewedBy);
    }
    const result = await applyLabelDiff(owner, repo, issueNumber, current, toRemove, toAdd);
    core.info(`PR #${issueNumber}: synced ${toAdd.join(' + ')}.`);
    return result;
  }

  return { getCurrentLabels, applyLabelDiff, syncReviewLabels };
}

module.exports = {
  AGENT_LABELS, REVIEW_STATUS_LABELS, REVIEWED_BY_LABELS, TRUSTED_ASSOCIATIONS,
  parseAgentLine, parseReviewComment, parseTrustedReview, matchesReviewHead, createLabelWriter,
};
