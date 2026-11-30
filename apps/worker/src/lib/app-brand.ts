/**
 * Impersonation guard for installable pages (lib/app-install.ts). An
 * installed page opens full screen with no address bar, so an app named
 * "Chase Mobile" with Chase's logo is a phishing kit. Before a page's
 * title becomes an app's name it goes through this check: a well-known
 * brand, a bank/login/wallet-style word, or gambling-site words (the same
 * list spam.ts uses for titles) means the app gets a neutral name and the
 * generated letter icon instead. The page itself is untouched.
 *
 * Deliberately broad: a false positive only renames an app ("Apple pie
 * recipes" installs as its owner's name), while a miss lets an app pose
 * as a bank.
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
 * Characters that draw nothing or join others invisibly: format characters
 * (zero-width space and joiners, soft hyphen, bidi controls), Hangul and
 * Braille blanks, variation selectors and tag characters. A name holding
 * any of them is flagged outright ("Pay\u200bPal"): no real app name needs one.
 */
const INVISIBLE = /[\p{Cf}\u00ad\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\uffa0\ufe00-\ufe0f]|[\u{e0000}-\u{e0fff}]|[\u{1d173}-\u{1d17a}]/u;

/**
 * Scripts whose letters pass for Latin ones. A word that mixes Latin with
 * any of them ("Сhаse" with Cyrillic С and а) is flagged; a word written
 * wholly in one of them is read through LOOKALIKE and checked as Latin.
 */
const LATIN = /\p{Script=Latin}/u;
const CONFUSABLE_SCRIPT = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Coptic}\p{Script=Georgian}\p{Script=Lisu}\p{Script=Canadian_Aboriginal}]/u;

/** Cyrillic, Greek and Armenian letters that look like Latin ones (lower case). */
const LOOKALIKE: Record<string, string> = {
  "а": "a", "в": "b", "с": "c", "ԁ": "d", "е": "e", "ё": "e", "һ": "h", "н": "h", "і": "i", "ї": "i", "ј": "j", "к": "k",
  "ӏ": "l", "м": "m", "п": "n", "о": "o", "р": "p", "ԛ": "q", "г": "r", "ѕ": "s", "т": "t", "у": "y", "ү": "y", "х": "x",
  "ԝ": "w", "ь": "b", "ʏ": "y",
  "α": "a", "β": "b", "ϲ": "c", "ε": "e", "η": "n", "ι": "i", "κ": "k", "μ": "u", "ν": "v", "ο": "o", "ρ": "p",
  "τ": "t", "υ": "u", "χ": "x", "ω": "w", "ϳ": "j",
  "ա": "w", "հ": "h", "ո": "n", "ս": "u", "օ": "o", "ց": "g", "զ": "q",
};

/** Lower case, accents dropped, look-alike letters, digits and symbols read as Latin letters, spacing tidied. */
export function brandText(s: string): string {
  return s
    .replace(new RegExp(INVISIBLE.source, "gu"), "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[\u0370-\u058f]/g, (ch) => LOOKALIKE[ch] ?? ch)
    .replace(/[0]/g, "o")
    .replace(/[1|!]/g, "l")
    .replace(/[3]/g, "e")
    .replace(/[4@]/g, "a")
    .replace(/[5$]/g, "s")
    .replace(/[7]/g, "t")
    .replace(/[_\-–—·•]+/g, " ")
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
 * Why a name can't be an app's name, or null when it can. Checks the
 * title as written, with look-alikes undone ("PayPa1"), and squeezed
 * together ("Wells-Fargo", "w e l l s f a r g o").
 */
export function impersonationRisk(name: string): string | null {
  if (INVISIBLE.test(name)) return "invisible";
  for (const word of name.normalize("NFKC").split(/\s+/)) {
    if (LATIN.test(word) && CONFUSABLE_SCRIPT.test(word)) return "mixed_script";
  }
  if (gamblingTitle(name)) return "gambling";
  const text = brandText(name);
  // The raw lower-cased form too, so a real digit in a brand ("o2") still matches.
  const raw = name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
  for (const [brand, re] of BRAND_RES) if (re.test(text) || re.test(raw)) return `brand:${brand}`;
  for (const [word, re] of WORD_RES) if (re.test(text) || re.test(raw)) return `word:${word}`;
  const squeezed = text.replace(/[^a-z0-9]/g, "");
  for (const brand of COMPACT_BRANDS) if (squeezed.includes(brand)) return `brand:${brand}`;
  // A single-word brand spelled out letter by letter ("c h a s e").
  const spaced = /(?:^|\s)((?:[a-z0-9] ){3,}[a-z0-9])(?:\s|$)/.exec(text);
  if (spaced) {
    const joined = spaced[1]!.replace(/ /g, "");
    for (const [brand, re] of BRAND_RES) if (re.test(joined)) return `brand:${brand}`;
  }
  return null;
}
