'use strict';

// Feed: the business group feed from the terminal, read receipts, post receipts.
// Auth: existing atris login. Business: nearest .atris/business.json above cwd.

const fs = require('fs');
const path = require('path');
const { ensureValidCredentials } = require('../utils/auth');
const { apiRequestJson } = require('../utils/api');

function showHelp() {
  console.log('');
  console.log('Usage: atris feed list [n] [--business <slug>] [--personal] [--author <name>] [--since <7d|24h>] [--full] [--json]');
  console.log('       atris feed post "<content>" [--business <slug>] [--personal]');
  console.log('       atris feed reply <post-id> "<content>" [--business <slug>] [--personal]');
  console.log('       atris feed claim <task-key> ["<note>"] [--business <slug>]');
  console.log('       atris feed report <task-key> <done|failed|blocked> "<summary>" [--business <slug>]');
  console.log('');
  console.log('Bare `atris feed` now opens the decision feed (atris feed --help). This group feed is `atris feed list`.');
  console.log('');
  console.log('Description:');
  console.log('  Read and write a workspace or personal computer feed.');
  console.log('  Posts should be receipts and state changes only: what shipped, what blocked, what changed.');
  console.log('');
  console.log('Options:');
  console.log('  --business <slug> Target a specific business or public workspace by slug or id.');
  console.log('  --personal        Target your personal computer feed (/ai-computer/feed).');
  console.log('  --author <name>   Only posts whose author matches (name, email prefix, or id prefix).');
  console.log('  --since <window>  Only posts newer than e.g. 7d, 48h.');
  console.log('  --full            Print full post bodies instead of one line each.');
  console.log('  --json            Machine-readable output.');
  console.log('  --help, -h        Show this help.');
  console.log('');
}

function findBusiness(startDir) {
  let dir = startDir;
  while (dir !== path.dirname(dir)) {
    const file = path.join(dir, '.atris', 'business.json');
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed.business_id) return { businessId: parsed.business_id, name: parsed.name || parsed.slug, root: dir };
      } catch { /* fall through to parent dirs */ }
    }
    dir = path.dirname(dir);
  }
  return null;
}

function loadAuthorAliases(workspaceRoot) {
  const file = path.join(workspaceRoot, '.atris', 'feed_authors.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function parseSince(raw) {
  const match = /^(\d+)([dh])$/.exec(String(raw || '').trim());
  if (!match) return null;
  const amount = parseInt(match[1], 10);
  const ms = match[2] === 'd' ? amount * 24 * 3600 * 1000 : amount * 3600 * 1000;
  return Date.now() - ms;
}

function authorLabel(post, aliases, selfId, selfEmail) {
  if (post.post_type === 'agent_post') return post.agent_name || post.author_display_name || 'agent';
  if (post.author_display_name) return post.author_display_name;
  const id = post.author_id || '';
  if (aliases[id]) return aliases[id];
  if (selfId && id === selfId) return (selfEmail || 'me').split('@')[0];
  return id ? id.slice(0, 8) : '?';
}

async function fetchPosts(businessId, token, want, feedBase = null) {
  const pageSize = 100;
  const basePath = feedBase || `/business/${businessId}/feed`;
  let all = [];
  for (let offset = 0; all.length < want; offset += pageSize) {
    const res = await apiRequestJson(
      `${basePath}?limit=${pageSize}&offset=${offset}`,
      { token, timeoutMs: 20000 }
    );
    const statusCode = res.statusCode || res.status;
    if (statusCode && statusCode >= 400) {
      throw new Error(`Feed fetch failed (${statusCode}): ${JSON.stringify(res.data)}`);
    }
    const page = Array.isArray(res.data?.posts) ? res.data.posts : Array.isArray(res.data) ? res.data : [];
    all = all.concat(page);
    if (page.length < pageSize) break;
  }
  return all;
}

function stripValueFlag(args, flag) {
  const out = [];
  let value = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && i + 1 < args.length) {
      value = String(args[i + 1]);
      i += 1;
    } else if (String(args[i]).startsWith(`${flag}=`)) {
      value = String(args[i]).slice(flag.length + 1);
    } else {
      out.push(args[i]);
    }
  }
  return { args: out, value };
}

async function feedCommand(args = []) {
  if (args.includes('--help') || args.includes('-h')) {
    showHelp();
    return 0;
  }

  const personal = args.includes('--personal');
  const bizParsed = stripValueFlag(args.filter((a) => a !== '--personal'), '--business');
  const authorParsed = stripValueFlag(bizParsed.args, '--author');
  const sinceParsed = stripValueFlag(authorParsed.args, '--since');
  const cleanArgs = sinceParsed.args;
  const explicitBusiness = bizParsed.value ? bizParsed.value.trim() : null;

  const business = personal
    ? { businessId: null, name: 'personal computer', root: process.cwd(), feedBase: '/ai-computer/feed' }
    : explicitBusiness
      ? { businessId: explicitBusiness, name: explicitBusiness, root: process.cwd(), feedBase: `/business/${encodeURIComponent(explicitBusiness)}/feed` }
      : findBusiness(process.cwd());
  if (!business) {
    console.error('✗ No .atris/business.json found above this directory. Run from a bound workspace, or pass --business <slug> or --personal.');
    return 1;
  }
  const feedBase = business.feedBase || `/business/${business.businessId}/feed`;

  const auth = await ensureValidCredentials(apiRequestJson);
  if (auth.error || !auth.credentials?.token) {
    console.error(`✗ Not logged in (${auth.error || 'no token'}). Run: atris login`);
    return 1;
  }
  const token = auth.credentials.token;
  const selfId = auth.credentials.user_id || auth.user?.id || null;
  const selfEmail = auth.credentials.email || auth.user?.email || null;

  const positional = [];
  for (let i = 0; i < cleanArgs.length; i++) {
    const a = cleanArgs[i];
    if (a.startsWith('--')) continue;
    positional.push(a);
  }
  const sub = positional[0] || 'list';

  if (sub === 'post') {
    const content = positional.slice(1).join(' ').trim();
    if (!content) {
      console.error('✗ Nothing to post. Usage: atris feed post "<content>"');
      return 1;
    }
    const res = await apiRequestJson(feedBase, {
      method: 'POST',
      token,
      body: { content: content.slice(0, 10000) },
      timeoutMs: 20000,
    });
    if (!res.data?.id) {
      console.error(`✗ Post failed: ${JSON.stringify(res.data)}`);
      return 1;
    }
    console.log(`✓ Posted to ${business.name || 'business'} feed (${res.data.id})`);
    return 0;
  }

  if (sub === 'reply') {
    const postId = positional[1];
    const content = positional.slice(2).join(' ').trim();
    if (!postId || !content) {
      console.error('✗ Usage: atris feed reply <post-id> "<content>"');
      return 1;
    }
    const res = await apiRequestJson(`${feedBase}/${encodeURIComponent(postId)}/replies`, {
      method: 'POST',
      token,
      body: { content: content.slice(0, 10000) },
      timeoutMs: 20000,
    });
    if (!res.data?.reply_id && !res.data?.id) {
      console.error(`✗ Reply failed: ${JSON.stringify(res.data)}`);
      return 1;
    }
    console.log(`✓ Replied to ${postId} (${res.data.reply_id || res.data.id})`);
    return 0;
  }

  if (sub === 'claim') {
    const taskKey = positional[1];
    const note = positional.slice(2).join(' ').trim();
    if (!taskKey) {
      console.error('✗ Usage: atris feed claim <task-key> ["<note>"]');
      return 1;
    }
    const res = await apiRequestJson(`${feedBase}/claim`, {
      method: 'POST',
      token,
      body: { task_key: taskKey, content: note || `Claimed ${taskKey}` },
      timeoutMs: 20000,
    });
    if (!res.ok) {
      console.error(`✗ Claim failed: ${JSON.stringify(res.data)}`);
      return 1;
    }
    console.log(`✓ Claimed ${taskKey}`);
    return 0;
  }

  if (sub === 'report') {
    const taskKey = positional[1];
    const status = positional[2];
    const summary = positional.slice(3).join(' ').trim();
    if (!taskKey || !['done', 'failed', 'blocked'].includes(status) || !summary) {
      console.error('✗ Usage: atris feed report <task-key> <done|failed|blocked> "<summary>"');
      return 1;
    }
    const res = await apiRequestJson(`${feedBase}/report`, {
      method: 'POST',
      token,
      body: { task_key: taskKey, status, content: summary },
      timeoutMs: 20000,
    });
    if (!res.ok) {
      console.error(`✗ Report failed: ${JSON.stringify(res.data)}`);
      return 1;
    }
    console.log(`✓ Reported ${taskKey} as ${status}`);
    return 0;
  }

  if (sub !== 'list') {
    console.error(`✗ Unknown subcommand: ${sub}`);
    showHelp();
    return 1;
  }

  const countArg = parseInt(positional[1], 10);
  const count = Number.isFinite(countArg) ? Math.max(1, Math.min(300, countArg)) : 15;
  const authorFlag = authorParsed.value ? authorParsed.value.toLowerCase() : null;
  const sinceFlag = sinceParsed.value === null ? null : parseSince(sinceParsed.value);
  if ((sinceParsed.value !== null || cleanArgs.includes('--since')) && sinceFlag === null) {
    console.error('✗ Bad --since window. Use forms like 7d or 48h.');
    return 1;
  }
  const full = cleanArgs.includes('--full');
  const json = cleanArgs.includes('--json');

  const aliases = loadAuthorAliases(business.root);
  // Over-fetch when filtering so the filtered result can still reach `count`.
  const fetchWant = authorFlag || sinceFlag ? 300 : count;
  let posts = await fetchPosts(business.businessId, token, fetchWant, feedBase);

  if (sinceFlag) posts = posts.filter((p) => Date.parse(p.created_at) >= sinceFlag);
  if (authorFlag) {
    posts = posts.filter((p) => {
      const label = authorLabel(p, aliases, selfId, selfEmail).toLowerCase();
      return label.includes(authorFlag) || String(p.author_id || '').startsWith(authorFlag);
    });
  }
  posts = posts.slice(0, count);

  if (json) {
    console.log(JSON.stringify(posts.map((p) => ({
      id: p.id,
      author: authorLabel(p, aliases, selfId, selfEmail),
      type: p.post_type,
      created_at: p.created_at,
      content: p.content,
    })), null, 2));
    return 0;
  }

  if (!posts.length) {
    console.log('No posts matched.');
    return 0;
  }

  for (const p of posts) {
    const when = String(p.created_at || '').slice(0, 16).replace('T', ' ');
    const who = authorLabel(p, aliases, selfId, selfEmail);
    if (full) {
      console.log(`─── ${who}, ${when}`);
      console.log(String(p.content || '').trim());
      console.log('');
    } else {
      const oneLine = String(p.content || '').replace(/\s+/g, ' ').slice(0, 120);
      console.log(`[${when}] ${who}: ${oneLine}`);
    }
  }
  return 0;
}

module.exports = {
  feedCommand,
  findBusiness,
  loadAuthorAliases,
  parseSince,
  authorLabel,
  fetchPosts,
};
