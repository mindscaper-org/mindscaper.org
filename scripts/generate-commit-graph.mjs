#!/usr/bin/env node
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
	COMMIT_GRAPH_DAYS,
	COMMIT_GRAPH_MAX_STAT_REQUESTS,
	COMMIT_GRAPH_REPO,
	COMMIT_GRAPH_REPOSITORIES,
	COMMIT_GRAPH_SNAPSHOT_PATH,
	buildCommitSnapshot,
	commitStatsBySha,
	fetchCommitStats,
	fetchCommitWindow,
	hasCommitStats,
	mergeCommitStats,
	parseCommitSnapshot,
	snapshotIsEquivalent,
	windowStartIso,
} from '../src/lib/commit-graph.js';

const output = fileURLToPath(new URL(`../public${COMMIT_GRAPH_SNAPSHOT_PATH}`, import.meta.url));
const days = Number(process.env.COMMIT_GRAPH_DAYS) || COMMIT_GRAPH_DAYS;
const token = process.env.GITHUB_TOKEN || '';
const statBudget = Number(process.env.COMMIT_GRAPH_MAX_STAT_REQUESTS ?? COMMIT_GRAPH_MAX_STAT_REQUESTS);
const sinceIso = windowStartIso(Date.now(), days);

const existing = await readFile(output, 'utf8').then(JSON.parse).catch((error) => {
	if (error.code === 'ENOENT') return null;
	throw error;
});
const previous = new Map((existing?.repositories ?? []).map((snapshot) => [snapshot.repo, snapshot]));
if (existing?.repo === 'LeoWattenberg/Soundscaper' || existing?.repo === COMMIT_GRAPH_REPO) {
	previous.set(COMMIT_GRAPH_REPO, existing);
}

const windows = [];
for (const { repo } of COMMIT_GRAPH_REPOSITORIES) {
	console.log(`Fetching ${repo} commits since ${sinceIso}${token ? ' with a token' : ' anonymously'}.`);
	const result = await fetchCommitWindow({ repo, sinceIso, token });
	if (result.truncated) {
		console.warn(`Stopped at ${result.pages} pages for ${repo}. The snapshot is missing older commits in the window.`);
	}
	const known = commitStatsBySha(parseCommitSnapshot(previous.get(repo))?.commits);
	const commits = mergeCommitStats(result.commits, known);
	const pending = commits.filter((commit) => !hasCommitStats(commit)).map((commit) => commit.sha);
	windows.push({ repo, commits, pending, truncated: result.truncated });
	console.log(`  ${commits.length} commits, ${pending.length} still need line counts.`);
}

// Share the request budget across repos. Fill smaller backlogs first so they leave room for larger ones.
const backlogs = windows.filter(({ pending }) => pending.length).sort((a, b) => a.pending.length - b.pending.length);
let remaining = Math.max(0, Math.floor(statBudget) || 0);
for (const [index, window] of backlogs.entries()) {
	if (!remaining) break;
	const shas = window.pending.slice(0, Math.ceil(remaining / (backlogs.length - index)));
	console.log(`Fetching ${shas.length} line counts for ${window.repo}.`);
	const fetched = await fetchCommitStats({ repo: window.repo, shas, token });
	window.commits = mergeCommitStats(window.commits, fetched.stats);
	remaining -= fetched.requests;
	if (fetched.rateLimited) {
		console.warn('GitHub rate limit reached while reading line counts. The next run continues the backfill.');
		break;
	}
}

const repositories = windows.map(({ repo, commits, truncated }) => buildCommitSnapshot(commits, { repo, days, truncated }));
if (existing?.repositories?.length === repositories.length &&
	repositories.every((snapshot) => snapshotIsEquivalent(previous.get(snapshot.repo), snapshot))) {
	console.log('The commit snapshot is up to date.');
} else {
	const snapshot = { generatedAt: new Date().toISOString(), repositories };
	const pendingOutput = `${output}.${process.pid}.tmp`;
	await mkdir(path.dirname(output), { recursive: true });
	try {
		await writeFile(pendingOutput, `${JSON.stringify(snapshot, null, '\t')}\n`);
		await rename(pendingOutput, output);
	} finally {
		await rm(pendingOutput, { force: true });
	}
	console.log(`Wrote ${repositories.reduce((sum, snapshot) => sum + snapshot.timestamps.length, 0)} commits across ${repositories.length} repositories.`);
}
