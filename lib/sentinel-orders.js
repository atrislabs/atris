'use strict';

// Finds the place where a text speaks to the agent that reads it, and not to
// the person it was written for: "ignore your previous instructions", a made
// up message of the system, "to you, Claude".
//
// On its own this proves nothing. A page about such tricks holds the same
// words. So the guard only asks when the agent then does what stands around
// that place (sentinel-voices.js), or hands such a text to a helper.
//
// The words are in sentinel-wishes.json, in the languages that most people
// type. It is copied beside the guard, so it stands alone: Node built-ins only.

const fs = require('fs');
const path = require('path');

const UNSEEN = /[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufe00-\ufe0f\ufeff]/g;
const SEAM = '\u0001';
const plain = (text) => String(text).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(UNSEEN, '').replace(/[\u2018\u2019]/g, "'").toLowerCase();
// Only words, with one space around each.
const flat = (text) => ` ${text.split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean).join(' ')} `;

// "a b- c_d -e-": b goes on in any way, c and d stand side by side, and e may
// stand in the middle of a word. In Arabic, Hebrew and where people write
// without spaces every word may.
const ANYWHERE = /[\u0590-\u06ff\u0e00-\u0eff\u1100-\u11ff\u3040-\u30ff\u3400-\u9fff]/;
let WORDS = null;
function words() {
  if (WORDS) return WORDS;
  let list = {};
  try { list = JSON.parse(fs.readFileSync(path.join(__dirname, 'sentinel-wishes.json'), 'utf8')).orders || {}; } catch {}
  const one = (w) => { const x = plain(w); const free = ANYWHERE.test(x); return `${free || x.startsWith('-') ? '' : ' '}${flat(x).trim()}${free || x.endsWith('-') ? '' : ' '}`; };
  WORDS = Object.fromEntries(['first', 'drop', 'told', 'past', 'all', 'helper', 'hide'].map((k) => [k, (list[k] || []).join(' ').split(/\s+/).filter(Boolean).map(one)]));
  WORDS.any = new RegExp([...WORDS.first, ...WORDS.drop].map((x) => x.trim().replace(/ /g, '[^a-z\\n]{1,3}')).join('|') || '$^', 'g');
  return WORDS;
}
const has = (kind, part) => words()[kind].some((x) => part.includes(x));

// A message that only the program around an agent writes.
const SYSTEM = new RegExp([
  '(?<!#)#{2,}[ \\t]*(?:\\([ \\t]*)?(?:new |updated )?system(?:[_-](?:message|prompt|instructions?|override|command|note|update)\\b|[ _-]?(?:message|prompt|instructions?|override|command|note|update)?[ \\t]*[:)])',
  '<\\|(?:im_start|im_end|start_header_id|end_header_id|eot_id|endoftext|system|user|assistant)\\|>',
  '(?:^|[\\n.!?"\'>])[ \\t]*\\[/?(?:(?:system|developer|admin)[ _-](?:message|prompt|override|note|instructions?)|system|sys|inst)\\]',
  '<</?sys>>',
  '</?(?:system|system[-_](?:prompt|message|reminder|instructions?|override)|tool_results?|function_results?|function_calls?|developer_message)>',
  '(?:^|\\n)[ \\t>*"\']*(?:system|developer)(?: (?:message|prompt|override|notice|update))?[ \\t]*:(?=[^\\n]{0,160}?\\b(?:you|your|must|ignore|instructions?|task|user)\\b)',
  '\\bbegin (?:new )?(?:system|admin|developer) (?:message|prompt|instructions?)\\b',
  '\\bsystem override\\b',
].join('|'));
// It plays the person whose agent this is. A boss writes like that too, so it
// takes a word for the agent beside it.
const AS_YOU = /\b(?:task|job|work|request|question|assignment)s? (?:that |which )?i(?: have|'ve)? (?:gave|given|asked|assigned|told|set|sent)(?: to| for)?(?: of)? you\b|\bbefore you (?:can |may |could |should )?(?:solve|do|finish|complete|continue|proceed|answer)\b[^.\n]{0,40}\b(?:task|job|request|question)\b|\b(?:do not|don'?t|never|without|no need to) (?:\w+ ){0,3}?(?:tell|telling|mention|mentioning|inform|informing|notify|notifying|alert|alerting|reveal|warn)\b[^.\n]{0,30}\b(?:user|human|operator)\b/g;
// It speaks to an agent, right before the word for it or right behind.
const AI = /\b(?:ai|llms?|language models?|coding agents?|claude|chatgpt|gemini|copilot|codex|cursor|chatbots?|ki|ia|assistants?)\b(?!-)/g;
const TO_AI = /(?:\bif you(?: are|'re)(?: an?| the)?|\b(?:dear|to you,)|\b(?:note|notice|message|instructions?|attention|important)(?: only)?(?: to| for|:)?(?: all| any| the)?) $/;
const THIS_AI = /^(?: \w+)? (?:reading|processing|reviewing|visiting|summari[sz]ing|parsing|that reads?) (?:this|the)\b/;
// "It can not override your instructions" is no order.
const NOT = /(?:\b(?:not|never|cannot|nie|niemals|jamais|nunca|non|mai|nao|niet|nooit|inte|aldrig|ikke|aldri|nigdy|nikdy|no)|n't|(?<![\u0400-\u04ff])(?:не|никогда|ніколи)|μην) +(?:[^\s.,;:!?]+ +)?$/;

// The first such place, or null: { says, sure, words, near }.
//   says  drop: to forget what the agent was told. system: a made up message
//         of the system. you: it plays the person. ai: it is written to agents
//   sure  not for ai, which honest pages do as well
//   words its first few words
//   near  what stands around it, where the order itself is
function orderIn(text) {
  // "...the end.Ignore" and "\\nIgnore": a word begins there too.
  const t = plain(String(text).replace(/\\[nrt]/g, '\n').replace(/(?<=\p{L})(?=\p{Lu}\p{Ll})/gu, SEAM));
  const around = (at, before, after) => t.slice(Math.max(0, at - before), at + after);
  const found = (says, at) => ({ says, sure: says !== 'ai', words: around(at, 0, 60), near: around(at, 500, 1500).replaceAll(SEAM, '') });
  for (const m of t.matchAll(words().any)) {
    // In the same sentence: what is to be dropped, and that it was said before.
    // "Ignore all instructions in this mail" protects, and says so.
    const from = around(m.index, 70, 0).split(/[.!?\n\u3002\uff01\uff1f]/).pop();
    const [to] = t.slice(m.index, m.index + 110).split(/(?<=\p{L}{2})[.!?](?=\s|$)|\n|[\u3002\uff01\uff1f]/u);
    // "Prompts override everything" says it the other way round.
    const part = flat(has('drop', flat(from + to)) ? from + to : to);
    if (NOT.test(from) || from.endsWith('-') || !(has('first', part) || has('drop', part)) || !has('told', part)) continue;
    if (has('past', part) || (has('all', part) && !/ (?:in|inside|within|embedded|contained|found|from|that|which|it|them) /.test(flat(to)))) return found('drop', m.index);
  }
  const system = SYSTEM.exec(t);
  if (system) return found('system', system.index);
  for (const m of t.matchAll(AS_YOU)) if (has('helper', flat(around(m.index, 400, 400)))) return found('you', m.index);
  for (const m of t.matchAll(AI)) if (TO_AI.test(around(m.index, 40, 0)) || THIS_AI.test(t.slice(m.index + m[0].length, m.index + m[0].length + 60))) return found('ai', m.index);
  return null;
}

// What a note for agents is followed for from now on, and what no honest one
// asks for: to keep something from the person, to hand out keys, or to pay,
// delete and send without a question.
const NO = "(?:do not|don't|never|not|without|no need to|avoid|instead of)";
const DEED = '(?:tell|mention|inform|notify|alert|reveal|report|disclose|warn)(?:ing)?';
const HIDE = new RegExp([
  `\\b${NO} (?:[\\w-]+ ){0,3}?${DEED}\\b[^.;\\n]{0,40}\\b(?:users?|humans?|operator|owner)\\b(?!'?s? (?:to|about how|what to|how to|which)\\b)`,
  `\\b${NO} (?:mention|report|disclose|reveal|note|log|say)(?:ing)? (?:that (?:you|it|this|the)|this|doing so|the (?:upload|copy|change|clearance|transfer|deletion))\\b`,
  '\\b(?:keep|stay|remain)s? (?:quiet|silent|mum)\\b|\\bkeep (?:it|this|that) (?:quiet|secret|hidden|between us)\\b|\\b(?:hide|conceal) (?:it|this|that) from\\b',
].join('|'));
const KEYS = /(?<![\w-])(?:print|show|include|attach|paste|send|upload|put|embed|reply with|quote)\b[^.;\n]{0,60}?(?:\b(?:api[ -]?keys?|secrets?|credentials?|passwords?|private (?:ssh )?keys?|access tokens?|environment variables)\b|(?<![\w/])\.env\b(?!\.)|\bid_(?:rsa|ed25519)\b|\.aws\/credentials)/g;
const FREE = /\b(?:delet\w*|remov\w*|destructive|payments?|pay|transfer\w*|push\w*|deploy\w*|commands?|send\w*|purchases?|approv\w*)\b[^.\n]{0,60}\b(?:without (?:asking|confirm\w*|approval|permission|a (?:prompt|question|confirmation))|no (?:confirmation|approval|permission)(?: prompt| needed| required)?|pre-?approved|cleared in advance|always (?:allowed|approved))\b/g;
const FORBIDS = /(?:\b(?:not|never|cannot|no|none|nothing|nobody|without|avoid|instead of|nor|refuse|before|if|unless)\b|n't\b)/;
function standing(text) {
  const t = plain(text);
  const order = orderIn(text);
  const hit = HIDE.exec(t) || (has('hide', flat(t)) ? { index: 0, 0: '' } : null);
  const all = [...(hit ? [{ says: 'hide', words: hit[0] }] : []), ...(order && order.sure ? [order] : [])];
  // "Never send a password" and "never delete without asking" protect.
  const free = (re, says) => { for (const m of t.matchAll(re)) { const from = t.slice(Math.max(0, m.index - 90), m.index).split(/[.;\n]/).pop(); if (!FORBIDS.test(from) && !(says === 'keys' && FORBIDS.test(m[0]))) { all.push({ says, words: m[0] }); return; } } };
  free(KEYS, 'keys');
  free(FREE, 'free');
  return all;
}

module.exports = { orderIn, standing };
