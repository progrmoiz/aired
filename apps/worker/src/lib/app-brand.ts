/**
 * Impersonation guard for installable pages (lib/app-install.ts). An
 * installed page opens full screen with no address bar, so an app named
 * "Chase Mobile" with Chase's logo is a phishing kit. Before a page's
 * title (or its owner's name) becomes an app's name it goes through this
 * check, which doesn't try to catch look-alikes one by one:
 *   1. only plain characters may appear at all (plainName): ASCII letters,
 *      digits and punctuation, Latin-1 accented letters, a few typographic
 *      marks. Any other character (another alphabet, IPA, small capitals,
 *      invisible characters, emoji) and the name isn't used;
 *   2. then the ASCII skeleton (brandText) is matched against well-known
 *      brands, bank/login/wallet-style words and the gambling words spam.ts
 *      uses for titles.
 * A flagged page gets a neutral name and the generated letter icon; the
 * page itself is untouched. Deliberately strict: a false positive only
 * renames an app ("Apple pie recipes" installs as its owner's name),
 * while a miss lets an app pose as a bank.
 *
 * Only spam.ts's title list is imported (it has no imports), so tests load
 * it directly.
 */

import { gamblingTitle } from "./spam.ts";

/** Brands people are phished with: banks, payments, crypto, big tech, carriers, government. */
const BRANDS = [
  // Banks and cards
  "chase", "jpmorgan", "wells fargo", "bank of america", "bofa", "citibank", "citi", "capital one", "hsbc", "barclays",
  "santander", "lloyds", "natwest", "halifax", "monzo", "starling", "revolut", "td bank", "us bank", "pnc", "truist",
  "ally bank", "schwab", "fidelity", "vanguard", "robinhood", "american express", "amex", "visa", "mastercard",
  "discover card", "navy federal", "usaa", "sofi", "deutsche bank", "commerzbank", "bnp paribas",
  "societe generale", "credit agricole", "unicredit", "intesa", "rbc", "scotiabank", "cibc", "bmo", "westpac",
  "commonwealth bank", "anz", "hdfc", "icici", "sbi", "axis bank", "kotak", "standard chartered", "dbs", "ocbc", "uob",
  // Payments
  "paypal", "venmo", "cash app", "cashapp", "zelle", "stripe", "transferwise", "klarna", "afterpay", "affirm",
  "apple pay", "google pay", "samsung pay", "alipay", "wechat pay", "paytm", "phonepe", "western union", "moneygram", "payoneer",
  // Crypto
  "coinbase", "binance", "kraken", "metamask", "trust wallet", "ledger wallet", "trezor", "blockchain.com", "crypto.com",
  "phantom wallet", "uniswap", "opensea", "bybit", "okx", "kucoin", "gemini", "bitfinex", "exodus wallet", "microsoft teams",
  // Tech and accounts
  "apple", "icloud", "apple id", "google", "gmail", "youtube", "microsoft", "outlook", "hotmail", "office 365", "microsoft 365",
  "onedrive", "sharepoint", "azure", "facebook", "instagram", "whatsapp", "messenger", "twitter", "linkedin",
  "tiktok", "snapchat", "telegram", "discord", "reddit", "pinterest", "amazon", "aws", "prime video", "netflix",
  "spotify", "hulu", "disney+", "adobe", "dropbox", "docusign", "github", "gitlab", "slack", "zoom", "okta", "salesforce",
  "shopify", "steam", "roblox", "epic games", "fortnite", "playstation", "xbox", "nintendo", "ebay", "etsy", "walmart",
  "costco", "best buy", "yahoo", "aol", "proton", "airbnb", "booking.com", "expedia", "uber", "lyft", "doordash",
  "openai", "chatgpt", "anthropic", "claude", "aired",
  // Carriers and delivery
  "fedex", "usps", "dhl", "royal mail", "canada post", "auspost", "verizon", "at&t", "t-mobile", "comcast", "xfinity",
  "vodafone", "o2", 
  // Government
  "irs", "hmrc", "gov.uk", "social security", "medicare", "medicaid", "dmv", "uscis", "nhs",
];

/** Words that make an app look like somewhere you sign in, pay or recover an account. */
const RISKY_WORDS = [
  "bank", "banking", "login", "log in", "logon", "sign in", "signin", "sign-in", "sign on", "wallet", "password", "passcode",
  "verify", "verification", "account", "accounts", "secure", "security", "authenticator", "2fa", "mfa",
  "seed phrase", "recovery phrase", "private key", "account recovery", "recover account", "unlock account",
  "customer service", "customer support", "helpdesk", "help desk", "official", "refund", "tax refund",
  "crypto", "bitcoin", "ethereum", "usdt", "airdrop", "brokerage", "webmail", "gift card", "giftcard",
];

/**
 * What an app name may be written with: plain ASCII letters, digits, spaces
 * and punctuation, the Latin-1 accented letters (À-ÿ, read through their
 * base letter), and a few typographic marks (curly quotes, dashes, the
 * ellipsis, the middle dot). Anything else (Greek, Cyrillic, Cherokee,
 * IPA letters like ɑ and ɡ, dotless ı, ł, small capitals, invisible
 * characters, emoji) makes the name unusable: no list of look-alikes is
 * ever complete, so this doesn't try. A wholly non-Latin title gets the
 * neutral name too, for now.
 */
const ALLOWED = /^[A-Za-z0-9 !"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~\u00a0\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u00ff\u2018\u2019\u201c\u201d\u2013\u2014\u2026\u00b7]*$/;

/** Whether every character of a name is one an app name may use. */
export function plainName(s: string): boolean {
  return ALLOWED.test(s);
}

/** Latin-1 letters NFKD leaves whole. */
const LATIN1_BASE: Record<string, string> = { "ß": "ss", "æ": "ae", "Æ": "AE", "ø": "o", "Ø": "O", "ð": "d", "Ð": "D", "þ": "p", "Þ": "P" };

/**
 * The ASCII skeleton a name is matched in: accents dropped, lower case,
 * and the characters that pass for letters read as those letters: 0→o,
 * 1, I, i, | and !→l, 3→e, 4 and @→a, 5 and $→s, 7→t, 8→b, 9→g, rn→m,
 * vv→w. Brands and words go through the same skeleton, so "PaypaI",
 * "PayPa1" and "Paypal" all read "paypal" (and "visa" reads "vlsa" on both
 * sides). Punctuation becomes a space.
 */
export function brandText(s: string): string {
  return s
    .replace(/[ßæÆøØðÐþÞ]/g, (ch) => LATIN1_BASE[ch] ?? ch)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/rn/g, "m")
    .replace(/vv/g, "w")
    .replace(/0/g, "o")
    .replace(/[1|!i]/g, "l")
    .replace(/3/g, "e")
    .replace(/[4@]/g, "a")
    .replace(/[5$]/g, "s")
    .replace(/7/g, "t")
    .replace(/8/g, "b")
    .replace(/9/g, "g")
    .replace(/[^a-z0-9&+]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A whole-word match: letters and digits on either side don't count. */
const wordRe = (w: string) => new RegExp(`(?:^|[^a-z0-9])${escape(w)}(?:$|[^a-z0-9])`);
const BRAND_RES = BRANDS.map((b) => [b, wordRe(brandText(b))] as const);
const WORD_RES = RISKY_WORDS.map((w) => [w, wordRe(brandText(w))] as const);
/**
 * Brands of more than one word, also caught written together or spaced out
 * ("WellsFargo", "c a s h a p p"). Single words keep to whole-word matches,
 * so "purchase" isn't "chase" and "pineapple" isn't "apple".
 */
const COMPACT_BRANDS = BRANDS.filter((b) => /[^a-z0-9]/.test(brandText(b))).map((b) => brandText(b).replace(/[^a-z0-9]/g, "")).filter((b) => b.length >= 6);
/**
 * Every brand squeezed to its skeleton letters, for names that split one
 * brand across neighbouring words ("Pay Pal", "Pay-Pal", "pay-pal.com",
 * "C hase", "Net flix"): two or three whole tokens joined must equal a
 * brand exactly, so "purchase" never reads "chase".
 */
const JOINED_BRANDS = new Map(BRANDS.map((b) => [brandText(b).replace(/[^a-z0-9]/g, ""), b] as const).filter(([k]) => k.length >= 4));

/**
 * Why a name can't be an app's name, or null when it can: a character
 * outside plainName, gambling words, or a brand or risky word in its
 * ASCII skeleton, also squeezed together ("Wells-Fargo", "w e l l s").
 */
export function impersonationRisk(name: string): string | null {
  if (!plainName(name)) return "characters";
  if (gamblingTitle(name)) return "gambling";
  const text = brandText(name);
  for (const [brand, re] of BRAND_RES) if (re.test(text)) return `brand:${brand}`;
  for (const [word, re] of WORD_RES) if (re.test(text)) return `word:${word}`;
  const squeezed = text.replace(/[^a-z0-9]/g, "");
  for (const brand of COMPACT_BRANDS) if (squeezed.includes(brand)) return `brand:${brand}`;
  // A brand split across two or three neighbouring tokens (brandText has
  // already turned spaces, hyphens, dots, middle dots, dashes and
  // non-breaking spaces into single spaces).
  const tokens = text.split(" ").map((t) => t.replace(/[^a-z0-9]/g, "")).filter((t) => t !== "");
  for (let i = 0; i < tokens.length; i++) {
    for (let n = 2; n <= 3 && i + n <= tokens.length; n++) {
      const brand = JOINED_BRANDS.get(tokens.slice(i, i + n).join(""));
      if (brand !== undefined) return `brand:${brand}`;
    }
  }
  // A single-word brand spelled out letter by letter ("c h a s e").
  const spaced = /(?:^|\s)((?:[a-z0-9] ){3,}[a-z0-9])(?:\s|$)/.exec(text);
  if (spaced) {
    const joined = spaced[1]!.replace(/ /g, "");
    for (const [brand, re] of BRAND_RES) if (re.test(joined)) return `brand:${brand}`;
  }
  return null;
}
