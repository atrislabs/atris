'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { readProduct } = require('./app-review');

function uuid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase() : null;
}

// Use the same signed-in identity for both reads. The ordinary login helper
// can POST to validate or renew a token, so require an existing session here.
async function readCloud(appId) {
  const { readActiveCredentials } = require('../utils/auth');
  const { apiRequestJson } = require('../utils/api');
  const token = readActiveCredentials()?.token;
  if (!token) throw new Error('sign in with atris login first');
  const get = async route => {
    // Providing the header directly keeps automatic token refresh disabled.
    const response = await apiRequestJson(route, {
      method: 'GET', headers: { Authorization: `Bearer ${token}` }, retries: 0, timeoutMs: 15000,
    });
    if (!response.ok) {
      if (response.status === 401) throw new Error('sign in again with atris login');
      throw new Error('could not verify the cloud app. check your connection and access');
    }
    return response.data;
  };
  const owner = uuid((await get('/identity/me'))?.id);
  if (!owner) throw new Error('could not verify the signed-in account');
  const app = await get('/apps/' + appId);
  if (uuid(app?.id) !== appId || uuid(app?.owner_id) !== owner) {
    throw new Error('the signed-in account must own the requested app');
  }
  return { owner, cloudSlug: app.share_token };
}

function checkDirectory(dir) {
  for (const folder of [path.dirname(dir), dir]) {
    if (!fs.lstatSync(folder).isDirectory()) throw new Error('use a local app folder without symbolic links');
  }
}

async function linkProduct(dir, slug, requestedId, requestedSlug) {
  const appId = uuid(requestedId);
  if (!appId) throw new Error('provide an app uuid with --app-id');
  checkDirectory(dir);
  const plan = readProduct(dir);
  if (slug !== plan.slug) throw new Error('the product slug must match the app folder');
  if (plan.app_id != null && uuid(plan.app_id) !== appId) throw new Error('already linked to a different app');
  if (plan.app_id != null && !uuid(plan.owner_id)) throw new Error('cannot verify the previous owner');
  if (plan.app_id != null && !plan.cloud_slug) throw new Error('cannot verify the previous cloud slug');
  const expected = plan.cloud_slug ?? requestedSlug ?? slug;
  if (typeof expected !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(expected)) {
    throw new Error('use --cloud-slug with the 8 to 80 character cloud address');
  }
  if (requestedSlug !== undefined && requestedSlug !== expected) throw new Error('the saved cloud slug differs');

  const { owner, cloudSlug } = await readCloud(appId);
  if (cloudSlug !== expected) throw new Error('the cloud slug does not match');
  if (plan.owner_id != null && uuid(plan.owner_id) !== owner) throw new Error('the saved owner differs');

  // No lock held during network calls. Recheck the manifest under a short
  // exclusive write lock so a concurrent link cannot replace an earlier one.
  checkDirectory(dir);
  const file = path.join(dir, 'atris.product.json');
  const lock = file + '.lock';
  const fd = fs.openSync(lock, 'wx', 0o600);
  let saved = false;
  try {
    if (!isDeepStrictEqual(plan, readProduct(dir))) throw new Error('the plan changed. review it and try again');
    const fields = { app_id: appId, owner_id: owner, cloud_slug: cloudSlug };
    const changed = Object.entries(fields).some(([k, value]) => plan[k] !== value);
    if (changed) {
      fs.writeFileSync(fd, JSON.stringify({ ...plan, ...fields }, null, 2) + '\n');
      fs.renameSync(lock, file);
      saved = true;
    }
    return { slug, ...fields, changed };
  } finally {
    fs.closeSync(fd);
    if (!saved) fs.unlinkSync(lock);
  }
}

module.exports = { linkProduct };
