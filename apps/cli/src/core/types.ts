export interface PublishResult {
  id: string
  url: string
  update_token: string
  expiresAt: string | null
  /** doc: rendered from Markdown; deck: slides. Absent for a plain HTML page. */
  kind?: 'page' | 'doc' | 'deck'
  /** Deck only. */
  slides?: number
  slides_with_notes?: number
  /** Deck only: the owner's speaker view with notes. */
  presenter_url?: string
  /** The page's live version number after this publish or update (aired versions). */
  version?: number
  /** Only with --brand: whether the account's brand kit was applied, and if not, why. */
  brand?: { applied: boolean; kit?: string; system?: string; theme?: string; reason?: string; systems?: string[]; message?: string }
}

export interface PageInfo {
  id: string
  title: string | null
  size: number
  readCount: number
  expiresAt: string | null
  project?: string | null
  /** A PIN is on: the API hides title and readCount (null and 0) then. Older APIs leave it out. */
  pinProtected?: boolean
  /** Only listed people may open it: title and readCount hidden the same way. */
  restricted?: boolean
}

export interface TokenRecord {
  token: string
  title: string | null
  url: string
  created: string
}

/** GET /api/pages/:id/details and PATCH /api/pages/:id: the owner's view. Never the PIN. */
export interface PageDetails {
  id: string
  url: string
  title: string | null
  size: number
  readCount: number
  reads: number | null
  hasPin: boolean
  /** Who can open it. Absent from servers before private sharing. */
  access?: 'public' | 'pin' | 'people'
  /** access "people", for the signed-in owner: who may open it (domains without the @). */
  allowed?: { emails: string[]; domains: string[] }
  permanent: boolean
  createdAt: string
  expiresAt: string | null
  project: string | null
  /** Viewers get a Download PDF button. Absent from servers before PDF export. */
  allowPdf?: boolean
  /** The owner's switch: other sites may frame it while it's public. Absent from servers before embeds. */
  allowEmbed?: boolean
  /** /embed/<id> when it can be embedded now, else null. Absent from servers before embeds. */
  embedUrl?: string | null
  /** Why it can't be embedded now ("it needs a PIN"), or null. */
  embedBlocked?: string | null
  /** Viewers can leave comments from the page's comment panel. Absent from servers before comments. */
  allowComments?: boolean
  /** The owner's switch: it may be installed as an app while it's public. Absent from servers before installable pages. */
  installable?: boolean
  /** /p/<id>/app, the install link, when it can be installed now, else null. */
  appUrl?: string | null
  /** Why it can't be installed now ("it needs a PIN"), or null. */
  appBlocked?: string | null
  /** Comment threads, for the signed-in owner (details only). */
  comments?: { open: number; resolved: number }
  /** When its content or settings last changed. Absent from older servers. */
  updatedAt?: string
  /** PATCH only: the settings that changed. */
  changed?: string[]
}

/** GET /api/oembed: the oEmbed answer for a public page. */
export interface OEmbed {
  type: 'rich'
  title: string
  html: string
  width: number
  height: number
  thumbnail_url?: string
}

export interface FeedbackResult {
  id: string
  message: string
}

/** POST /api/pages/:id/check: what a browser saw on the page (check_page). */
/** POST /api/pages/:id/pdf: a link to the PDF, for 15 minutes. */
export interface PdfExport {
  id: string
  url: string
  download_url: string
  expires_at: string
  filename: string
  bytes: number
  pages: number
  kind: 'page' | 'doc' | 'deck'
  paper: 'a4' | 'letter' | null
  notes: boolean
  footer: boolean
  cached: boolean
}

/** POST /api/pages/:id/export: a link to the file, for 15 minutes. Fields past content_type depend on the format. */
export interface PageExport {
  id: string
  url: string
  format: 'png' | 'zip' | 'pptx' | 'pdf' | 'md' | 'html'
  download_url: string
  expires_at: string
  filename: string
  content_type: string
  bytes: number
  kind: 'page' | 'doc' | 'deck'
  cached: boolean
  footer: boolean
  slides?: number
  slide?: number
  scale?: number
  pixel_width?: number
  pixel_height?: number
  mode?: 'pictures' | 'editable'
  editable_slides?: number
  notes?: boolean
  pages?: number
  paper?: 'a4' | 'letter' | null
}

export interface CheckReport {
  id: string
  url: string
  /** No errors (warnings don't count). */
  ok: boolean
  viewport: 'desktop' | 'mobile'
  checked_at: string
  load_ms: number
  issues: Array<{ severity: 'error' | 'warning'; code: string; message: string }>
  console: Array<{ level: string; text: string; source: string | null }>
  failed_requests: Array<{ url: string; status: number | null; error: string | null; type: string }>
  page: {
    title: string | null
    html_bytes: number
    text_chars: number
    visible_media: number
    width: number
    height: number
    transfer_bytes: number
    requests: number
  }
  blank: boolean
  screenshot_url: string | null
  screenshot_expires_at: string | null
}

/** One page in GET /api/me/pages: the signed-in owner's list. */
export interface OwnPage {
  id: string
  title: string | null
  size: number
  readCount: number
  reads: number | null
  permanent: boolean
  createdAt: string
  /** Absent from older servers. */
  updatedAt?: string
  expiresAt: string | null
  hasPin: boolean
  access?: 'public' | 'pin' | 'people'
  project: string | null
}

/** GET /api/pages/:id/source: what was published, for its owner or update token holder. */
export interface PageSource {
  id: string
  url: string
  title: string | null
  size: number
  /** The page as served. */
  html: string
  kind: 'page' | 'doc' | 'deck'
  /** markdown when it was published from Markdown. */
  format: 'html' | 'markdown'
  /** What was published: the Markdown, or the HTML as sent (a deck's with its speaker notes). */
  source: string
  slides?: number
  notes?: string[]
  /** The live version this is. Absent from older servers. */
  version?: number
}

/** A comment's author, as the page's owner sees them. */
export interface CommentAuthor {
  name: string
  /** A viewer's email; null for the owner. */
  email: string | null
  user_id: number | null
  is_owner: boolean
}

export interface CommentReply {
  id: string
  thread_id: string
  author: CommentAuthor
  body: string
  created_at: string
}

/** One thread from GET /api/pages/:id/comments. */
export interface CommentThread {
  id: string
  page_id: string
  status: 'open' | 'resolved'
  anchor: { slide: number | null; quote: string | null } | null
  author: CommentAuthor
  body: string
  created_at: string
  resolved_at: string | null
  resolved_by: number | null
  reply_count: number
  replies: CommentReply[]
}

export interface CommentList {
  id: string
  allow_comments: boolean
  status: 'open' | 'resolved' | 'all'
  counts: { open: number; resolved: number }
  threads: CommentThread[]
}
