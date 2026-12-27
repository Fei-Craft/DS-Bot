// Repository history model and its read views. Adapted from repo-xray (MIT, see NOTICE).
import { StringDecoder } from 'node:string_decoder';
import { COUPLE, MAX_MONTH_BUCKETS, MIN_TS, clampTs, coKind, mapView, maxTs, minusMonths, ym, ymLabel } from './codemap.js';

export const ALGO_VERSION = 9;
// A repository larger than these is refused with a clear error instead of read without bound.
export const MAX_COMMITS = 200_000;
export const MAX_PATHS = 100_000;
export const MAX_FILE_ENTRIES = 500_000;
export const MAX_STREAM_BYTES = 64 * 1024 * 1024;
const tooLarge = (message) => Object.assign(new Error(message), { code: 'bot/too-large' });
const FIX_RE = 'fix|bug|broken'; // skill 2c (git --grep, case-insensitive, full message)
const FIRE_RE = /revert|hotfix|emergency|rollback/i; // skill 2e (oneline subject)
const SEP = '\x1f';

/**
 * Build the in-memory history model with one streaming `git log` pass.
 *
 * Every command reads the same commit: the one resolved here, or the one the caller pinned.
 * A repository that is being committed to while the model is built therefore cannot tear the
 * history, the fix list and the tree across two commits.
 * @param {string} dir
 * @param {{ signal?: AbortSignal, onProgress?: (n: number) => void, run: Function, head?: string, gitDir?: string, streamLimit?: number, maxFileEntries?: number }} opts
 */
export async function buildModel(dir, { signal, onProgress, run, head: pinned, gitDir, streamLimit = MAX_STREAM_BYTES, maxFileEntries = MAX_FILE_ENTRIES } = {}) {
  if (typeof run !== 'function') throw new TypeError('buildModel needs the git function of a runner');
  const maxStreamBytes = Number.isFinite(streamLimit) && streamLimit > 0 ? streamLimit : MAX_STREAM_BYTES;
  const maxEntries = Number.isFinite(maxFileEntries) && maxFileEntries > 0 ? maxFileEntries : MAX_FILE_ENTRIES;
  const repoArgs = typeof gitDir === 'string' && gitDir !== '' ? ['--git-dir', gitDir] : ['-C', dir];
  const head = pinned ?? (await run([...repoArgs, 'rev-parse', 'HEAD'], { signal, timeout: 20_000 })).trim();
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) throw Object.assign(new Error('This repository has no commits yet'), { code: 'bot/refused' });
  const commitCount = Number((await run([...repoArgs, 'rev-list', '--count', head], { signal, timeout: 60_000 })).trim());
  if (Number.isFinite(commitCount) && commitCount > MAX_COMMITS) {
    throw tooLarge(`This repository has ${commitCount} commits; the analysis reads at most ${MAX_COMMITS}.`);
  }
  let overflow = false;
  let branch = '';
  try {
    branch = (await run([...repoArgs, 'symbolic-ref', '--short', '-q', 'HEAD'], { signal, timeout: 20_000 })).trim();
  } catch {}
  const branches = (await run([...repoArgs, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'], { signal, timeout: 60_000 }))
    .split('\n')
    .filter((r) => r && !r.endsWith('/HEAD')).length;

  const authors = [];
  const authorIdx = new Map();
  const paths = [];
  const pathIdx = new Map();
  const commits = [];
  let cur = null;
  let field = 'status';
  let status = '';
  let rest = '';
  let totalFileEntries = 0;
  let streamBytes = 0;
  const decoder = new StringDecoder('utf8');
  const internAuthor = (name, email) => {
    const key = `${name}\x00${email}`;
    let i = authorIdx.get(key);
    if (i === undefined) {
      i = authors.length;
      authors.push({ name, email });
      authorIdx.set(key, i);
    }
    return i;
  };
  const internPath = (p) => {
    let i = pathIdx.get(p);
    if (i === undefined) {
      i = paths.length;
      paths.push(p);
      pathIdx.set(p, i);
    }
    return i;
  };
  const triggerOverflow = () => {
    if (!overflow) {
      overflow = true;
      pass.abort();
    }
  };
  const handleField = (raw) => {
    if (overflow) return;
    if (field === 'header') {
      if (commits.length >= MAX_COMMITS) {
        triggerOverflow();
        return;
      }
      const f = raw.split(SEP);
      cur = { sha: f[0], a: internAuthor(f[1] || '(unknown)', (f[2] || '').toLowerCase()), ad: f[3], at: Number(f[4]), ct: Number(f[5]), merge: (f[6] || '').trim().includes(' '), subj: f.slice(7).join(SEP), files: [] };
      commits.push(cur);
      if (commits.length % 2000 === 0) onProgress?.(commits.length);
      field = 'status';
      return;
    }
    if (field === 'status') {
      if (raw === '') field = 'header';
      else {
        status = raw.trim()[0];
        field = status === 'R' || status === 'C' ? 'old-path' : 'path';
      }
      return;
    }
    if (field === 'old-path') {
      field = 'path';
      return;
    }
    field = 'status';
    const p = raw;
    if (!cur || !p || !status) return;
    if (totalFileEntries >= maxEntries || (!pathIdx.has(p) && paths.length >= MAX_PATHS)) {
      triggerOverflow();
      return;
    }
    totalFileEntries++;
    cur.files.push(internPath(p), status.charCodeAt(0));
  };
  // The streaming pass below is bounded too: past either cap it stops the read at once.
  const pass = new AbortController();
  const onOuterAbort = () => pass.abort();
  if (signal?.aborted) pass.abort();
  signal?.addEventListener('abort', onOuterAbort, { once: true });
  try {
    await run(
      [...repoArgs, 'log', '--no-show-signature', '--no-color', '--no-use-mailmap', '--root', '--encoding=UTF-8', '-M100%', '--date=format:%Y-%m-%d', `--format=tformat:%x00%H${SEP}%an${SEP}%ae${SEP}%ad${SEP}%at${SEP}%ct${SEP}%P${SEP}%s`, '--name-status', '-z', head],
      {
        signal: pass.signal,
        timeout: 180_000,
        streamLimit: maxStreamBytes,
        onStdout: (chunk) => {
          if (overflow) return;
          streamBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.length;
          if (streamBytes > maxStreamBytes) {
            triggerOverflow();
            return;
          }
          const text = rest + (typeof chunk === 'string' ? chunk : decoder.write(chunk));
          const fields = text.split('\0');
          rest = fields.pop() || '';
          for (const part of fields) handleField(part);
        },
      },
    );
  } catch (error) {
    if (error?.code === 'overflow') overflow = true;
    else if (!overflow) throw error;
  } finally {
    signal?.removeEventListener('abort', onOuterAbort);
  }
  const tooLargeError = () => tooLarge(`This repository is larger than the analysis reads (at most ${MAX_COMMITS} commits, ${MAX_PATHS} paths, ${maxEntries} file changes, and ${Math.max(1, Math.round(maxStreamBytes / (1024 * 1024)))} MiB of history).`);
  if (overflow) throw tooLargeError();
  const tail = rest + decoder.end();
  if (tail) {
    handleField(tail);
  }
  if (overflow) throw tooLargeError();
  if (!commits.length) throw Object.assign(new Error('This repository has no commits yet'), { code: 'bot/refused' });

  const fixOut = await run([...repoArgs, 'log', '--no-show-signature', '--no-color', '-i', '-E', `--grep=${FIX_RE}`, '--format=%H', head], { signal, timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
  const fix = new Set(fixOut.split('\n').filter(Boolean));
  for (const c of commits) {
    c.fix = fix.has(c.sha);
    c.fire = FIRE_RE.test(c.subj);
    c.files = Int32Array.from(c.files);
  }

  // Tree at HEAD (for "still exists" and tech stack).
  const tree = [];
  const treeOut = await run([...repoArgs, 'ls-tree', '-r', '-z', '--full-tree', head], { signal, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
  for (const line of treeOut.split('\0')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, oid] = line.slice(0, tab).split(' ');
    if (type !== 'blob') continue;
    tree.push({ path: line.slice(tab + 1), oid, mode });
  }
  const pathCount = new Int32Array(paths.length);
  for (const c of commits) for (let i = 0; i < c.files.length; i += 2) pathCount[c.files[i]]++;
  const model = { head, branch, branches, authors, paths, pathCount, pathIdx, commits, tree, treeSet: new Set(tree.map((t) => t.path)), builtAt: Date.now() };
  model.ids = { raw: rawIdentities(authors), merged: mergedIdentities(authors, commits) };
  return model;
}

// ---------------------------------------------------------------------------
// Identities
// raw    = skill parity: one identity per %an (case-sensitive)
// merged = union by case-insensitive name and by email; bot-like identities
//          (project tokens, [bot], agent accounts) form their own groups
// ---------------------------------------------------------------------------

const BOT_EMAIL = /(^|[._+-])bot[s]?([._+-]|@)|\[bot\]|project_\d+_bot|group_\d+_bot|^(agent|ci|build|robot|automation|deploy)@|^agent@/i;
const BOT_NAME = /\[bot\]|(^|[\s_-])bot$|^bot[\s_-]|^(dependabot|renovate|github-actions|gitlab-ci|semantic-release|greenkeeper|snyk-bot|mergify|codecov|pre-commit-ci)\b|(^|\s)agent$|^test[\s_-]?agent$/i;
export function isBot(a) {
  if (/\[bot\]@users\.noreply\.github\.com$/.test(a.email)) return true;
  const ghUser = /@users\.noreply\.github\.com$/.test(a.email);
  return (!ghUser && BOT_EMAIL.test(a.email)) || BOT_NAME.test(a.name);
}

function rawIdentities(authors) {
  const byName = new Map();
  const names = [];
  const idOf = new Int32Array(authors.length);
  authors.forEach((a, i) => {
    let id = byName.get(a.name);
    if (id === undefined) {
      id = names.length;
      names.push(a.name);
      byName.set(a.name, id);
    }
    idOf[i] = id;
  });
  return { idOf, names, bot: names.map(() => false), mode: 'raw' };
}

function mergedIdentities(authors, commits) {
  const parent = authors.map((_, i) => i);
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a, b) => {
    a = find(a);
    b = find(b);
    if (a !== b) parent[b] = a;
  };
  const bot = authors.map(isBot);
  const firstByKey = new Map();
  authors.forEach((a, i) => {
    const keys = [`${bot[i] ? 'b' : 'h'}:n:${a.name.trim().toLowerCase()}`];
    if (a.email && !bot[i] && /@/.test(a.email)) keys.push(`h:e:${a.email}`);
    for (const k of keys) {
      const j = firstByKey.get(k);
      if (j === undefined) firstByKey.set(k, i);
      else union(j, i);
    }
  });
  const counts = new Int32Array(authors.length);
  for (const c of commits) counts[c.a]++;
  const groups = new Map();
  authors.forEach((_, i) => {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(i);
  });
  const names = [];
  const botFlags = [];
  const aliases = [];
  const idOf = new Int32Array(authors.length);
  for (const members of groups.values()) {
    const id = names.length;
    const byName = new Map();
    for (const m of members) byName.set(authors[m].name, (byName.get(authors[m].name) || 0) + counts[m]);
    const sorted = [...byName.entries()].sort((a, b) => b[1] - a[1]);
    names.push(sorted[0][0]);
    aliases.push(sorted.slice(1).map(([n]) => n));
    botFlags.push(members.every((m) => bot[m]));
    for (const m of members) idOf[m] = id;
  }
  const humanNames = new Set(names.filter((_, i) => !botFlags[i]).map((n) => n.toLowerCase()));
  names.forEach((n, i) => {
    if (botFlags[i] && humanNames.has(n.toLowerCase())) names[i] = `${n} (token)`;
  });
  return { idOf, names, bot: botFlags, aliases, mode: 'merged' };
}

// ---------------------------------------------------------------------------
// Report (mirrors codebase-recon SKILL.md)
// ---------------------------------------------------------------------------

const DAY = 86_400;
const YMD_RE = /^(-?\d+)-(\d{1,2})-(\d{1,2})$/;

function parseYmd(ad) {
  if (typeof ad !== 'string') return null;
  const m = YMD_RE.exec(ad);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!Number.isSafeInteger(year) || month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day, ym: year * 12 + (month - 1) };
}
const compareYmd = (a, b) => a.year - b.year || a.month - b.month || a.day - b.day;
const monthOf = (ad) => {
  const p = parseYmd(ad);
  return p ? `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}` : String(ad || '').slice(0, 7);
};
function topDir(p) {
  const parts = p.split('/');
  if (parts.length <= 1) return '(root)';
  return parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts[0];
}

const ymdOf = (sec) => {
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Daily commit counts (author date, merges included like momentum) for the 365 days ending at anchor. */
function buildActivity(commits, anchor, refNow) {
  const end = ymdOf(anchor);
  const start = ymdOf(anchor - 364 * DAY);
  const startP = parseYmd(start);
  const endP = parseYmd(end);
  /** @type {Record<string, number>} */
  const daily = {};
  for (const c of commits) {
    if (c.ct > refNow) continue;
    const p = parseYmd(c.ad);
    if (p && startP && endP && compareYmd(p, startP) >= 0 && compareYmd(p, endP) <= 0) {
      daily[c.ad] = (daily[c.ad] || 0) + 1;
    }
  }
  return { start, end, daily };
}

export function buildReport(model, { now = Math.floor(Date.now() / 1000), identity = 'merged' } = {}) {
  const { commits, paths } = model;
  const ident = model.ids[identity] || model.ids.merged;
  const authors = ident.names;
  const who = (c) => ident.idOf[c.a];
  const human = (id) => !ident.bot[id];
  const refNow = Number.isFinite(now) ? now : Math.floor(Date.now() / 1000);

  // Phase 1: Probe — compute actual min/max valid author dates across non-future commits
  // rather than assuming commits[0].ad >= commits[commits.length - 1].ad.
  let total = 0;
  let latest = '';
  let first = '';
  let firstParsed = null;
  let latestParsed = null;
  let maxCt = -Infinity;
  for (const c of commits) {
    if (c.ct > refNow) continue;
    total++;
    const ct = clampTs(c.ct, refNow);
    if (ct > maxCt) maxCt = ct;
    const p = parseYmd(c.ad);
    if (!p) continue;
    if (firstParsed === null || compareYmd(p, firstParsed) < 0) {
      firstParsed = p;
      first = c.ad;
    }
    if (latestParsed === null || compareYmd(p, latestParsed) > 0) {
      latestParsed = p;
      latest = c.ad;
    }
  }
  const tier = total < 500 ? 'small' : total <= 10_000 ? 'medium' : 'large';
  const N = { small: 10, medium: 20, large: 30 }[tier];
  const windowMonths = { small: null, medium: 12, large: 6 }[tier];
  let anchor = clampTs(refNow, refNow);
  let anchorFallback = false;
  let since = windowMonths ? minusMonths(anchor, windowMonths) : -Infinity;
  if (windowMonths && Number.isFinite(maxCt) && maxCt < since) {
    anchor = maxCt;
    since = minusMonths(anchor, windowMonths);
    anchorFallback = true;
  }
  const windowLabel = windowMonths ? (windowMonths === 12 ? '1 year ago' : '6 months ago') : 'all time';
  const inWin = (c) => c.ct <= refNow && clampTs(c.ct, refNow) >= since;

  // 2a hotspots / 2c bug magnets / 2f recently added
  const hot = new Map();
  const bug = new Map();
  const added = new Map();
  let windowCommits = 0;
  for (const c of commits) {
    if (!inWin(c)) continue;
    windowCommits++;
    const f = c.files;
    for (let i = 0; i < f.length; i += 2) {
      const p = f[i];
      hot.set(p, (hot.get(p) || 0) + 1);
      if (c.fix) bug.set(p, (bug.get(p) || 0) + 1);
      if (f[i + 1] === 65 /* A */) added.set(p, (added.get(p) || 0) + 1);
    }
  }
  const rank = (m) => [...m.entries()].sort((a, b) => b[1] - a[1] || (paths[a[0]] < paths[b[0]] ? -1 : 1));
  const asList = (ranked, n) => ranked.slice(0, n).map(([p, count], i) => ({ path: paths[p], count, rank: i + 1, exists: model.treeSet.has(paths[p]) }));
  const hotspots = asList(rank(hot), N);
  const bugMagnets = asList(rank(bug), N);
  const recentFiles = asList(rank(added), N);
  const addedDirs = new Map();
  for (const [p, n] of added) addedDirs.set(topDir(paths[p]), (addedDirs.get(topDir(paths[p])) || 0) + n);

  // Per-file all-time ownership (non-merge), needed for risk ownership.
  const ownersOf = (pathStr) => {
    const pi = model.pathIdx.get(pathStr) ?? -1;
    const counts = new Map();
    for (const c of commits) {
      if (c.ct > refNow || c.merge || !human(who(c))) continue;
      const f = c.files;
      for (let i = 0; i < f.length; i += 2) if (f[i] === pi) {
        counts.set(who(c), (counts.get(who(c)) || 0) + 1);
        break;
      }
    }
    const sum = [...counts.values()].reduce((s, n) => s + n, 0);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([a, n]) => ({ name: authors[a], commits: n, share: sum ? n / sum : 0 }));
  };

  // Cross-ref 1+2: high-risk files
  const bugRank = new Map(bugMagnets.map((b) => [b.path, b]));
  const highRisk = hotspots
    .filter((h) => bugRank.has(h.path))
    .map((h) => {
      const b = bugRank.get(h.path);
      const owners = ownersOf(h.path);
      return { path: h.path, hotRank: h.rank, bugRank: b.rank, hotCount: h.count, bugCount: b.count, exists: h.exists, owner: owners[0] || null, owners };
    });

  // 2b bus factor + 2g active contributors (3B: ranked by person)
  const per = new Map();
  const cutoff3m = minusMonths(refNow, 3);
  const months12 = [];
  {
    const d = new Date(anchor * 1000);
    for (let i = 11; i >= 0; i--) {
      const x = new Date(d.getFullYear(), d.getMonth() - i, 1);
      months12.push(`${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}`);
    }
  }
  const m12Index = new Map(months12.map((m, i) => [m, i]));
  const botCommits = new Map();
  for (const c of commits) {
    if (c.ct > refNow || c.merge) continue;
    if (!human(who(c))) {
      botCommits.set(who(c), (botCommits.get(who(c)) || 0) + 1);
      continue;
    }
    const ct = clampTs(c.ct, refNow);
    const adP = parseYmd(c.ad);
    let p = per.get(who(c));
    if (!p) {
      p = { a: who(c), commits: 0, first: c.ad, last: c.ad, firstP: adP, lastP: adP, lastCt: ct, active: false, window: 0, fixes: 0, dirs: new Map(), monthly: new Array(12).fill(0) };
      per.set(who(c), p);
    }
    p.commits++;
    if (adP) {
      if (!p.firstP || compareYmd(adP, p.firstP) < 0) {
        p.firstP = adP;
        p.first = c.ad;
      }
      if (!p.lastP || compareYmd(adP, p.lastP) > 0) {
        p.lastP = adP;
        p.last = c.ad;
      }
    }
    if (ct > p.lastCt) p.lastCt = ct;
    if (ct <= refNow && ct >= cutoff3m) p.active = true;
    if (inWin(c)) p.window++;
    if (c.fix) p.fixes++;
    const mi = m12Index.get(monthOf(c.ad));
    if (ct <= refNow && mi !== undefined) p.monthly[mi]++;
    const f = c.files;
    const seen = new Set();
    for (let i = 0; i < f.length; i += 2) {
      const d = topDir(paths[f[i]]);
      if (seen.has(d)) continue;
      seen.add(d);
      p.dirs.set(d, (p.dirs.get(d) || 0) + 1);
    }
  }
  const nonMerge = [...per.values()].reduce((s, p) => s + p.commits, 0);
  const ranked = [...per.values()].sort((a, b) => b.commits - a.commits || (authors[a.a] < authors[b.a] ? -1 : 1));
  const contributors = ranked.slice(0, 100).map((p, i) => ({
    rank: i + 1,
    name: authors[p.a],
    aliases: ident.aliases?.[p.a] || [],
    commits: p.commits,
    share: nonMerge ? p.commits / nonMerge : 0,
    first: p.first,
    last: p.last,
    active: p.active,
    window: p.window,
    fixes: p.fixes,
    dirs: [...p.dirs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5),
    monthly: p.monthly,
  }));
  const totalContributors = per.size;
  const active3m = ranked.filter((p) => p.active).length;
  let acc = 0;
  let half = 0;
  for (const p of ranked) {
    acc += p.commits;
    half++;
    if (acc >= nonMerge / 2) break;
  }
  const busFactor = {
    total: totalContributors,
    active3m,
    ratio: totalContributors ? active3m / totalContributors : 0,
    warn: totalContributors > 0 && active3m / totalContributors < 0.3,
    halfCount: half,
    topShare: ranked[0] ? ranked[0].commits / nonMerge : 0,
  };

  // 2d momentum (all commits, author month) + cross-ref 4
  // Clamp monthly buckets to [MIN_TS, refNow + 1 year] and cap at MAX_MONTH_BUCKETS anchored
  // to the most recent bounded month, so skewed dates never cause unbounded iteration or OOM.
  const minYm = ym(MIN_TS);
  const maxYm = ym(maxTs(refNow));
  const monthCounts = new Map();
  let minBucketYm = Infinity;
  let maxBucketYm = -Infinity;
  for (const c of commits) {
    if (c.ct > refNow) continue;
    const p = parseYmd(c.ad);
    const rawYm = p ? p.ym : ym(clampTs(Number.isFinite(c.at) ? c.at : c.ct, refNow));
    const bucketYm = Math.max(minYm, Math.min(maxYm, rawYm));
    if (bucketYm < minBucketYm) minBucketYm = bucketYm;
    if (bucketYm > maxBucketYm) maxBucketYm = bucketYm;
    const key = ymLabel(bucketYm);
    monthCounts.set(key, (monthCounts.get(key) || 0) + 1);
  }
  const allMonths = [];
  if (!anchorFallback) maxBucketYm = Math.max(maxBucketYm, ym(anchor));
  if (Number.isFinite(minBucketYm) && Number.isFinite(maxBucketYm)) {
    const startYm = Math.max(minBucketYm, maxBucketYm - MAX_MONTH_BUCKETS + 1);
    for (let n = startYm; n <= maxBucketYm; n++) {
      const key = ymLabel(n);
      allMonths.push({ m: key, n: monthCounts.get(key) || 0 });
    }
  }
  const nowMonth = ymLabel(ym(anchor));
  const complete = allMonths.filter((x) => !(x.m === nowMonth && !anchorFallback));
  const partialMonth = complete.length !== allMonths.length ? nowMonth : null;
  const last3 = complete.slice(-3);
  const prev3 = complete.slice(-6, -3);
  const avg = (a) => (a.length ? a.reduce((s, x) => s + x.n, 0) / a.length : 0);
  const lastAvg = avg(last3);
  const prevAvg = avg(prev3);
  let trend = 'stable';
  if (prev3.length === 3 && prevAvg > 0 && lastAvg > prevAvg * 1.2) trend = 'rising';
  else if (prev3.length === 3 && lastAvg < prevAvg * 0.8) trend = 'declining';
  else {
    const six = complete.slice(-6);
    const changes = [];
    for (let i = 1; i < six.length; i++) if (six[i - 1].n > 0) changes.push(Math.abs(six[i].n - six[i - 1].n) / six[i - 1].n);
    if (changes.length >= 3 && changes.reduce((s, x) => s + x, 0) / changes.length > 0.5) trend = 'erratic';
  }
  if (prev3.length < 3) trend = 'insufficient';

  // 2e firefighting
  const fires = commits.filter((c) => inWin(c) && c.fire);
  const firefighting = {
    count: fires.length,
    total: windowCommits,
    rate: windowCommits ? fires.length / windowCommits : 0,
    list: fires.slice(0, 60).map((c) => ({ sha: c.sha, subj: c.subj, date: c.ad, author: authors[who(c)], kind: (c.subj.match(FIRE_RE)?.[0] || '').toLowerCase() })),
    kinds: Object.entries(fires.reduce((m, c) => ((m[(c.subj.match(FIRE_RE)?.[0] || '').toLowerCase()] = (m[(c.subj.match(FIRE_RE)?.[0] || '').toLowerCase()] || 0) + 1), m), {})).sort((a, b) => b[1] - a[1]),
  };

  // Problems (deterministic signals)
  const problems = [];
  if (highRisk.length) {
    problems.push({ level: 'warn', anchor: 'risk', title: `${highRisk.length} high-risk files: hotspots that are also fixed often`, detail: highRisk.slice(0, 3).map((h) => h.path.split('/').pop()).join(', ') });
    const solo = highRisk.filter((h) => h.exists && h.owner && h.owner.share >= 0.8);
    if (solo.length) problems.push({ level: 'warn', anchor: 'risk', filter: 'solo', title: `${solo.length} high-risk files are maintained by one person (≥80% of commits)`, detail: solo.slice(0, 3).map((h) => `${h.path.split('/').pop()} → ${h.owner.name}`).join(', ') });
  } else {
    problems.push({ level: 'good', anchor: 'risk', title: 'Hotspots and bug magnets do not overlap', detail: 'From the skill: "No files appear in both lists — good sign."' });
  }
  if (busFactor.warn) problems.push({ level: 'warn', anchor: 'people', title: `Few active contributors: ${active3m} / ${totalContributors} (${Math.round(busFactor.ratio * 100)}%)`, detail: 'Fewer than 30% of all contributors were active in the last 3 months, so knowledge may sit with a few people' });
  if (busFactor.halfCount <= 2 && totalContributors >= 4) problems.push({ level: 'warn', anchor: 'people', title: `${busFactor.halfCount} people wrote more than half of the commits`, detail: `${contributors.slice(0, busFactor.halfCount).map((c) => c.name).join(', ')}` });
  if (trend === 'declining') problems.push({ level: 'warn', anchor: 'momentum', title: `Commit cadence is falling: ${Math.round(lastAvg)} a month over the last 3 months, ${Math.round(prevAvg)} in the 3 before`, detail: 'Down by more than 20%' });
  if (trend === 'erratic') problems.push({ level: 'info', anchor: 'momentum', title: 'Commit cadence is uneven', detail: 'Month-over-month change averaged more than 50% in recent months' });
  if (trend === 'rising') problems.push({ level: 'good', anchor: 'momentum', title: `Commit cadence is rising: ${Math.round(lastAvg)} a month over the last 3 months, ${Math.round(prevAvg)} in the 3 before`, detail: 'Up by more than 20%' });
  if (firefighting.rate >= 0.05) problems.push({ level: 'warn', anchor: 'fire', title: `Firefighting commits are ${(firefighting.rate * 100).toFixed(1)}% (${firefighting.count} / ${windowCommits})`, detail: firefighting.kinds.map(([k, n]) => `${k} ${n}`).join(', ') });
  else if (firefighting.count) problems.push({ level: 'info', anchor: 'fire', title: `${firefighting.count} revert / hotfix commits in the window (${(firefighting.rate * 100).toFixed(1)}%)`, detail: firefighting.kinds.map(([k, n]) => `${k} ${n}`).join(', ') });
  if (anchorFallback) problems.push({ level: 'info', anchor: 'vitals', title: `No commits in the last ${windowMonths === 12 ? 'year' : 'six months'}`, detail: `The last commit was on ${latest}, so the analysis window ends there` });
  const deletedHot = hotspots.filter((h) => !h.exists).length;
  if (deletedHot >= Math.max(3, N / 4)) problems.push({ level: 'info', anchor: 'risk', filter: 'deleted', title: `${deletedHot} hotspots were deleted or renamed at HEAD`, detail: 'Their history still counts as hotspots, so read the files that exist today' });

  // Recommendations (skill template)
  const readList = (highRisk.length ? highRisk : hotspots).filter((x) => x.exists !== false).slice(0, 3).map((x) => x.path);
  const talkFile = (highRisk[0] || hotspots.find((h) => h.exists) || hotspots[0])?.path;
  const talkOwner = talkFile ? (highRisk[0]?.owner || ownersOf(talkFile)[0]) : null;
  const watchOut = [];
  if (trend === 'declining') watchOut.push('Commit cadence is falling');
  if (trend === 'erratic') watchOut.push('Commit cadence is uneven');
  if (busFactor.warn) watchOut.push('Few active contributors, so knowledge is concentrated');
  if (firefighting.rate >= 0.05) watchOut.push('Many commits are firefighting');
  const recommendations = { startReading: readList, talkTo: talkOwner ? { name: talkOwner.name, file: talkFile, share: talkOwner.share } : null, watchOut };

  return {
    algo: ALGO_VERSION,
    identity: ident.mode,
    bots: [...botCommits.entries()].sort((a, b) => b[1] - a[1]).map(([id, n]) => ({ name: authors[id], commits: n })),
    head: model.head,
    branch: model.branch,
    vitals: { commits: total, first, latest, branches: model.branches, tier, N, window: windowLabel, since: Number.isFinite(since) ? since : null, anchorFallback, windowCommits, files: model.tree.length },
    hotspots,
    bugMagnets,
    highRisk,
    recentlyAdded: { files: recentFiles, dirs: [...addedDirs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10), total: [...added.values()].reduce((s, n) => s + n, 0) },
    contributors,
    busFactor,
    momentum: { months: allMonths, trend, lastAvg, prevAvg, partialMonth },
    firefighting,
    problems,
    recommendations,
    activity: buildActivity(commits, anchor, refNow),
    // Overview thumbnail of the code map: HEAD structure (files), window activity, small budget.
    codemap: mapView(model, { since: Number.isFinite(since) ? since : null, lite: true, maxBlocks: 20, risk: new Set(highRisk.map((h) => h.path)), now: refNow }),
    generatedAt: Date.now(),
  };
}

function bucketYmOf(c, minYm, maxYm, refNow) {
  const p = parseYmd(c.ad);
  const rawYm = p ? p.ym : ym(clampTs(Number.isFinite(c.at) ? c.at : c.ct, refNow));
  return Math.max(minYm, Math.min(maxYm, rawYm));
}

function finalizeBoundedMonths(monthCounts) {
  if (!monthCounts.size) return [];
  let maxBucketYm = -Infinity;
  for (const m of monthCounts.keys()) if (m > maxBucketYm) maxBucketYm = m;
  const cutoffYm = maxBucketYm - MAX_MONTH_BUCKETS + 1;
  return [...monthCounts.entries()]
    .filter(([m]) => m >= cutoffYm)
    .sort((a, b) => a[0] - b[0])
    .map(([m, n]) => [ymLabel(m), n]);
}

function identOf(model, identity) {
  return Object.hasOwn(model.ids, identity) ? model.ids[identity] : model.ids.merged;
}

/** Drill-down for one file. */
export function fileDetail(model, path, { identity = 'merged', now = Math.floor(Date.now() / 1000) } = {}) {
  const pi = model.pathIdx.get(path);
  if (pi === undefined) return null;
  const ident = identOf(model, identity);
  const refNow = Number.isFinite(now) ? now : Math.floor(Date.now() / 1000);
  const minYm = ym(MIN_TS);
  const maxYm = ym(maxTs(refNow));
  const owners = new Map();
  const months = new Map();
  const list = [];
  const co = new Map();
  let coRevs = 0;
  let firstAdd = null;
  let fixes = 0;
  let total = 0;
  for (const c of model.commits) {
    if (c.ct > refNow) continue;
    const f = c.files;
    let st = 0;
    for (let i = 0; i < f.length; i += 2) if (f[i] === pi) {
      st = f[i + 1];
      break;
    }
    if (!st) continue;
    total++;
    // Co-change with code-maat's thresholds: non-merge commits of at most 30 files.
    if (!c.merge && f.length / 2 <= COUPLE.maxChangeset) {
      coRevs++;
      for (let i = 0; i < f.length; i += 2) if (f[i] !== pi) co.set(f[i], (co.get(f[i]) || 0) + 1);
    }
    if (c.fix) fixes++;
    const id = ident.idOf[c.a];
    if (!c.merge && !ident.bot[id]) owners.set(id, (owners.get(id) || 0) + 1);
    const bucketYm = bucketYmOf(c, minYm, maxYm, refNow);
    months.set(bucketYm, (months.get(bucketYm) || 0) + 1);
    if (st === 65) firstAdd = c.ad;
    if (list.length < 40) list.push({ sha: c.sha, subj: c.subj, date: c.ad, author: ident.names[id], bot: ident.bot[id], fix: c.fix, fire: c.fire, status: String.fromCharCode(st) });
  }
  const sum = [...owners.values()].reduce((s, n) => s + n, 0);
  const ranked = [...co]
    .map(([q, n]) => ({ path: model.paths[q], shared: n, degree: coRevs ? n / coRevs : 0, exists: model.treeSet.has(model.paths[q]) }))
    .sort((a, b) => b.degree - a.degree || (a.path < b.path ? -1 : 1));
  const tag = (x) => ({ ...x, degree: Math.round(x.degree * 1000) / 1000, kind: coKind(model, path, x.path) });
  const strong = ranked.filter((x) => x.shared >= COUPLE.minShared && x.degree >= COUPLE.minDegree).slice(0, 8).map(tag);
  return {
    path,
    exists: model.treeSet.has(path),
    coupling: { revs: coRevs, strong, weak: strong.length ? [] : ranked.filter((x) => x.shared >= 3).slice(0, 3).map(tag), ...COUPLE },
    total,
    fixes,
    firstAdd,
    owners: [...owners.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([a, n]) => ({ name: ident.names[a], commits: n, share: sum ? n / sum : 0 })),
    ownerCount: owners.size,
    months: finalizeBoundedMonths(months),
    commits: list,
  };
}

/** Drill-down for one contributor (by display name in the chosen identity mode). */
export function personDetail(model, name, { identity = 'merged', now = Math.floor(Date.now() / 1000) } = {}) {
  const ident = identOf(model, identity);
  const id = ident.names.indexOf(name);
  if (id < 0) return null;
  const refNow = Number.isFinite(now) ? now : Math.floor(Date.now() / 1000);
  const minYm = ym(MIN_TS);
  const maxYm = ym(maxTs(refNow));
  const files = new Map();
  const dirs = new Map();
  const months = new Map();
  const list = [];
  let commits = 0;
  let merges = 0;
  let fixes = 0;
  let first = null;
  let last = null;
  let firstP = null;
  let lastP = null;
  for (const c of model.commits) {
    if (c.ct > refNow || ident.idOf[c.a] !== id) continue;
    if (c.merge) {
      merges++;
      continue;
    }
    commits++;
    if (c.fix) fixes++;
    const adP = parseYmd(c.ad);
    if (adP) {
      if (!firstP || compareYmd(adP, firstP) < 0) {
        firstP = adP;
        first = c.ad;
      }
      if (!lastP || compareYmd(adP, lastP) > 0) {
        lastP = adP;
        last = c.ad;
      }
    } else {
      if (!last) last = c.ad;
      first = c.ad;
    }
    const bucketYm = bucketYmOf(c, minYm, maxYm, refNow);
    months.set(bucketYm, (months.get(bucketYm) || 0) + 1);
    const seen = new Set();
    for (let i = 0; i < c.files.length; i += 2) {
      const p = c.files[i];
      files.set(p, (files.get(p) || 0) + 1);
      const d = topDir(model.paths[p]);
      if (!seen.has(d)) {
        seen.add(d);
        dirs.set(d, (dirs.get(d) || 0) + 1);
      }
    }
    if (list.length < 30) list.push({ sha: c.sha, subj: c.subj, date: c.ad, fix: c.fix, fire: c.fire });
  }
  return {
    name,
    bot: ident.bot[id],
    aliases: ident.aliases?.[id] || [],
    commits,
    merges,
    fixes,
    first,
    last,
    months: finalizeBoundedMonths(months),
    files: [...files.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([p, n]) => ({ path: model.paths[p], count: n, exists: model.treeSet.has(model.paths[p]) })),
    dirs: [...dirs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
    recent: list,
  };
}

/** ⌘K search over all historical paths and contributors. */
export function search(model, q, { identity = 'merged', limit = 12, now = Math.floor(Date.now() / 1000) } = {}) {
  const needle = String(q || '').trim().toLowerCase();
  if (!needle) return { files: [], people: [] };
  const ident = identOf(model, identity);
  const refNow = Number.isFinite(now) ? now : Math.floor(Date.now() / 1000);
  const hasFuture = model.commits.some((c) => c.ct > refNow);
  let pathCount = model.pathCount;
  if (hasFuture) {
    pathCount = new Int32Array(model.paths.length);
    for (const c of model.commits) {
      if (c.ct > refNow) continue;
      for (let i = 0; i < c.files.length; i += 2) pathCount[c.files[i]]++;
    }
  }
  const files = [];
  for (let i = 0; i < model.paths.length; i++) {
    const p = model.paths[i];
    const lower = p.toLowerCase();
    const at = lower.indexOf(needle);
    if (at < 0) continue;
    const exists = model.treeSet.has(p);
    const count = pathCount[i];
    if (count === 0 && !exists) continue;
    const base = lower.slice(lower.lastIndexOf('/') + 1);
    const score = (base === needle ? 4000 : base.startsWith(needle) ? 3000 : base.includes(needle) ? 2000 : 0) + (exists ? 1000 : 0) + Math.min(999, count);
    files.push({ path: p, count, exists, score });
  }
  files.sort((a, b) => b.score - a.score);
  const counts = new Map();
  for (const c of model.commits) if (c.ct <= refNow && !c.merge) counts.set(ident.idOf[c.a], (counts.get(ident.idOf[c.a]) || 0) + 1);
  const people = [];
  ident.names.forEach((n, id) => {
    const hay = [n, ...(ident.aliases?.[id] || [])].join(' ').toLowerCase();
    if (hay.includes(needle)) people.push({ name: n, commits: counts.get(id) || 0, bot: ident.bot[id] });
  });
  people.sort((a, b) => b.commits - a.commits);
  return { files: files.slice(0, limit).map(({ score, ...f }) => f), people: people.slice(0, 6) };
}
