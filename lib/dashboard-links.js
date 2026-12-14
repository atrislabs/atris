'use strict';

const { getAppBaseUrl } = require('../utils/api');
const { CAMPAIGN_ID } = require('./campaign-schema');

// The web project shell accepts the stable business ID even after a rename.
// Slugs can also collide with pages like /dashboard/settings.
function businessDashboardUrl(businessId) {
  const base = getAppBaseUrl() + '/dashboard';
  return businessId ? base + '/' + encodeURIComponent(businessId) : base;
}

function accountSettingsUrl() {
  return getAppBaseUrl() + '/dashboard/settings';
}

function modelSettingsUrl(businessId) {
  const settings = accountSettingsUrl() + '?focus=models';
  return businessId ? settings + '&computer=' + encodeURIComponent(businessId) : settings;
}

// Match DASHBOARD_RESERVED_SEGMENTS in atrisos-web/app/dashboard/preview/project-params.ts.
// These pages never name a project, even if a business has the same slug.
const dashboardPages = new Set(`
  activity admin aeo agents agreements analytics apps autonomous billing blocks board brief
  calendar campaigns chat chat-core code commerce components computer computer-orb connections
  contacts crm design developer docs drive element email files finance flows gm groups growth
  gtm help inbox invites invoices journal knowledge learn learning legal lib library loop loops
  mail map markets me memories memory messages metrics money morning new-business nexus
  onboarding orb outbound people personal popshare preview profile projects purchases rainmaker
  raises researcher sentinel sessions settings sites skills social squad squads tables taskboard
  tasks team templates tools usage vault voice wallet webhooks wiki work workspace workspaces
  write
`.trim().split(/\s+/));

// Only read the project segment. The member, view and query never belong
// in the business API request. Older CLI output used /dashboard/gm/<id>.
function businessFromDashboard(link) {
  try {
    const base = new URL(getAppBaseUrl() + '/dashboard/');
    const url = new URL(link, base);
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return null;
    const parts = url.pathname.slice(base.pathname.length).replace(/\/$/, '').split('/');
    if (parts.length > 2) return null;
    const [project, member] = parts.map(decodeURIComponent);
    if (project === 'gm' || project === 'code') return member || null;
    if (dashboardPages.has(project.toLowerCase()) || (project === '99' && !member)) return null;
    return project.trim() || null;
  } catch {
    return null;
  }
}

// Preserve whether this came from the web. A link must never resolve via a
// local nickname or the business associated with the current directory.
function parseBusinessSelector(input) {
  const raw = String(input ?? '').trim();
  const isLink = raw.startsWith('/') || /^https?:\/\//i.test(raw);
  const key = isLink ? businessFromDashboard(raw) : raw;
  if (!key || /^\.+$/.test(key) || /[/\\]/.test(key)) return null;
  return { key, isLink };
}

// Only campaign show accepts links. Never turn a dashboard URL into a write.
function parseCampaignSelector(input) {
  const raw = String(input ?? '').trim();
  if (CAMPAIGN_ID.test(raw)) return raw;
  const path = /^(?:https?:\/\/[^/\\@?#\s]+)?(\/[^\\?#\s]*)(?:[?#].*)?$/i.exec(raw)?.[1];
  if (!path) return null;
  try {
    const base = new URL(getAppBaseUrl() + '/dashboard/campaigns/');
    const url = new URL(raw, base);
    // Compare the original path too: URL normalizes away dot segments.
    if (url.origin !== base.origin || url.pathname !== path || !path.startsWith(base.pathname)) return null;
    const id = decodeURIComponent(path.slice(base.pathname.length).replace(/\/$/, ''));
    return CAMPAIGN_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

module.exports = { businessDashboardUrl, accountSettingsUrl, modelSettingsUrl, businessFromDashboard, parseBusinessSelector, parseCampaignSelector };
