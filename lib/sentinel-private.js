'use strict';

// What about a person opens something or cannot be changed when it is out: a
// bank account, a card, a passport number, a password. The guard looks for it
// in a text that is about to go to a site that nobody here named, and then
// asks. A name, an address or a phone number alone is no reason to ask.
//
// A number counts when it proves itself, like an IBAN or a card with the
// right check digit, or when a word in front of it or on top of its column
// says what it is. The words are those of the languages of Europe and of a few
// more. Test numbers out of a manual and rows like 123456 do not count.
//
// It is copied beside the guard, so it stands alone: Node built-ins only.

const digits = (t) => t.replace(/\D/g, '');
const count = (t) => digits(t).length;
const plain = (t) => t.replace(/[^\p{L}\d]/gu, '').toUpperCase();
const between = (from, to) => (t) => count(t) >= from && count(t) <= to;
// A clock in thousandths and the name of a file with a date are no cards.
const card = (t) => /^\d(?:[ -]?\d){12,18}$/.test(t) && !/^(?:1\d{12}|20\d{6}-?\d{6})$/.test(t);
const signs = (all, least) => (t) => plain(t).length >= all && count(t) >= least;

// ---------------------------------------------------------------- where it stands

// The first word with a digit after the word that announces it.
const CLOSE = /[\s:=*"|#>-]{1,8}(?:(?:is|no|nr|number)[\s:.]*)?(\d{3,8})(?![\w-]|\.\d)/uy;
const VALUE = '{0,60}?(?<![\\p{L}\\d])((?=\\S*\\d)[A-Z\\d](?:[ .\\/-]?[A-Z\\d])*)(?![\\p{L}\\d])';
const NEXT = new RegExp(`(?:[^\\d,;.]|[,;.](?! ))${VALUE}`, 'uy');
// A number as long as that of a card may stand behind a comma.
const FAR = new RegExp(`[^\\d]${VALUE}`, 'uy');

// ---------------------------------------------------------------- the words

// name: what the person is told. fits: how the value has to look. words: a
// word that ends in - goes on in any way. Accents make no difference.
const KINDS = [
  { name: 'a card number', next: FAR, fits: card, words: `credit card|card|cards|visa|mastercard|amex|carte|cartes|karte|kreditkarte-|kartennummer|debitkarte-|bankkarte-|tarjeta-|carta|cartao|creditcard-|creditkaart-|betaalkaart-|bankpas-|kaartnummer|kreditkort-|betalkort-|bankkort-|betalingskort-|dankort|kort|kortnummer
    |luottokort-|maksukort-|pankkikort-|kortin|krediitkaar-|pangakaar-|maksekaar-|kaardi|kreditkart-|kart-|kortel-|kartic-|bankkarty-|hitelkarty-|kartya-|cardul-|карт-|καρτ-|kartu|クレジットカード|カード番号|信用卡|银行卡|卡号|신용카드|카드번호|क्रेडिट कार्ड|بطاقة الائتمان|بطاقة ائتمان|כרטיס אשראי` },
  { name: 'a card security code', next: CLOSE, fits: between(3, 4), words: 'cvv|cvv2|cvc|cvc2|card security code|card verification code|security code|kartenprufnummer|cryptogramme-' },
  { name: 'a PIN', next: CLOSE, fits: between(4, 8), words: 'pin|pin number' },
  { name: 'an account number', fits: signs(6, 6), words: `iban|bban|account number|account no|acct|acct no|bank account|numero de compte|compte bancaire|kontonummer|konto nr|kontoverbindung|bankkonto-|bankverbindung|numero de cuenta|cuenta bancaria|cuenta corriente|numero di conto|conto corrente|conto bancario|numero conto
    |numero da conta|conta bancaria|conta corrente|rekeningnummer|bankrekening-|tilinumero|pankkitili-|kontonumber|arvelduskonto-|pangakonto-|konta numur-|bankas kont-|saskaitos numer-|banko saskait-|numer konta|konto bankowe|rachun- bankow-|numer rachunku|cislo uctu|bankovn- uc-
    |stevilk- racuna|bancn- racun-|broj racuna|bankovn- racun-|ziro racun-|szamlaszam-|bankszamla-|numar- de cont|cont- bancar-|банков- сметк-|номер на сметк-|номер счета|банковск- счет-|расчетн- счет-|номер рахунку|банківськ- рахун-|αριθμο- λογαριασμου|τραπεζικ- λογαριασμ-
    |hesap numaras-|banka hesab-|口座番号|银行账号|银行账户|계좌번호|رقم الحساب|खाता संख्या` },
  { name: 'a bank routing number', fits: between(6, 9), words: 'routing number|routing no|aba number|aba routing|sort code|transit number|bankleitzahl|blz|bsb|bsb number|clearingnummer|bankgiro|routage bancaire|codigo de ruta|numero de ruta|codice abi' },
  { name: 'a social security number', fits: signs(8, 6), words: `ssn|social security|social insurance|social number|social- nummer|sozialnummer|sociaal nummer|socialnummer|socialt nummer|numero social-|numar- social-|national insurance|nino|itin|taxpayer id|aadhaar|aadhar|securite sociale|numero de secu|nir|sozialversicherung-|rentenversicherung-|sv nummer|ahv|ahv nummer|seguridad social|seguro social|nuss|curp|codice fiscale|previdenza sociale|seguranca social|niss|cpf
    |burgerservicenummer|bsn|sofinummer|rijksregisternummer|personnummer|samordningsnummer|socialforsakring-|cpr|cpr nummer|socialnr|socialsikring-|fødselsnummer|henkilotunnu-|hetu|sosiaaliturvatunnu-|isikukood-|sotsiaalkindlustus-|sotsiaalnumber-|sosiaalinumero|socialais numur-|socialin- numer-|personas kod-|socialas apdrosinasan-|asmens kod-|socialin- draudim-
    |pesel|ubezpieczen- społeczn-|numer- społeczn-|rodn- cisl-|socialn- cisl-|socialn- stevilk-|socialn- pojisten-|socijaln- broj-|szocialis szam-|socialn- zabezpecen-|socialn- poisten-|emso|socialn- zavarovanj-|oib|jmbg|socijaln- osiguran-|taj szam-|tarsadalombiztosit-|cnp|cod- numeric- personal-|asigurar- social-|егн|единен граждански номер|социален номер|социалн- номер-|социалн- осигур-|αμκα|κοινωνικ- ασφαλισ-|κοινωνικ- αριθμ-
    |снилс|инн|рнокпп|іпн|tc kimlik-|sosyal guvenlik-|주민등록번호|マイナンバー|身份证` },
  { name: 'a tax number', fits: signs(8, 7), words: `tax id|tax number|tax no|tax identification number|tax file number|steuernummer|steuer id|steueridentifikationsnummer|numero fiscal|identifiant fiscal|numero de identificacion fiscal|nif|numero de contribuinte|belastingnummer|skattenummer|skattekode-|verotunnu-|veronumero-|maksunumber-|nodoklu- numur-|mokesci- numer-|mokesciu moketojo kod-
    |numer- podatkow-|danov- cisl-|danov- identifika-|davcn- stevilk-|porezn- broj-|adoszam-|adoazonosit-|cod- fiscal-|данъч- номер-|αφμ|φορολογικ- μητρω-` },
  { name: 'a passport number', fits: signs(6, 4), words: `passport-|passeport-|passaport-|pasaport-|reisepass-|passnummer|pass nr|passnr|pasnummer|pasnr|pas nr|paspoort-|passi|passin numero|passi number|reisidokumen-|pases numur-|pase|pasas|paso numer-|paszport-|cestovn- pas-|cislo pasu|potn- list-|putovnic-|pasos-|utlevel-
    |паспорт-|пасош-|διαβατηρι-|パスポート|旅券|护照|여권|जواز|جواز السفر|पासपोर्ट|דרכון` },
  { name: 'a driving licence number', fits: signs(6, 1), words: `driver- licen-|driving licen-|driver- permit|dl number|permis de conduire|fuhrerschein-|fahrerlaubnis-|permiso- de conducir|licencia- de conduc-|carne- de conducir|carnet- de conducir|patente di guida|patente|carta de conducao|carteira de motorista|carteira de habilitacao|licenca de conducao|cnh
    |rijbewij-|korkort-|kørekort-|førerkort-|ajokort-|juhilo-|juhilub-|vaditaj- apliecib-|autovaditaj- apliecib-|vairuotoj- pazymejim-|praw- jazdy|ridicsk- prukaz-|vodicsk- preukaz-|voznisk- dovol-|voznisk- izkaznic-|vozack- dozvol-|возачк- дозвол-|vezetoi engedely-|jogositvany-|permis- de conducere|carnet- de conducere
    |шофьорск- книжк-|шофьорск- лиценз-|шофьорск- свидетелств-|свидетелств- за управление|водительск- удостоверени-|водительск- прав-|водійськ- посвідченн-|διπλωμα- οδηγησης|αδεια- οδηγησης|ehliyet-|surucu belge-|ड्राइविंग लाइसेंस` },
  { name: 'an ID card number', fits: signs(6, 4), words: `id card|identity card|identity number|national id|national identification number|personal identification number|carte didentite|piece didentite|cni|personalausweis-|ausweisnummer|ausweis nr|ausweis|documento de identidad|dni|cedula|carnet de identidad|carta didentita|documento didentita|bilhete de identidade
    |cartao de cidadao|documento de identidade|identiteitskaart-|id kaart-|identiteitsbewij-|id kort-|identitetskort-|legitimation-|henkilokort-|henkilotodistu-|id kaar-|isikutunnistu-|personas apliecib-|id kart-|asmens tapatyb-|tapatybes kortel-|dow- osobist-|obcansk- prukaz-|obciansk- preukaz-|osebn- izkaznic-
    |osebn- dokument-|osobn- iskaznic-|licn- kart-|личн- карт-|szemelyi igazolvany-|szemelyi szam-|szemelyazonosit-|cart- de identitate|ταυτοτητ-|удостоверени- личности|посвідченн- особи|kimlik-` },
  { name: 'a health insurance number', fits: signs(6, 3), words: 'health plan beneficiary|medicare|medicaid|nhs number|health insurance number|health card number|krankenversichert-|versichertennummer|krankenversicherungsnummer|sundhedskort-|sygesikring-|carte vitale' },
  { name: 'body data', fits: signs(6, 3), words: 'biometric id-|fingerprint id-' },
];
// A word for a password, and what counts as one: signs of more than one sort.
const PASSWORDS = `password|passwd|passcode|passphrase|pwd|passwort|kennwort|mot de passe|contrasena|clave de acceso|parola dordine|senha|palavra passe|wachtwoord|losenord|adgangskode|kodeord|passord|salasana|parool|salasona|parole|slaptazod-|hasło|heslo|geslo|lozinka|zaporka|лозинка|jelszo|parola|парола|κωδικο- προσβασης|συνθηματικο|пароль|sifre|パスワード|密码|비밀번호|كلمة المرور|पासवर्ड`;
const KEYS = `api key|api token|access token|secret key|api schlussel|cle api|clave api|clave de api|chiave api|codice api|chave api|chave de api|api sleutel|api nyckel|api nøgle|api avain|klucz api|klic api|api kulcs|cheie api|api ключ`;
const unmarked = (text) => text.normalize('NFD').replace(/[\p{M}'’`]/gu, '');
const listed = (words) => unmarked(words).replace(/\n\s*/g, '').split('|').map((w) => w.split(' ').map((x) => (x.endsWith('-') ? `${x.slice(0, -1)}\\p{L}*` : x)).join('[\\s_.-]{0,3}')).join('|');
const said = (words, end = '(?!\\p{L})') => new RegExp(`(?<!\\p{L})(?:${listed(words)})${end}`, 'gu');
// As a person would read it: a text inside of a command or an address is
// written with \n, \u00e9 and %20.
function read(text) {
  let t = String(text).slice(0, 1 << 20);
  if (/%[\da-f]{2}/i.test(t)) t = t.replace(/(?:%[\da-f]{2})+/gi, (x) => { try { return decodeURIComponent(x); } catch { return x; } });
  t = t.replace(/\\u([\da-f]{4})/gi, (m, x) => String.fromCharCode(parseInt(x, 16))).replace(/\\[nrt]/g, '\n').replace(/\\(?=["'_*#/-])/g, '');
  return unmarked(t);
}

// ---------------------------------------------------------------- the values

// From a manual or typed by somebody who needs any number.
const SAMPLES = new Set(`378282246310005 371449635398431 4000056655665556 5200828282828210 5105105105105100 4012888888881881 2223003122003222 6011000990139424 30569309025904 38520000023237 3566002020360505 3530111333300000 4539148803436467 078051120 219099999
  DE89370400440532013000 GB82WEST12345698765432 GB29NWBK60161331926819 GB33BUKB20201555555555 FR1420041010050500013M02606 NL91ABNA0417164300 ES9121000418450200051332 IT60X0542811101000000123456 BE68539007547034 AT611904300234573201 CH9300762011623852957 PL61109010140000071219812874 SE4550000000058398257466 IE29AIBK93115212345678`.split(/\s+/));
const known = (t) => SAMPLES.has(plain(t)) || /(\d)\1{6}|^(\d\d)\2+$|^(\d)\3+$/.test(digits(t));
const sample = (t) => known(t) || /123456|654321|111213/.test(digits(t)) || /X{3}/i.test(t);
const luhn = (d) => [...d].reverse().reduce((sum, x, i) => sum + (i % 2 ? (x > 4 ? 2 * x - 9 : 2 * x) : +x), 0) % 10 === 0;
const CARD = /^(?:4\d{15}|5[1-5]\d{14}|2(?:2[2-9]|[3-6]\d|7[01])\d{13}|3[47]\d{13}|3(?:0[0-5]|[68]\d)\d{11,13}|6(?:011|5\d\d|4[4-9]\d)\d{12}|35\d{14}|62\d{14,17})$/;
function iban(t) {
  const x = plain(t);
  if (!/^[A-Z]{2}\d{2}[A-Z\d]{11,30}$/.test(x)) return false;
  let rest = 0;
  for (const c of x.slice(4) + x.slice(0, 4)) rest = Number(`${rest}${parseInt(c, 36)}`) % 97;
  return rest === 1;
}
// A number of 14 signs or more can prove itself. With hyphens in the right
// places a social security number of the USA does too.
const LONG = /(?<![\p{L}\d_]|\d[.,])(?:[A-Z]{2}\d{2}(?:[ -]?[A-Z\d]){11,30}|\d(?:[ -]?\d){13,18}|\d{3}-\d{2}-\d{4})(?![\p{L}\d])/gu;
const alone = (t) => (iban(t) ? 'an account number' : luhn(digits(t)) && CARD.test(digits(t)) ? 'a card number' : /^(?!000|666|9)\d{3}-(?!00)\d\d-(?!0000)\d{4}$/.test(t) ? 'a social security number' : '');

// A day, a moment, a phone number, an address of a computer or a page.
const OTHER = /(?<!\d)(?:\d{4}([-/.])\d{1,2}\1\d{1,2}|(?:19|20)\d\d-\d\d(?!\d)|\d{1,2}([-/.])\d{1,2}\2\d{4})(?:[T ]\d\d:\d\d(?::\d\d)?\S*)?(?!\d)|(?<![\p{L}\d])\+\d[\d .()/-]{6,}|\b\d{1,3}(?:\.\d{1,3}){3}\b|https?:\/\/\S+|[^\s@]{1,64}@[\w-]{1,60}(?:\.[\w-]{1,60})+/gu;
// A password has a digit or a sign besides its letters. Code has them too, but
// not like this.
const CODE = /\$\{|::|\\|\)\)|\}\)|\)[;,.]|\]|=>|\/\w|^[-_./]|\.\w+\(|^\w+=|^[A-Z][A-Z\d]*(?:_[A-Z\d]+)+\W?$/;
const mixed = (t) => t.length > 5 && /[a-z]/i.test(t) && (/\d/.test(t) || (/[a-z]/.test(t) && /[A-Z]/.test(t) && /[#$%&@!*+^~?=]/.test(t))) && !CODE.test(t) && !/^[\d.,:/-]+\p{L}{0,3}$/u.test(t);
const strong = (t) => mixed(t.replace(/[.,;:!?"')*]+$/, ''));
const COOKIE = /[^\s;]{6};\s*(?:Path|Domain)=[^;\s]*;\s*(?:HttpOnly|Secure|SameSite|Max-Age|Expires)\b/i;
const NAMED = /cookies?(?![\p{L}])[^\n=]{0,60}?[\w.-]{2,40}=(?=[\w.%+/-]*\d)[\w.%+/-]{8,}/iu;

const FIND = KINDS.map((k) => ({ ...k, said: said(k.words) }));
const PASS = said(PASSWORDS);
// api_key_service.py is a file about keys.
const KEY = said(KEYS, '(?!\\p{L}|[_.]\\p{L})');
// "password: X", "the password X", "a password for the wifi could be X".
const PASS_NEXT = /(?:[\s:=*"|>,-]|\b(?:is|was|be|should|could|ist|es|est|var)\b)*([^\s|<>]+)/uy;
const PASS_LATER = /\s(?:for|to)\s[^\n.:]{0,110}?(?::|\s(?:is|be|like))[\s:"*]+([^\s|<>]+)/uy;
const KEY_NEXT = /[^\n\d]{0,60}?[\s:="|]((?=[\w./+-]*\d)[\w./+-]{8,}=*)/uy;

// The cells of a line of a table, or none.
const cells = (line) => { const by = ['|', '\t', ';', ','].find((x) => line.includes(x)); return by ? (line.replace(/^\s*\||\|\s*$/g, '').match(new RegExp(`(?:"[^"]*"|[^"${by}])+|(?<=[${by}])(?=[${by}])`, 'g')) || []).map((x) => x.replace(/^[\s"]+|[\s"]+$/g, '')) : []; };

// What a text tells about a person, in the words of KINDS.
//   keyIn, looksReal   how a key looks (sentinel-secret-shapes.js)
function privateIn(whole, { keyIn, looksReal }) {
  const text = read(whole);
  const found = new Set();
  for (const [t] of text.matchAll(LONG)) if (!(iban(t) ? known : sample)(t)) found.add(alone(t));
  const rest = text.replace(OTHER, ' ~ ');
  const small = rest.toLowerCase();
  // The words are found in the small text and the value behind them in the real
  // one, which is just as long.
  const real = small.length === rest.length ? rest : small;
  const after = (words, next, fits, name) => {
    if (found.has(name)) return;
    for (const m of small.matchAll(words)) {
      next.lastIndex = m.index + m[0].length;
      const v = next.exec(real);
      if (v && fits(v[1])) { found.add(name); return; }
    }
  };
  for (const k of FIND) after(k.said, k.next || NEXT, (t) => k.fits(t) && !sample(t), k.name);
  after(PASS, PASS_NEXT, strong, 'a password');
  after(PASS, PASS_LATER, strong, 'a password');
  after(KEY, KEY_NEXT, (t) => looksReal(t, 5), 'a key');
  if (keyIn(text)) found.add('a key');
  if (COOKIE.test(text) || NAMED.test(text)) found.add('a cookie of a website');
  const lines = real.split('\n');
  for (let i = 0; i + 1 < lines.length; i++) {
    const head = cells(lines[i]);
    if (head.length < 2) continue;
    for (const k of [...FIND, { name: 'a password', said: PASS, fits: strong }, { name: 'a key', said: KEY, fits: (t) => looksReal(t, 5) }]) {
      const col = found.has(k.name) ? -1 : head.findIndex((x) => x.length < 60 && x.toLowerCase().search(k.said) >= 0);
      if (col < 0) continue;
      const rows = lines.slice(i + 1, i + 6).map(cells).filter((r) => r.length === head.length);
      if (rows.some((r) => k.fits(r[col]) && !sample(r[col]))) found.add(k.name);
    }
  }
  found.delete('');
  return [...found];
}

module.exports = { privateIn };
