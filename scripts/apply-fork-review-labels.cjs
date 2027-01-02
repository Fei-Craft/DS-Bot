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

function matchesOpenForkPull(pr, run, pullNumber) {
  return pr?.number === pullNumber && pr.state === 'open' &&
    pr.base?.repo?.id === run.repository.id &&
    isId(pr.head?.repo?.id) && pr.head.repo.id !== pr.base.repo.id &&
    pr.head.ref === run.head_branch &&
    (!run.pull_requests?.length || run.pull_requests.some((pull) => pull.number === pullNumber));
}

function matchesForkPull(pr, run, pullNumber) {
  return matchesOpenForkPull(pr, run, pullNumber) && pr.head.sha === run.head_sha;
}

function getReviewMarker(review, headSha) {
  if (!SUBMITTED_STATES.has(review?.state)) return null;
  const parsed = parseTrustedReview(review);
  const commitId = String(review.commit_id || '').toLowerCase();
  if (!parsed || (!commitId && parsed.status !== 'review/re-review')) return null;
  return matchesReviewHead(parsed, headSha.toLowerCase(), commitId) ? parsed : null;
}

async function getForkReview({ github, context, run, pullNumber, reviewId, allowStaleMarker = false }) {
  const params = { ...context.repo, pull_number: pullNumber };
  try {
    const { data: pr } = await github.rest.pulls.get(params);
    if (allowStaleMarker ? !matchesOpenForkPull(pr, run, pullNumber) : !matchesForkPull(pr, run, pullNumber)) return null;

    const { data: review } = await github.rest.pulls.getReview({ ...params, review_id: reviewId });
    if (review?.id !== reviewId || review.user?.type !== 'User' || review.user.id !== run.actor.id) return null;
    const submittedAt = Date.parse(review.submitted_at);
    const delay = Date.parse(run.created_at) - submittedAt;
    if (!Number.isFinite(delay) || delay < -MAX_CLOCK_SKEW_MS || delay > MAX_EVENT_DELAY_MS) return null;

    const marker = matchesForkPull(pr, run, pullNumber) ? getReviewMarker(review, pr.head.sha) : null;
    if (!marker && !allowStaleMarker) return null;
    return { pr, review, marker, submittedAt };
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

function sameMarker(a, b) {
  return Boolean(a && b) &&
    a.status === b.status &&
    (a.reviewedBy || null) === (b.reviewedBy || null);
}

function isSupersededByNative(candidate, reviews, matchState) {
  return reviews.some((other) => {
    if (!other || other.id === candidate.review.id) return false;
    if (other.user?.type !== 'User' || other.user.id !== candidate.review.user?.id) return false;
    if (other.state !== 'APPROVED' && other.state !== 'CHANGES_REQUESTED') return false;
    if (matchState && !matchState(other)) return false;
    const time = Date.parse(other.submitted_at);
    return Number.isFinite(time) && isAfter(time, other.id, candidate.submittedAt, candidate.review.id);
  });
}

function isEditedComment(comment, createdAt) {
  if (comment.updated_at == null) return false;
  const updatedAt = Date.parse(comment.updated_at);
  return !Number.isFinite(updatedAt) || updatedAt > createdAt;
}

function getLabelBacking({ reviews, comments, timeline, headSha, excludedReviewId, status, reviewedBy }) {
  let lastResetTs = -Infinity;
  const labelLastActor = new Map();
  for (const event of timeline) {
    const time = Date.parse(event.created_at);
    if (event.event === 'base_ref_changed' || event.event === 'head_ref_force_pushed') {
      if (Number.isFinite(time) && time > lastResetTs) lastResetTs = time;
      labelLastActor.clear();
      continue;
    }
    const name = event.label?.name;
    if (!name) continue;
    if (event.event === 'labeled') {
      labelLastActor.set(name, event.actor?.type === 'User' ? 'User' : 'Other');
    } else if (event.event === 'unlabeled') {
      labelLastActor.set(name, null);
    }
  }

  const entries = [];
  for (const other of reviews) {
    if (!other || other.id === excludedReviewId || other.user?.type !== 'User') continue;
    const time = Date.parse(other.submitted_at);
    if (!Number.isFinite(time) || time < lastResetTs) continue;
    const marker = getReviewMarker(other, headSha);
    if (!marker) continue;
    if (isSupersededByNative({ review: other, submittedAt: time }, reviews)) continue;
    entries.push({ time, id: other.id, marker, backed: true });
  }
  for (const comment of comments) {
    if (!comment || comment.user?.type !== 'User') continue;
    const time = Date.parse(comment.created_at);
    if (!Number.isFinite(time) || time < lastResetTs) continue;
    const marker = parseTrustedReview(comment);
    if (!marker || !matchesReviewHead(marker, headSha, null)) continue;
    // pr-triage-labels.yml triggers only on issue_comment creation, not edits, so an
    // edited comment's current body cannot be trusted as proof that label sync applied it.
    const edited = isEditedComment(comment, time);
    if (edited && marker.status === status) continue;
    entries.push({ time, id: isId(comment.id) ? comment.id : 0, marker, backed: !edited });
  }
  entries.sort((a, b) => (a.time - b.time) || (a.id - b.id));

  let lastReReviewIdx = -1;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].marker.status === 'review/re-review') lastReReviewIdx = i;
  }
  const latestDecision = entries.at(-1) || null;
  const statusBackedByReview = Boolean(
    latestDecision &&
    latestDecision.backed &&
    latestDecision.marker.status === status &&
    !hasManualLabelChange(timeline, latestDecision.time)
  );
  const hasManualUnlabelSince = (label, sinceTs) => timeline.some((event) =>
    Date.parse(event.created_at) >= sinceTs &&
    event.event === 'unlabeled' &&
    event.actor?.type === 'User' &&
    event.label?.name === label
  );
  const reviewedByBackedByReview = Boolean(
    reviewedBy &&
    entries.slice(lastReReviewIdx + 1).some((entry) =>
      entry.backed &&
      entry.marker.status !== 'review/re-review' &&
      entry.marker.reviewedBy === reviewedBy &&
      !hasManualUnlabelSince(reviewedBy, entry.time)
    )
  );
  const backedStatus = (
    latestDecision &&
    latestDecision.backed &&
    latestDecision.marker.status !== 'review/re-review' &&
    !hasManualLabelChange(timeline, latestDecision.time)
  ) ? latestDecision.marker.status : null;
  const backedReviewedBy = [...new Set(
    entries.slice(lastReReviewIdx + 1)
      .filter((entry) =>
        entry.backed &&
        entry.marker.status !== 'review/re-review' &&
        entry.marker.reviewedBy &&
        !hasManualUnlabelSince(entry.marker.reviewedBy, entry.time)
      )
      .map((entry) => entry.marker.reviewedBy)
  )];
  return {
    statusBacked: statusBackedByReview || labelLastActor.get(status) === 'User',
    reviewedByBacked: Boolean(
      reviewedBy && (reviewedByBackedByReview || labelLastActor.get(reviewedBy) === 'User')
    ),
    backedStatus,
    backedReviewedBy,
    latestDecisionTime: latestDecision && latestDecision.backed ? latestDecision.time : -Infinity,
  };
}

// Resolve the effective trusted review on `headSha` at or after `base`:
// - A delayed relay must not overwrite newer comments, retargets, or manual label edits.
// - When out-of-order `resolve` jobs cause an older review to evict a newer pending
//   `apply-labels` job inside `pr-triage-fork-apply-<pr>`, adopt the newest valid
//   unsuperseded trusted review on the same live `headSha` directly so its verdict is
//   never lost.
function resolveEffectiveReview(base, reviews, comments, timeline, headSha) {
  const candidates = base.marker
    ? [{
      review: base.review,
      marker: base.marker,
      submittedAt: base.submittedAt,
    }]
    : [];
  for (const other of reviews) {
    if (!other || other.id === base.review.id) continue;
    const time = Date.parse(other.submitted_at);
    if (!Number.isFinite(time) || !isAfter(time, other.id, base.submittedAt, base.review.id)) continue;
    const marker = other.user?.type === 'User' ? getReviewMarker(other, headSha) : null;
    if (marker) {
      candidates.push({ review: other, marker, submittedAt: time });
    }
  }
  candidates.sort((a, b) => (a.submittedAt - b.submittedAt) || (a.review.id - b.review.id));
  const newest = candidates.at(-1);
  if (!newest) return null;
  // A later inline-thread reply is COMMENTED with an empty body and no Review:
  // header. Only a later native approve / request-changes submission by the
  // candidate's own author supersedes that candidate (whether original or adopted).
  if (isSupersededByNative(newest, reviews)) return null;
  if (hasRetargetOrForcePush(timeline, newest.submittedAt)) return null;
  if (hasManualLabelChange(timeline, newest.submittedAt)) return null;
  if (matchingCommentsSince(comments, headSha, newest.submittedAt).length > 0) return null;
  return newest;
}

function refreshCandidateBase(candidate, reviews, headSha) {
  const live = reviews.find((other) => other && other.id === candidate.review.id);
  if (!live || live.user?.type !== 'User' || live.user.id !== candidate.review.user?.id) {
    return { ...candidate, marker: null };
  }
  return {
    ...candidate,
    review: live,
    marker: getReviewMarker(live, headSha),
  };
}

async function applyForkReview({ github, context, core, pullNumber, reviewId }) {
  const run = getSourceRun(context);
  if (!run || !isId(pullNumber) || !isId(reviewId)) return;
  const candidate = await getForkReview({ github, context, run, pullNumber, reviewId, allowStaleMarker: true });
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
      if (!matchesOpenForkPull(livePr, run, pullNumber) || livePr.head.sha !== headSha || livePr.base.ref !== baseRef) return null;
      if (target.review.id === reviewId) {
        if (!matchesForkPull(livePr, run, pullNumber)) return null;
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
  const initialBase = refreshCandidateBase(candidate, reviews, headSha);
  const initialTarget = resolveEffectiveReview(initialBase, reviews, comments, timeline, headSha);
  if (!initialTarget) return;

  let liveTarget = await verifyLiveTarget(initialTarget);
  if (!liveTarget) return;

  // A retarget, manual label change, dismissal/edit, or newer review can land while the live
  // review is re-fetched; re-read and refresh candidate right before writing.
  const [latestReviews, latestComments, latestTimeline] = await Promise.all([
    listReviews(), listComments(), listTimeline(),
  ]);
  const refreshedBase = refreshCandidateBase(candidate, latestReviews, headSha);
  const finalTarget = resolveEffectiveReview(refreshedBase, latestReviews, latestComments, latestTimeline, headSha);
  if (!finalTarget) return;
  if (finalTarget.review.id !== liveTarget.review.id || !sameMarker(finalTarget.marker, liveTarget.marker)) {
    liveTarget = await verifyLiveTarget(finalTarget);
    if (!liveTarget) return;
  }

  const { getCurrentLabels, applyLabelDiff, syncReviewLabels } = createLabelWriter({ github, core });
  const { owner, repo } = context.repo;
  const written = await syncReviewLabels(owner, repo, pullNumber, liveTarget.marker);
  const addedByRelay = new Set(written?.added ?? []);
  const removedByRelay = new Set(written?.removed ?? []);

  // Post-write TOCTOU check: pr-triage-labels.yml (synchronize / base retarget) runs in
  // a separate workflow and may have seen no active verdict label before our write landed.
  // Re-fetch live state immediately and roll back if the PR moved, retargeted, closed,
  // edited/dismissed the review, or received a superseding decision while we were writing.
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
    if (liveTarget.marker.status === 'review/re-review') return;
    const current = await getCurrentLabels(owner, repo, pullNumber);
    const toRemove = ['review/approved', 'review/changes-requested', 'review/needs-decision', ...REVIEWED_BY_LABELS];
    await applyLabelDiff(owner, repo, pullNumber, current, toRemove, ['review/re-review']);
    core.info(`PR #${pullNumber}: rolled back stale fork review verdict after concurrent head move or base retarget.`);
    return;
  }

  const postMarker = postPr?.state === 'open' && postReview?.user?.type === 'User'
    ? getReviewMarker(postReview, headSha)
    : null;
  const postBase = { ...liveTarget, review: postReview ?? liveTarget.review, marker: postMarker };
  const postTarget = postPr?.state === 'open'
    ? resolveEffectiveReview(postBase, postReviews, postComments, postTimeline, headSha)
    : null;

  if (postTarget && postTarget.review.id === liveTarget.review.id && sameMarker(postTarget.marker, liveTarget.marker)) return;

  const backing = getLabelBacking({
    reviews: postReviews,
    comments: postComments,
    timeline: postTimeline,
    headSha,
    excludedReviewId: liveTarget.review.id,
    status: liveTarget.marker.status,
    reviewedBy: liveTarget.marker.reviewedBy,
  });

  if (postTarget && (postTarget.review.id !== liveTarget.review.id || !sameMarker(postTarget.marker, liveTarget.marker))) {
    const verifiedNewer = await verifyLiveTarget(postTarget);
    if (verifiedNewer) {
      await syncReviewLabels(owner, repo, pullNumber, verifiedNewer.marker);
      const staleReviewedBy = Boolean(
        liveTarget.marker.reviewedBy &&
        verifiedNewer.marker.status !== 'review/re-review' &&
        verifiedNewer.marker.reviewedBy !== liveTarget.marker.reviewedBy &&
        (addedByRelay.has(liveTarget.marker.reviewedBy) || !postMarker || postMarker.reviewedBy !== liveTarget.marker.reviewedBy) &&
        !backing.reviewedByBacked
      );
      if (staleReviewedBy) {
        const currentAfter = await getCurrentLabels(owner, repo, pullNumber);
        await applyLabelDiff(owner, repo, pullNumber, currentAfter, [liveTarget.marker.reviewedBy], []);
      }
      return;
    }
  }

  const supersededByConflictingNative = Boolean(
    postMarker &&
    isSupersededByNative(postBase, postReviews, (other) =>
      (other.state === 'APPROVED' && liveTarget.marker.status !== 'review/approved') ||
      (other.state === 'CHANGES_REQUESTED' && liveTarget.marker.status !== 'review/changes-requested')
    )
  );
  const statusInvalidated = postPr?.state === 'open' && (
    !postMarker ||
    postMarker.status !== liveTarget.marker.status ||
    supersededByConflictingNative
  );
  const reviewedByInvalidated = Boolean(liveTarget.marker.reviewedBy) && postPr?.state === 'open' && (
    !postMarker ||
    postMarker.reviewedBy !== liveTarget.marker.reviewedBy
  );

  const manualStatusState = new Map();
  let lastManualLabeledStatus = null;
  const priorManualLabeledAt = new Map();
  for (const event of postTimeline) {
    const time = Date.parse(event.created_at);
    if (event.event === 'base_ref_changed' || event.event === 'head_ref_force_pushed') {
      priorManualLabeledAt.clear();
      continue;
    }
    if (event.event !== 'labeled' && event.event !== 'unlabeled') continue;
    const name = event.label?.name;
    if (!REVIEW_STATUS_LABELS.includes(name)) continue;
    if (event.actor?.type === 'User') {
      if (event.event === 'labeled') {
        priorManualLabeledAt.set(name, Number.isFinite(time) ? time : 0);
      } else {
        priorManualLabeledAt.delete(name);
      }
      if (time >= liveTarget.submittedAt) {
        manualStatusState.set(name, event.event);
        if (event.event === 'labeled') {
          lastManualLabeledStatus = name;
        } else if (lastManualLabeledStatus === name) {
          lastManualLabeledStatus = null;
        }
      }
    } else if (event.event === 'labeled') {
      priorManualLabeledAt.delete(name);
    }
  }
  let priorManualStatus = null;
  let priorManualTime = -Infinity;
  for (const [name, time] of priorManualLabeledAt) {
    if (
      name !== liveTarget.marker.status &&
      removedByRelay.has(name) &&
      time > backing.latestDecisionTime &&
      time >= priorManualTime
    ) {
      priorManualStatus = name;
      priorManualTime = time;
    }
  }
  const manualLabeledStatus = manualStatusState.get(liveTarget.marker.status) === 'labeled';
  const current = await getCurrentLabels(owner, repo, pullNumber);
  const rollbackRemove = [];
  const shouldRemoveStatus = liveTarget.marker.status === 'review/re-review'
    ? addedByRelay.has(liveTarget.marker.status)
    : (addedByRelay.has(liveTarget.marker.status) || statusInvalidated);
  if (
    shouldRemoveStatus &&
    !backing.statusBacked &&
    !manualLabeledStatus
  ) {
    rollbackRemove.push(liveTarget.marker.status);
  }
  if (
    liveTarget.marker.reviewedBy &&
    (addedByRelay.has(liveTarget.marker.reviewedBy) || reviewedByInvalidated) &&
    !backing.reviewedByBacked
  ) {
    rollbackRemove.push(liveTarget.marker.reviewedBy);
  }
  const rollbackAdd = [];
  const hasRemainingStatus = REVIEW_STATUS_LABELS.some((label) => current.has(label) && !rollbackRemove.includes(label));
  if (
    lastManualLabeledStatus &&
    lastManualLabeledStatus !== liveTarget.marker.status &&
    manualStatusState.get(lastManualLabeledStatus) === 'labeled' &&
    removedByRelay.has(lastManualLabeledStatus) &&
    !current.has(lastManualLabeledStatus) &&
    !hasRemainingStatus
  ) {
    rollbackAdd.push(lastManualLabeledStatus);
  } else if (
    backing.backedStatus &&
    backing.backedStatus !== liveTarget.marker.status &&
    removedByRelay.has(backing.backedStatus) &&
    !current.has(backing.backedStatus) &&
    !hasRemainingStatus
  ) {
    rollbackAdd.push(backing.backedStatus);
  } else if (
    priorManualStatus &&
    !current.has(priorManualStatus) &&
    !hasRemainingStatus
  ) {
    rollbackAdd.push(priorManualStatus);
  }
  if (liveTarget.marker.status === 'review/re-review' && rollbackRemove.includes('review/re-review')) {
    for (const label of backing.backedReviewedBy) {
      if (removedByRelay.has(label) && !current.has(label) && !rollbackAdd.includes(label)) {
        rollbackAdd.push(label);
      }
    }
  }
  if (rollbackRemove.length > 0 || rollbackAdd.length > 0) {
    await applyLabelDiff(owner, repo, pullNumber, current, rollbackRemove, rollbackAdd);
    core.info(`PR #${pullNumber}: rolled back stale fork review labels (removed: ${rollbackRemove.join(', ') || 'none'}; restored: ${rollbackAdd.join(', ') || 'none'}).`);
  }
}

module.exports = { resolveForkReview, applyForkReview };
