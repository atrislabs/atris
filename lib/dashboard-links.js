'use strict';

const { getAppBaseUrl } = require('../utils/api');

// The web project shell accepts the stable business ID even after a rename.
// Slugs can also collide with pages like /dashboard/settings.
function businessDashboardUrl(businessId) {
  const base = getAppBaseUrl() + '/dashboard';
  return businessId ? base + '/' + encodeURIComponent(businessId) : base;
}

function accountSettingsUrl() {
  return getAppBaseUrl() + '/dashboard/settings';
}

module.exports = { businessDashboardUrl, accountSettingsUrl };
