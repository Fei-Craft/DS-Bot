const { REVIEW_STATUS_LABELS, REVIEWED_BY_LABELS, parseTrustedReview, matchesReviewHead, createLabelWriter } = require('./pr-review-labels.cjs');

const ARTIFACT_PREFIX = 'fork-pr-review-';
const SUBMITTED_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED']);
const MAX_EVENT_DELAY_MS = 15 * 60_000;
const MAX_CLOCK_SKEW_MS = 30_000;

function isId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isAfter(timeA, idA, timeB, idB) {
  return timeA > timeB || (timeA === timeB && idA > idB);
}

function getSourceRun(context) {
  const { workflow_run: run, repository } = context.payload;
  if (
    run?.event !== 'pull_request_review' ||
    run.path !== '.github/workflows/pr-triage-labels.yml' ||
    run.conclusion !== 'success' ||
    run.run_attempt !== 1 ||
    !isId(run.id) || !isId(run.actor?.id) ||
    !isId(repository?.id) || run.repository?.id !== repository.id ||
    !/^[0-9a-f]{40}$/.test(run.head_sha || '') ||
    !run.head_branch || !Number.isFinite(Date.parse(run.created_at))
  ) return null;
  return run;
}

function matchesForkPull(pr, run, pullNumber) {
  return pr?.number === pullNumber && pr.state === 'open' &&
    pr.base?.repo?.id === run.repository.id &&
    isId(pr.head?.repo?.id) && pr.head.repo.id !== pr.base.repo.id &&
    pr.head.sha === run.head_sha && pr.head.ref === run.head_branch &&
    (!run.pull_requests?.length || run.pull_requests.some((pull) => pull.number === pullNumber));
}

function getReviewMarker(review, headSha) {
  if (!SUBMITTED_STATES.has(review?.state)) return null;
  const parsed = parseTrustedReview(review);
  const commitId = String(review.commit_id || '').toLowerCase();
  if (!parsed || (!commitId && parsed.status !== 'review/re-review')) return null;
  return matchesReviewHead(parsed, headSha.toLowerCase(), commitId) ? parsed : null;
}

async function getForkReview({ github, context, run, pullNumber, reviewId }) {
  const params = { ...context.repo, pull_number: pullNumber };
  try {
    const { data: pr } = await github.rest.pulls.get(params);
    if (!matchesForkPull(pr, run, pullNumber)) return null;

    const { data: review } = await github.rest.pulls.getReview({ ...params, review_id: reviewId });
    if (review?.id !== reviewId || review.user?.type !== 'User' || review.user.id !== run.actor.id) return null;
    const submittedAt = Date.parse(review.submitted_at);
    const delay = Date.parse(run.created_at) - submittedAt;
    if (!Number.isFinite(delay) || delay < -MAX_CLOCK_SKEW_MS || delay > MAX_EVENT_DELAY_MS) return null;

    const marker = getReviewMarker(review, pr.head.sha);
    return marker ? { pr, review, marker, submittedAt } : null;
  } catch (error) {
    if (error?.status === 404) return null;
    throw error;
  }
}

async function resolveForkReview({ github, context }) {
  const run = getSourceRun(context);
  if (!run) return null;

  // Use only the artifact name as a locator; never download or extract a fork archive.
  const artifacts = await github.paginate(github.rest.actions.listWorkflowRunArtifacts, {
    ...context.repo, run_id: run.id, per_page: 100,
  });
  const receipts = artifacts.filter((artifact) => !artifact.expired && artifact.name.startsWith(ARTIFACT_PREFIX));
  if (receipts.length !== 1) return null;
  const ids = /^fork-pr-review-([1-9]\d*)-([1-9]\d*)$/.exec(receipts[0].name);
  if (!ids) return null;
  const [pullNumber, reviewId] = ids.slice(1).map(Number);
  if (!isId(pullNumber) || !isId(reviewId)) return null;

  const candidate = await getForkReview({ github, context, run, pullNumber, reviewId });
  return candidate ? { pullNumber, reviewId } : null;
}

function hasRetargetOrForcePush(timeline, sinceTs) {
  return timeline.some((event) => {
    if (!(Date.parse(event.created_at) >= sinceTs)) return false;
    return event.event === 'base_ref_changed' || event.event === 'head_ref_force_pushed';
  });
}

function hasManualLabelChange(timeline, sinceTs) {
  return timeline.some((event) => {
    if (!(Date.parse(event.created_at) >= sinceTs)) return false;
    return (event.event === 'labeled' || event.event === 'unlabeled') &&
      event.actor?.type === 'User' && REVIEW_STATUS_LABELS.includes(event.label?.name);
  });
}

function matchingCommentsSince(comments, headSha, sinceTs) {
  const matched = [];
  for (const comment of comments) {
    if (!(Date.parse(comment.created_at) >= sinceTs)) continue;
    const parsed = parseTrustedReview(comment);
    if (parsed && matchesReviewHead(parsed, headSha, null)) {
      matched.push({ comment, parsed });
    }
  }
  return matched;
}

// Resolve the effective trusted review on `headSha` at or after `base`:
// - A delayed relay must not overwrite newer comments, retargets, or manual label edits.
// - When out-of-order `resolve` jobs cause an older review to evict a newer pending
//   `apply-labels` job inside `pr-triage-fork-apply-<pr>`, adopt the newest valid
//   unsuperseded trusted review on the same live `headSha` directly so its verdict is
//   never lost.
function resolveEffectiveReview(base, reviews, comments, timeline, headSha) {
  const candidates = [{
    review: base.review,
    marker: base.marker,
    submittedAt: base.submittedAt,
    nativeOnly: false,
  }];
  for (const other of reviews) {
    if (!other || other.id === base.review.id) continue;
    const time = Date.parse(other.submitted_at);
    if (!Number.isFinite(time) || !isAfter(time, other.id, base.submittedAt, base.review.id)) continue;
    // A later inline-thread reply is COMMENTED with an empty body and no Review:
    // header. Only a parsed trusted marker or a native approve / request-changes
    // submission supersedes the relayed review.
    const marker = other.user?.type === 'User' ? getReviewMarker(other, headSha) : null;
    if (marker) {
      candidates.push({ review: other, marker, submittedAt: time, nativeOnly: false });
    } else if (
      other.user?.id === base.review.user.id &&
      (other.state === 'APPROVED' || other.state === 'CHANGES_REQUESTED')
    ) {
      candidates.push({ review: other, marker: null, submittedAt: time, nativeOnly: true });
    }
  }
  candidates.sort((a, b) => (a.submittedAt - b.submittedAt) || (a.review.id - b.review.id));
  const newest = candidates.at(-1);
  if (!newest || newest.nativeOnly) return null;
  if (hasRetargetOrForcePush(timeline, newest.submittedAt)) return null;
  if (hasManualLabelChange(timeline, newest.submittedAt)) return null;
  if (matchingCommentsSince(comments, headSha, newest.submittedAt).length > 0) return null;
  return newest;
}

async function applyForkReview({ github, context, core, pullNumber, reviewId }) {
  const run = getSourceRun(context);
  if (!run || !isId(pullNumber) || !isId(reviewId)) return;
  const candidate = await getForkReview({ github, context, run, pullNumber, reviewId });
  if (!candidate) return;
  const { pr } = candidate;
  const headSha = pr.head.sha;
  const baseRef = pr.base.ref;
  const pullParams = { ...context.repo, pull_number: pullNumber };
  const issueParams = { ...context.repo, issue_number: pullNumber, per_page: 100 };
  const listReviews = () => github.paginate(github.rest.pulls.listReviews, { ...pullParams, per_page: 100 });
  const listComments = () => github.paginate(github.rest.issues.listComments, issueParams);
  const listTimeline = () => github.paginate(github.rest.issues.listEventsForTimeline, issueParams);

  const verifyLiveTarget = async (target) => {
    try {
      const { data: livePr } = await github.rest.pulls.get(pullParams);
      if (!matchesForkPull(livePr, run, pullNumber) || livePr.base.ref !== baseRef) return null;
      if (target.review.id === reviewId) {
        const { data: liveReview } = await github.rest.pulls.getReview({ ...pullParams, review_id: reviewId });
        if (liveReview?.id !== reviewId || liveReview.user?.type !== 'User' || liveReview.user.id !== run.actor.id) return null;
        const marker = getReviewMarker(liveReview, livePr.head.sha);
        return marker ? { ...target, review: liveReview, marker } : null;
      }
      const { data: liveReview } = await github.rest.pulls.getReview({ ...pullParams, review_id: target.review.id });
      if (liveReview?.id !== target.review.id || liveReview.user?.type !== 'User') return null;
      const marker = getReviewMarker(liveReview, livePr.head.sha);
      return marker ? { ...target, review: liveReview, marker } : null;
    } catch (error) {
      if (error?.status === 404) return null;
      throw error;
    }
  };

  const [reviews, comments, timeline] = await Promise.all([listReviews(), listComments(), listTimeline()]);
  const initialTarget = resolveEffectiveReview(candidate, reviews, comments, timeline, headSha);
  if (!initialTarget) return;

  let liveTarget = await verifyLiveTarget(initialTarget);
  if (!liveTarget) return;

  // A retarget, manual label change, or newer review can land while the live review is
  // re-fetched; re-read right before writing so the relay never applies a stale verdict.
  const [latestReviews, latestComments, latestTimeline] = await Promise.all([
    listReviews(), listComments(), listTimeline(),
  ]);
  const finalTarget = resolveEffectiveReview(candidate, latestReviews, latestComments, latestTimeline, headSha);
  if (!finalTarget) return;
  if (finalTarget.review.id !== liveTarget.review.id) {
    liveTarget = await verifyLiveTarget(finalTarget);
    if (!liveTarget) return;
  }

  const { getCurrentLabels, applyLabelDiff, syncReviewLabels } = createLabelWriter({ github, core });
  const { owner, repo } = context.repo;
  await syncReviewLabels(owner, repo, pullNumber, liveTarget.marker);

  // Post-write TOCTOU check: pr-triage-labels.yml (synchronize / base retarget) runs in
  // a separate workflow and may have seen no active verdict label before our write landed.
  // Re-fetch live state immediately and roll back if the PR moved, retargeted, closed,
  // dismissed the review, or received a superseding decision while we were writing.
  if (liveTarget.marker.status === 'review/re-review') return;

  let postPr = null;
  let postReview = null;
  try {
    ({ data: postPr } = await github.rest.pulls.get(pullParams));
    ({ data: postReview } = await github.rest.pulls.getReview({ ...pullParams, review_id: liveTarget.review.id }));
  } catch (error) {
    if (error?.status !== 404) throw error;
  }
  const [postReviews, postComments, postTimeline] = await Promise.all([
    listReviews(), listComments(), listTimeline(),
  ]);

  const movedOrRetargeted = postPr?.state === 'open' && (
    postPr.head?.sha !== headSha ||
    postPr.base?.ref !== baseRef ||
    hasRetargetOrForcePush(postTimeline, liveTarget.submittedAt)
  );
  if (movedOrRetargeted) {
    const current = await getCurrentLabels(owner, repo, pullNumber);
    const toRemove = ['review/approved', 'review/changes-requested', 'review/needs-decision', ...REVIEWED_BY_LABELS];
    await applyLabelDiff(owner, repo, pullNumber, current, toRemove, ['review/re-review']);
    core.info(`PR #${pullNumber}: rolled back stale fork review verdict after concurrent head move or base retarget.`);
    return;
  }

  const reviewStillValid = postPr?.state === 'open' &&
    postReview?.user?.type === 'User' &&
    Boolean(getReviewMarker(postReview, headSha));
  const postTarget = reviewStillValid
    ? resolveEffectiveReview(liveTarget, postReviews, postComments, postTimeline, headSha)
    : null;

  if (postTarget && postTarget.review.id === liveTarget.review.id) return;

  if (postTarget && postTarget.review.id !== liveTarget.review.id) {
    const verifiedNewer = await verifyLiveTarget(postTarget);
    if (verifiedNewer) {
      await syncReviewLabels(owner, repo, pullNumber, verifiedNewer.marker);
      return;
    }
  }

  const newerComments = matchingCommentsSince(postComments, headSha, liveTarget.submittedAt);
  const keepStatusFromComment = newerComments.some(({ parsed }) => parsed.status === liveTarget.marker.status);
  const current = await getCurrentLabels(owner, repo, pullNumber);
  const rollbackRemove = [];
  if (!keepStatusFromComment) rollbackRemove.push(liveTarget.marker.status);
  if (liveTarget.marker.reviewedBy && !newerComments.some(({ parsed }) => parsed.reviewedBy === liveTarget.marker.reviewedBy)) {
    rollbackRemove.push(liveTarget.marker.reviewedBy);
  }
  if (rollbackRemove.length > 0) {
    await applyLabelDiff(owner, repo, pullNumber, current, rollbackRemove, []);
    core.info(`PR #${pullNumber}: rolled back stale fork review labels (${rollbackRemove.join(', ')}).`);
  }
}

module.exports = { resolveForkReview, applyForkReview };
