#!/usr/bin/env node
/**
 * Refreshes `web/src/data/github-stats.json` from the public GitHub API
 * (stars, forks, total release downloads, latest version, and top code/issue contributors).
 * Modeled after Motty's weekly contributor & star wall automation.
 */

import fs from 'node:fs';
import path from 'node:path';

const REPO = process.env.GITHUB_REPOSITORY || 'zhitongblog/solomd';
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const OUT_PATH = path.resolve('web/src/data/github-stats.json');

async function ghJson(endpoint) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'solomd-stats-bot',
  };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  const res = await fetch(`https://api.github.com/${endpoint}`, { headers });
  if (!res.ok) {
    throw new Error(`GitHub API ${endpoint} failed: HTTP ${res.status}`);
  }
  return res.json();
}

async function fetchAllReleases() {
  const all = [];
  for (let page = 1; page <= 5; page += 1) {
    const batch = await ghJson(`repos/${REPO}/releases?per_page=100&page=${page}`);
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

async function main() {
  const [repo, releases, contributors] = await Promise.all([
    ghJson(`repos/${REPO}`),
    fetchAllReleases(),
    ghJson(`repos/${REPO}/contributors?per_page=50`),
  ]);

  let totalDownloads = 0;
  let latestTag = '';
  for (const rel of releases) {
    if (rel.draft) continue;
    if (!latestTag && !rel.prerelease) latestTag = rel.tag_name;
    for (const asset of rel.assets || []) {
      totalDownloads += Number(asset.download_count || 0);
    }
  }

  const topContributors = (Array.isArray(contributors) ? contributors : [])
    .filter((c) => c && c.type === 'User' && !String(c.login || '').endsWith('[bot]'))
    .slice(0, 30)
    .map((c) => ({
      login: c.login,
      avatar: c.avatar_url,
      url: c.html_url,
      contributions: c.contributions,
    }));

  const snapshot = {
    repo: REPO,
    updatedAt: new Date().toISOString().slice(0, 10),
    stars: Number(repo.stargazers_count || 0),
    forks: Number(repo.forks_count || 0),
    openIssues: Number(repo.open_issues_count || 0),
    releaseCount: releases.filter((r) => !r.draft).length,
    latestTag,
    totalDownloads,
    contributors: topContributors,
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
  console.log(
    `Updated ${OUT_PATH}: ${snapshot.stars} stars, ${snapshot.forks} forks, ${snapshot.totalDownloads} release downloads, ${topContributors.length} contributors`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
