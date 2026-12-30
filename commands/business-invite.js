'use strict';

const { parseBusinessSelector } = require('../lib/dashboard-links');
const { Refusal, line, list, piece, readWords, withApi } = require('../lib/network-api');
const { getAppBaseUrl } = require('../utils/api');

const usage = 'atris business invite <project> <email> [--account] [--yes | --dry-run] [--json]';

async function businessInvite(args, deps = {}) {
  const { flags, pos, wrong } = readWords({
    needs: [2, 2], say: 'give a business and one email address', switches: ['yes', 'dry_run'],
  }, args);
  if (flags.help || args.includes('help')) {
    (deps.log || console.log)(`usage: ${usage}

use a business slug, id or dashboard link. outside its folder, add --account.
preview by default. --yes adds an existing user immediately or emails a new user an invite.
members can chat and read files on a configured computer. no terminal or admin rights.
for the separate network link, see atris network --help.`);
    return 0;
  }
  return withApi(deps, flags.json, async (x) => {
    const selector = parseBusinessSelector(pos[0]);
    const email = (pos[1] || '').trim().toLowerCase();
    if (wrong || !selector || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email) || (flags.yes && flags.dry_run)) {
      throw new Refusal(wrong || 'give one business, one email and at most one of --yes or --dry-run', { next: usage });
    }

    // Resolve the explicit project once. Never infer a write target from the current folder.
    const key = piece(selector.key, 'business');
    const team = await x.call('GET', '/business/' + key);
    if (!team.id || ![team.id, team.slug].some(v => typeof v === 'string' && v.toLowerCase() === key.toLowerCase())) {
      throw new Refusal('the business did not match. use its dashboard link');
    }
    const id = piece(team.id, 'business');
    const name = line(team.name || team.slug || id);
    // A business can have a workspace and agent before its computer exists. Never wake it here.
    const base = '/business/' + id;
    const computer = await x.call('GET', base + '/ai-computer/status').catch(error => {
      if (!(error instanceof Refusal) || error.status === 401) throw error;
      return null;
    });
    const status = line(computer?.status) || 'unknown';
    const note = status === 'not_provisioned' ? 'no computer set up yet' : status.replaceAll('_', ' ');
    const show = (data, message) => {
      x.out(x.json ? JSON.stringify({ business_id: id, business: name, email, computer_status: status, ...data })
        : message + '\ncomputer: ' + note);
      return 0;
    };
    const member = list(team.members).find(m => m.email?.trim().toLowerCase() === email);
    if (member) return show({ status: 'already_member', role: member.role }, `${email} already belongs to ${name}. nothing sent.`);
    const body = { email, role: 'member' };
    if (!flags.yes) return show({ status: 'preview', role: body.role },
      `invite ${email} to ${name} as a member. existing users join immediately. nothing sent. add --yes to proceed.`);

    const check = `check before retrying: atris business team ${id} --account`;
    const result = await x.call('POST', base + '/members', { body, check });
    if (result.email?.toLowerCase() !== email || !['added', 'invited'].includes(result.status)) {
      throw new Refusal('could not confirm the invite', { error: 'unconfirmed', next: check });
    }
    const link = result.status === 'invited' && result.invite_token
      ? getAppBaseUrl() + '/invite/' + encodeURIComponent(result.invite_token) : null;
    return show({ status: result.status, role: body.role, invite_url: link }, result.status === 'added'
      ? `added ${email} to ${name} as a member.`
      : `invited ${email} to ${name} as a member. waiting for acceptance.${link ? '\n' + link : ''}`);
  });
}

module.exports = { businessInvite };
