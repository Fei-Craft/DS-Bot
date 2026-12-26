const { REVIEW_STATUS_LABELS, parseTrustedReview, matchesReviewHead, createLabelWriter } = require('./pr-review-labels.cjs');

const ARTIFACT_PREFIX = 'fork-pr-review-';
const SUBMITTED_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED']);
const MAX_EVENT_DELAY_MS = 15 * 60_000;
const MAX_CLOCK_SKEW_MS = 30_000;

function isId(value) {
  return Number.isSafeInteger(value) && value > 0;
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

async function applyForkReview({ github, context, core, pullNumber, reviewId }) {
  const run = getSourceRun(context);
  if (!run || !isId(pullNumber) || !isId(reviewId)) return;
  const candidate = await getForkReview({ github, context, run, pullNumber, reviewId });
  if (!candidate) return;
  const { pr, review, submittedAt } = candidate;
  const headSha = pr.head.sha;
  const issueParams = { ...context.repo, issue_number: pullNumber, per_page: 100 };
  const listReviews = () => github.paginate(github.rest.pulls.listReviews, { ...context.repo, pull_number: pullNumber, per_page: 100 });
  const listComments = () => github.paginate(github.rest.issues.listComments, issueParams);
  const listTimeline = () => github.paginate(github.rest.issues.listEventsForTimeline, issueParams);

  // A delayed relay must not overwrite newer verdicts or manual decisions.
  const isSuperseded = (reviews, comments, timeline) => {
    if (timeline.some((event) => {
      if (!(Date.parse(event.created_at) >= submittedAt)) return false;
      if (event.event === 'base_ref_changed') return true;
      return (event.event === 'labeled' || event.event === 'unlabeled') &&
        event.actor?.type === 'User' && REVIEW_STATUS_LABELS.includes(event.label?.name);
    })) return true;
    if (reviews.some((other) => {
      const time = Date.parse(other.submitted_at);
      if (!(time > submittedAt || (time === submittedAt && other.id > review.id))) return false;
      // A later inline-thread reply is COMMENTED with an empty body and no Review:
      // header. That is not a verdict; only a parsed marker or a native approve /
      // request-changes submission supersedes the relayed review.
      if (getReviewMarker(other, headSha)) return true;
      return other.user?.id === review.user.id &&
        (other.state === 'APPROVED' || other.state === 'CHANGES_REQUESTED');
    })) return true;
    if (comments.some((comment) => {
      if (!(Date.parse(comment.created_at) >= submittedAt)) return false;
      const parsed = parseTrustedReview(comment);
      return parsed && matchesReviewHead(parsed, headSha, null);
    })) return true;
    return false;
  };

  const [reviews, comments, timeline] = await Promise.all([listReviews(), listComments(), listTimeline()]);
  if (isSuperseded(reviews, comments, timeline)) return;

  const liveCandidate = await getForkReview({ github, context, run, pullNumber, reviewId });
  if (!liveCandidate || liveCandidate.pr.base.ref !== pr.base.ref) return;

  // A retarget or manual label change can land while the live review is re-fetched;
  // re-read right before writing so the relay never applies a stale verdict.
  const [latestReviews, latestComments, latestTimeline] = await Promise.all([
    listReviews(), listComments(), listTimeline(),
  ]);
  if (isSuperseded(latestReviews, latestComments, latestTimeline)) return;

  const { syncReviewLabels } = createLabelWriter({ github, core });
  const { owner, repo } = context.repo;
  await syncReviewLabels(owner, repo, pullNumber, liveCandidate.marker);
}

module.exports = { resolveForkReview, applyForkReview };
