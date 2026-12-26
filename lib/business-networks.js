'use strict';

const { isPiece, line, Refusal } = require('./network-api');

// A placement belongs to the team computer. Membership in each group
// belongs to the signed-in person. Keep missing data distinct from "none".
function placements(entries) {
  if (!Array.isArray(entries)) return null;
  const seen = new Set();
  const placementIds = new Set();
  const networks = [];
  for (const entry of entries) {
    if (typeof entry?.slug !== 'string' || !isPiece(entry.slug) || seen.has(entry.slug)
      || !['waiting', 'in'].includes(entry.state)
      || (entry.paused !== undefined && typeof entry.paused !== 'boolean')) return null;
    // The server identifies a placement by record ID, independently of its network slug.
    if (entry.id !== undefined) {
      if (typeof entry.id !== 'string' || !entry.id.trim() || placementIds.has(entry.id)) return null;
      placementIds.add(entry.id);
    }
    seen.add(entry.slug);
    networks.push({ name: line(entry.name || entry.slug), slug: entry.slug,
      state: entry.paused ? 'paused' : entry.state, groups: null });
  }
  return networks;
}

function memberships({ groups, count }) {
  if (!Array.isArray(groups) || (count !== undefined && count !== groups.length)) return null;
  const ids = new Set();
  const slugs = new Set();
  for (const group of groups) {
    if (typeof group?.you?.member !== 'boolean') return null;
    // Mirror network_groups._card when the server also supplies the viewer's role.
    const { role, member } = group.you;
    if (role !== undefined) {
      if (role !== null && (typeof role !== 'string' || !role.trim() || role !== role.trim())) return null;
      if (member !== (role !== null && role !== 'banned')) return null;
    }
    if (group.id != null) {
      if (typeof group.id !== 'string' || !group.id || ids.has(group.id)) return null;
      ids.add(group.id);
    }
    if (group.slug != null) {
      if (typeof group.slug !== 'string' || !group.slug || slugs.has(group.slug)) return null;
      slugs.add(group.slug);
    }
  }
  return groups.map(g => ({ name: line(g.name || g.slug || 'Unnamed group'), slug: g.slug, joined: g.you.member }));
}

async function connections(api, computer, { requireComplete = false } = {}) {
  const networks = placements(computer.networks);
  if (!networks) return null;
  for (const network of networks) {
    if (network.state !== 'in') continue;
    try {
      network.groups = memberships(await api.call('GET', '/networks/' + network.slug + '/groups'));
      if (requireComplete && !network.groups) return null;
    } catch (err) {
      // A computer may be connected where the current person has no access.
      if (requireComplete || !(err instanceof Refusal) || err.status === 401) throw err;
    }
  }
  return networks;
}

module.exports = { connections };
