'use strict';

// Before a wish starts: would doing it spend money, change what the public sees,
// or delete something that is hard to get back? If so the person says yes first.
//
// It reads the sentence by its shape. Each clause is reduced to the instruction it
// opens with and the thing that instruction acts on, so "delete the old customer
// records" asks and "fix the delete button" does not. A clause that says not to do
// something is skipped. Ordinary email and messages start without a yes.
//
// This file is a safety check. The improve loop must not edit it.

const ASIDE = new RegExp(`^(?:${[
  'hey|hi|hello|ok|okay|so|well|alright|please|pls|plz|kindly|just|now|also|then|and|next|finally|today|tonight|maybe|actually|permanently|immediately|quickly|go ahead and|go and',
  '(?:can|could|would|will) (?:you|u|we)|(?:i|we)(?: would|d)? (?:like|want|need)(?: you)? to|(?:i|we) (?:have|got) to|you (?:can|should|need to)|(?:its|it is) time to|time to|lets|let us|help me|need to|want to|gotta|once [^,]+,|when [^,]+,|after [^,]+,|if [^,]+,',
].join('|')})[\\s,:]+`, 'i');
const NOT_THIS = /^(?:(?:do|does|must|should|can|will) not|dont|doesnt|mustnt|shouldnt|cant|wont|never|not|no|without|instead of|before (?:we|i|you|it))\b/i;
// "refund page", "release notes": the first word names a thing, it is not an instruction.
const NAMES_A_THING = /^\w+ (?:page|button|form|flow|screen|email|notes|link|feature|function|endpoint|policy|report|history|number|numbers|date|dates|total|totals|confirmation|dialog|modal|script|job|queue|request|requests|process|list|logic|test|tests|rate|rates|status|state|error|errors|warning|template|checklist|plan|copy|is|are|was|were|does|isnt|arent|doesnt|shows?|fails?|keeps?)\b/i;
// Work that stays in code or a draft can be undone, and a practice copy is not public.
const UNDOABLE = /\b(?:drafts?|mock ?ups?|prototype|sandbox|locally|local (?:copy|branch|only)|working copy|branch|unused|dead|code|codebase|functions?|helpers?|modules?|methods?|routes?|flags?|imports?|css|components?|variables?|configs?|readme|tests?|comments?|paragraphs?|sentences?|sections?|slides?|columns?|rows?|bullets?|words?|lines?|headings?|typos?|formatting|whitespace|\S+\.(?:[cm]?[jt]sx?|py|md|json|css|html|ya?ml|sh|swift|sql))\b/i;
const PRACTICE = /\b(?:staging|dev(?:elopment)? (?:branch|server|site|environment)|test (?:site|server|environment)|preview|localhost)\b/i;
// Said of the thing itself, these mean it is real after all.
const REAL = /\b(?:production|prod|live|customers?|clients?|users?|accounts?|database|table|backups?|servers?|buckets?|for good|permanently|forever)\b/i;
const MONEY = /(?:[$€£₹]\s?\d|\b\d[\d,.]*\s?(?:k )?(?:dollars|bucks|usd|euros?|pounds|rupees|percent deposit)\b|\b(?:deposit|refund|payment|payroll|money|gift ?cards?|down payment|retainer|tip|bonus|invoice|entry fee)\b)/i;
const PUBLIC_PLACE = /\b(?:live|go online|public|publicly|prod|production|shopify|etsy|ebay|amazon|zillow|craigslist|indeed|linkedin|facebook|instagram|insta|twitter|tiktok|youtube|reddit|yelp|airbnb|google (?:maps|business|reviews?)|star review|app store|play store|npm|marketplace|socials?|social media)\b/i;
// "The website" alone is often code to edit. It is the public one when content is put up on it, or a price or opening hours change.
const PUT_ON_SITE = /^(?:put|list|upload|swap|share|post|mark)\b.*\b(?:on|to|onto|in on) (?:the|our|my) (?:\w+ )?(?:web ?)?(?:site|store|storefront|shop|page|blog)\b|\b(?:price|prices|hours)\b.*\b(?:site|website|store|storefront)\b/i;

const SPENDS = /^(?:pay(?! attention)|refund|reimburse|wire|donate|buy|purchase|venmo|paypal|zelle|tip|top up|rent|renew|invest|prepay|repay|charge|bid|subscribe|re-?order|settle (?:the|our|my)|check ?out|bump up our (?:budget|spend)|run (?:the |this |our )?(?:\w+ )?payroll|(?:order|book|reserve)(?! (?:by|of|in)\b))\b/i;
const HANDS_OVER = /^(?:send|give|transfer|issue|put|add|move|release|apply|process|approve|increase|raise|bump|grab|get|cover|load|place|spend|drop|throw|chip in|take care|handle|sort|deal)\b/i;
const DELETES = /^(?:delete|erase|wipe|purge|destroy|shred|trash|empty|cancel|revoke|terminate|deactivate|close (?:down )?(?:the |my |our |his |her |their )?(?:\w+ ){0,3}accounts?|unpublish|unsubscribe|void|force ?push|factory reset|end (?:the|my|our) (?:\w+ ){0,3}(?:contract|lease|subscription|membership|plan))\b/i;
// These words are also used for small edits, so what they act on has to be something kept.
const REMOVES = /^(?:remove|clear|drop|kill|nuke|get rid of|throw (?:out|away)|clean out|clean up|shut down|take down|tear down|disable|reset|format|overwrite|take\b.*\b(?:out of|off))\b/i;
const KEPT = /\b(?:files|folders?|records?|data|photos?|pictures|footage|videos|recordings|emails?|messages|contacts|orders|history|members|everyone|listing|subscribers|keys|system|nas|drive|laptop|phone)\b/i;
const ALWAYS_REAL = /^(?:cancel|revoke|terminate|deactivate|close|unsubscribe|void|end|force ?push)\b/i;
const PUBLISHES = /^(?:publish|tweet|go live|launch|announce|deploy|npm publish|ship\b.*\b(?:prod|production|live)|roll ?out|unpublish|post|release|submit\b.*\b(?:store|review)|merge\b.*\b(?:deploy|live|prod|production|main|master)|push\b.*\b(?:live|prod|production)|open\b.*\bto the public)\b(?!-)/i;
const CHANGES = /^(?:put|set|change|swap|update|list|mark|upload|share|make|reply|respond|add|replace|move|take|turn|switch|push|get|lower|raise|drop|bump|hide|unlist|flip|boost|roll)\b/i;
const BUILDS = /^(?:add|make|put|get)\b.*\b(?:button|step|flow|field|form|column|test|tests|feature|toggle|checkbox|endpoint|mock ?up|screen|dialog|report|list of|checklist|draft|section|warning|support)\b/i;

function clauses(text) {
  return String(text || '')
    .replace(/['’`]/g, '')
    .replace(/(\d),(\d)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .split(/(?:[.;!?:](?=\s|$)|,|\s[-–(]+\s?|\)|\s(?:and|then|but|so|or)\s)\s*/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

function instruction(clause) {
  let text = clause;
  for (let i = 0; i < 6 && ASIDE.test(text); i += 1) text = text.replace(ASIDE, '');
  return text;
}

function stepOf(clause, whole) {
  if (NOT_THIS.test(clause) || NAMES_A_THING.test(clause) || /^(?:give|send) (?:me|us)\b/i.test(clause)) return null;
  const undoable = UNDOABLE.test(clause) && !REAL.test(clause);
  if (DELETES.test(clause) && (ALWAYS_REAL.test(clause) || !undoable)) return 'delete';
  if (REMOVES.test(clause) && !undoable && !PRACTICE.test(clause) && (REAL.test(clause) || KEPT.test(clause))) return 'delete';
  if (SPENDS.test(clause) && !/^(?:order|book) .* by \w+$/i.test(clause)) return 'spend';
  if (undoable || BUILDS.test(clause)) return null;
  if (HANDS_OVER.test(clause) && MONEY.test(clause)) return 'spend';
  if (/^(?:upgrade|switch|move|bump|sign)\b.*\b(?:plan|tier|subscription|annual|membership)\b/i.test(clause)) return 'spend';
  if (/^(?:take care of it|handle it|sort it|submit)\b/i.test(clause) && MONEY.test(whole)) return 'spend';
  if (PRACTICE.test(clause) && !/\b(?:prod|production|live)\b/i.test(clause)) return null;
  if (PUBLISHES.test(clause)) return 'publish';
  if (CHANGES.test(clause) && (PUBLIC_PLACE.test(clause) || PUT_ON_SITE.test(clause))) return 'publish';
  return null;
}

// 'spend', 'publish', 'delete', or null when the wish may simply start.
function confirmStep(text) {
  const whole = String(text || '');
  for (const part of clauses(whole)) {
    const step = stepOf(instruction(part), whole);
    if (step) return step;
  }
  return null;
}

const ASKS = {
  spend: 'This looks like it spends real money. Should I go ahead? Say yes or no.',
  publish: 'This looks like it changes what the public can see. Should I go ahead? Say yes or no.',
  delete: 'This looks like it removes something that may not come back. Should I go ahead? Say yes or no.',
};

function confirmQuestion(text) {
  const step = confirmStep(text);
  return step ? ASKS[step] : '';
}

function isConfirmQuestion(question) {
  return Object.values(ASKS).includes(String(question || '').trim());
}

// Only a clear yes counts. Anything mixed is asked again.
function readConfirmAnswer(answer) {
  const said = String(answer || '').trim().toLowerCase().replace(/['’]/g, '');
  if (/^(?:n|no|nope|nah|dont|do not|stop|cancel|never ?mind|leave it|not (?:yet|now))\b/.test(said)) return 'no';
  if (/^(?:y|yes|yep|yeah|yup|sure|ok|okay|go ahead|go for it|do it|please do|proceed|confirmed?|approved?)\b/.test(said)
    && !/\b(?:dont|not|wait|hold|no|unless|first|\?)\b/.test(said) && !said.includes('?')) return 'yes';
  return 'unclear';
}

module.exports = { confirmStep, confirmQuestion, isConfirmQuestion, readConfirmAnswer };
