'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { reviewProduct } = require('./app-review');

const GUIDE = 'https://atris.ai/kit/index.md';
const SURFACES = ['web', 'ios', 'android', 'site', 'agent', 'api', 'desktop', 'device'];
const RECIPES = {
  neighborhood: ['Apps', 'Identity', 'Data', 'Physical world', 'Measurement'],
  concert: ['Apps', 'Sites', 'Identity', 'Network', 'Data', 'Media', 'Communication', 'Measurement'],
  venue: ['Sites', 'Physical world', 'Commerce', 'Operations', 'Measurement'],
  agent: ['Apps', 'Data', 'Memory', 'Operations', 'Measurement'],
  site: ['Sites', 'Design'],
  custom: ['Apps', 'Sites', 'Identity', 'Network', 'Data', 'Communication', 'Live', 'Design',
    'Media', 'Memory', 'Nexus', 'Operations', 'Commerce', 'Physical world', 'Measurement'],
};

function makePlan(slug, recipe, requested) {
  if (!Object.hasOwn(RECIPES, recipe)) throw new Error('unknown recipe. run atris app create --help');
  if (requested.some(item => !SURFACES.includes(item))) {
    throw new Error(`choose surfaces from ${SURFACES.join(', ')}`);
  }
  const defaultSurface = ['site', 'agent'].includes(recipe) ? recipe : 'web';
  return {
    version: 1,
    name: slug.split('-').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(' '),
    slug,
    mission: recipe === 'concert' ? 'Help people revisit a show through music.' : `Define the first useful outcome for ${slug}.`,
    recipe,
    surfaces: requested.length ? [...new Set(requested)] : [defaultSurface],
    app_id: null,
    storageIntent: recipe === 'site' ? 'none' : 'shared',
    discovery: 'off',
    agentAccess: 'off',
    capabilities: RECIPES[recipe],
    guide: GUIDE,
    metrics: recipe === 'concert'
      ? ['invited', 'saved_48h', 'eligible_day30', 'returned_day30']
      : ['activated_users', 'returning_users'],
  };
}

function instructions(plan) {
  return [
    `# ${plan.name}`, '', plan.mission, '',
    '## Local plan', '',
    'Keep the surfaces of this product on one app ID. Confirm its owner and registration before linking data.',
    `Verify an existing app with \`atris app link ${plan.slug} --app-id <uuid>\`. Add \`--cloud-slug <name>\` if the published address differs.`,
    'Keep discovery and agent access off. Decide who can see each field before sharing it.',
    'Ask the owner before contacting anyone, publishing or spending money.', '',
    '## Capabilities to evaluate', '',
    `Use the [Atris Kit guide](${plan.guide}) to check requirements before enabling a capability.`, '',
    ...plan.capabilities.map(name => `- ${name}`), '',
    '## Measurement', '',
    `Add measured totals for ${plan.metrics.join(', ')} to metrics.json. Omit unknown values.`,
    `Run \`atris app review ${plan.slug}\` from the workspace. Use aggregate data only.`, '',
  ].join('\n');
}

function requireDirectory(dir) {
  // lstat rejects shortcuts out of the workspace, including dangling links.
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('use a local app folder without symbolic links');
}

function create(dir, plan, templateFor, readmeFor) {
  const apps = path.dirname(dir);
  fs.mkdirSync(apps, { recursive: true });
  requireDirectory(apps);
  // Claim a fresh folder exclusively before writing any files.
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if (err.code === 'EEXIST') throw new Error('app folder already exists');
    throw err;
  }
  for (const folder of ['data', 'logs']) fs.mkdirSync(path.join(dir, folder));
  const files = {
    'APP.md': templateFor(plan.slug, 'local', plan),
    'README.md': readmeFor(plan.slug),
    'atris.product.json': JSON.stringify(plan, null, 2) + '\n',
    '.gitignore': '.env*\nmetrics.json\ncohort*.json\n',
  };
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), text, { flag: 'wx', mode: 0o600 });
  }
}

async function run(command, args, root, templateFor, readmeFor) {
  const options = { json: { type: 'boolean' } };
  if (command === 'create') {
    options.recipe = { type: 'string' };
    options.surfaces = { type: 'string', multiple: true };
  }
  if (command === 'link') {
    options['app-id'] = { type: 'string', multiple: true };
    options['cloud-slug'] = { type: 'string', multiple: true };
  }
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options });
  const [slug, ...rest] = positionals;
  if (!slug || !/^[a-z][a-z0-9-]{0,63}$/.test(slug)) throw new Error('choose a lowercase app slug starting with a letter');
  const dir = path.join(root, 'apps', slug);
  if (command === 'create') {
    const recipe = values.recipe ?? rest.shift() ?? 'custom';
    const surfaces = [...(values.surfaces || []), ...rest].flatMap(s => s.split(','));
    const plan = makePlan(slug, recipe, surfaces);
    create(dir, plan, templateFor, readmeFor);
    console.log(values.json ? JSON.stringify(plan, null, 2)
      : `local plan saved in apps/${slug}/atris.product.json\nreview with atris app review ${slug}`);
    return;
  }
  if (rest.length) throw new Error('unexpected extra arguments');
  requireDirectory(path.dirname(dir));
  requireDirectory(dir);
  if (command === 'link') {
    if (values['app-id']?.length !== 1 || values['cloud-slug']?.length > 1) {
      throw new Error('use atris app link <slug> --app-id <uuid> [--cloud-slug <name>]');
    }
    const result = await require('./app-link').linkProduct(dir, slug, values['app-id'][0], values['cloud-slug']?.[0]);
    console.log(values.json ? JSON.stringify(result, null, 2)
      : result.changed ? 'ownership verified. saved the link locally.' : 'ownership verified. already linked.');
    return;
  }
  const report = reviewProduct(dir);
  if (report.slug !== slug) throw new Error('the product slug must match the app folder');
  if (values.json) return console.log(JSON.stringify(report, null, 2));
  console.log([report.name, report.mission, '', ...report.recommendations,
    '', 'operating plan', ...report.operatingPlan, '', 'approval gates', ...report.approvalGates].join('\n'));
}

module.exports = { run, instructions };
