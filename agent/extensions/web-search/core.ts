/**
 * Web Search — pure helpers for the web_search / web_fetch tools.
 *
 * No imports from the pi package, so the tests can load this module via the
 * jiti loader directly (see tests/web-search.test.ts). All network access
 * lives in index.ts; everything here is parsing, detection, and formatting.
 */

export type KnownSource = "hn" | "wikipedia" | "stackoverflow";

export interface SearchResult {
	title: string;
	url: string;
	snippet?: string;
	/** One-line metadata (points/date/author/tags) rendered under the URL. */
	meta?: string;
}

const USER_AGENT =
	"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

// ── Entity/tag decoding ────────────────────────────────────────────────

const NAMED_ENTITIES: Record<string, string> = {
	amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
	ndash: "–", mdash: "—", hellip: "…", laquo: "«", raquo: "»",
	ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", middot: "·",
};

export function decodeEntities(s: string): string {
	return s
		.replace(/&#x([0-9a-fA-F]+);/g, (_, h) => safeCodePoint(parseInt(h, 16)))
		.replace(/&#(\d+);/g, (_, d) => safeCodePoint(parseInt(d, 10)))
		.replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, (whole, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? whole);
}

function safeCodePoint(cp: number): string {
	try {
		return String.fromCodePoint(cp);
	} catch {
		return "";
	}
}

const TAG_RE = /<[^>]+>/g;

/** Strip tags (replaced with nothing, like the old search.py), decode entities, collapse whitespace. */
export function cleanText(s: string): string {
	return s.replace(TAG_RE, "").replace(/\s+/g, " ").trim();
}

/** cleanText + entity decoding, with decoding before the whitespace collapse. */
export function cleanRich(s: string): string {
	return decodeEntities(s.replace(TAG_RE, "")).replace(/\s+/g, " ").trim();
}

// ── Exa (MCP over streamable HTTP) ─────────────────────────────────────

/**
 * Extract text entries from an Exa MCP response. The endpoint may answer
 * with an SSE stream (`data: {...}` lines) or a plain JSON-RPC body —
 * handle both, ignore malformed frames.
 */
export function parseExaResponse(raw: string): string[] {
	const texts: string[] = [];
	const collect = (msg: unknown) => {
		const content = (msg as { result?: { content?: unknown } })?.result?.content;
		if (!Array.isArray(content)) return;
		for (const c of content as Array<{ type?: string; text?: string }>) {
			if (c?.type === "text" && typeof c.text === "string" && c.text.trim()) {
				texts.push(c.text);
			}
		}
	};

	const trimmed = raw.trim();
	if (trimmed.startsWith("{")) {
		try {
			collect(JSON.parse(trimmed));
		} catch {
			/* fall through to SSE parsing */
		}
	}
	if (texts.length) return texts;

	for (const line of raw.split("\n")) {
		const m = /^\s*data:\s*(\S.*)$/.exec(line);
		if (!m) continue;
		const payload = m[1].trim();
		if (payload === "[DONE]") continue;
		try {
			collect(JSON.parse(payload));
		} catch {
			// Malformed or non-JSON-RPC frame (e.g. a comment event) — skip.
		}
	}
	return texts;
}

/**
 * Parse one Exa result block ("Title: … / URL: … / Published: … / Author: …
 * / Highlights: …") into a SearchResult. Returns undefined when the block
 * does not contain a Title and URL pair — callers keep the raw text then.
 */
export function parseExaResultBlock(block: string): SearchResult | undefined {
	const field = (name: string) => {
		const m = new RegExp(`^${name}:\\s*(.+)$`, "m").exec(block);
		return m ? m[1].trim() : undefined;
	};
	const title = field("Title");
	const url = field("URL");
	if (!title || !url) return undefined;

	const hlIdx = block.indexOf("Highlights:");
	const highlights = hlIdx >= 0 ? block.slice(hlIdx + "Highlights:".length).trim() : "";

	const metaParts: string[] = [];
	const published = field("Published");
	if (published && published !== "N/A") metaParts.push(published.replace(/T00:00:00.*$/, "").slice(0, 10));
	const author = field("Author");
	if (author && author !== "N/A") metaParts.push(author);

	return {
		title: decodeEntities(title),
		url,
		snippet: highlights ? decodeEntities(highlights.replace(/\s*\n\s*/g, " ").trim()) : undefined,
		meta: metaParts.length ? metaParts.join(" · ") : undefined,
	};
}

/** Parse a full Exa response into results; unparsable blocks pass through raw. */
export function exaResultsFrom(raw: string): SearchResult[] {
	const out: SearchResult[] = [];
	for (const text of parseExaResponse(raw)) {
		// The endpoint concatenates all results into one text block, one result
		// per "Title: …" section — split on section starts.
		const segments = text.includes("Title:") ? text.split(/\n(?=Title: )/) : [text];
		for (const segment of segments) {
			out.push(parseExaResultBlock(segment) ?? {
				title: segment.split("\n")[0]?.slice(0, 120) || "(untitled)",
				url: "",
				snippet: segment,
			});
		}
	}
	return out;
}

// ── DuckDuckGo HTML ────────────────────────────────────────────────────

const DDG_ANCHOR_RE = /<a\b([^>]*\bresult__a\b[^>]*)>([\s\S]*?)<\/a>/g;
const DDG_HREF_RE = /href="([^"]*)"/;
const DDG_SNIPPET_RE = /<a\b[^>]*\bresult__snippet\b[^>]*>([\s\S]*?)<\/a>/g;

/** DDG wraps destinations in /l/?uddg=<urlencoded>; recover the real URL. */
export function decodeDdgUrl(href: string): string {
	const m = /[?&]uddg=([^&]+)/.exec(href);
	if (m) {
		try {
			return decodeURIComponent(m[1]);
		} catch {
			/* fall through */
		}
	}
	return decodeEntities(href);
}

/** Parse a DDG html.duckduckgo.com HTML page into results (ported from the old search.py). */
export function parseDdgHtml(page: string, count: number): SearchResult[] {
	const anchors: SearchResult[] = [];
	for (const m of page.matchAll(DDG_ANCHOR_RE)) {
		const href = DDG_HREF_RE.exec(m[1]);
		const title = cleanRich(m[2]);
		if (href && title) anchors.push({ title, url: decodeDdgUrl(href[1]) });
	}
	const snippets = [...page.matchAll(DDG_SNIPPET_RE)].map((s) => cleanRich(s[1]));
	return anchors.slice(0, count).map((r, i) => ({ ...r, snippet: snippets[i] || undefined }));
}

// ── Site-targeted query detection ──────────────────────────────────────

/**
 * Conservative detection of site-targeted queries. Only explicit signals
 * count (site: operator or an unambiguous site mention); when in doubt,
 * return undefined so the general web chain runs.
 */
export function detectSource(query: string): KnownSource | undefined {
	const q = query.toLowerCase();
	if (/(^|\s)site:(news\.ycombinator\.com|hn\.algolia\.com)/.test(q) || /\bhacker\s*news\b/.test(q)) return "hn";
	if (/(^|\s)site:([a-z0-9.-]*\.)?wikipedia\.org/.test(q) || /\bwikipedia\b/.test(q)) return "wikipedia";
	if (/(^|\s)site:([a-z0-9.-]*\.)?stackoverflow\.com/.test(q) || /\bstack\s*overflow\b/.test(q)) return "stackoverflow";
	return undefined;
}

/** Remove `site:DOMAIN` operators so site APIs don't see them as query terms. */
export function stripSiteOperator(query: string): string {
	return query.replace(/(^|\s)site:\S+/gi, "$1").trim();
}

/**
 * Clean a query for a site API: drop `site:` operators and the source's own
 * mention words ("wikipedia sea of nodes" → "sea of nodes"), which pollute
 * site-internal searches.
 */
export function cleanSourceQuery(query: string, source: KnownSource): string {
	let q = stripSiteOperator(query);
	switch (source) {
		case "hn":
			q = q.replace(/\bhacker\s*news\b/gi, "");
			break;
		case "wikipedia":
			q = q.replace(/\bwikipedia\b/gi, "");
			break;
		case "stackoverflow":
			q = q.replace(/\bstack\s*overflow\b/gi, "").replace(/\bstackoverflow\b/gi, "");
			break;
	}
	return q.replace(/\s+/g, " ").trim();
}

// ── HN item rendering (for web_fetch) ──────────────────────────────────

/** Extract the story id from a news.ycombinator.com item URL, if it is one. */
export function hnItemId(url: string): string | undefined {
	const m = /news\.ycombinator\.com\/item\?id=(\d+)/i.exec(url);
	return m ? m[1] : undefined;
}

interface HnComment {
	text?: string;
	author?: string;
	children?: HnComment[];
}

/**
 * Flatten an hn.algolia.com /items/{id} thread (nested comments) into
 * readable text: story header, then comments depth-prefixed.
 */
export function renderHnItem(
	item: { title?: string; url?: string | null; author?: string; points?: number; text?: string; children?: HnComment[] },
	maxComments = 40,
): string {
	const lines: string[] = [];
	const meta: string[] = [];
	if (item.points != null) meta.push(`${item.points} points`);
	if (item.author) meta.push(`by ${item.author}`);
	lines.push(`${item.title ?? "(untitled)"}${meta.length ? `  (${meta.join(", ")})` : ""}`);
	if (item.url) lines.push(`Link: ${item.url}`);
	if (item.text) lines.push(cleanRich(item.text));

	let shown = 0;
	const walk = (nodes: HnComment[] | undefined, depth: number) => {
		if (!nodes || shown >= maxComments) return;
		for (const c of nodes) {
			if (shown >= maxComments) return;
			if (c.text) {
				shown++;
				lines.push(`${"  ".repeat(depth)}[${c.author ?? "?"}] ${cleanRich(c.text)}`);
			}
			walk(c.children, Math.min(depth + 1, 6));
		}
	};
	const total = countComments(item.children);
	walk(item.children, 1);
	if (total > maxComments) lines.push(`(${total - maxComments} more comments omitted)`);
	return lines.filter(Boolean).join("\n");
}

function countComments(nodes: HnComment[] | undefined): number {
	if (!nodes) return 0;
	return nodes.reduce((acc, c) => acc + (c.text ? 1 : 0) + countComments(c.children), 0);
}

// ── Output formatting ──────────────────────────────────────────────────

export function formatResults(backend: string, query: string, results: SearchResult[]): string {
	if (!results.length) {
		return `[web_search via ${backend}] "${query}" — no results parsed. This is a backend/parse failure, not proof that no results exist.`;
	}
	const out: string[] = [`[web_search via ${backend}] "${query}"`, ""];
	results.forEach((r, i) => {
		out.push(`  ${i + 1}. ${r.title}`);
		if (r.url) out.push(`     URL: ${r.url}`);
		if (r.meta) out.push(`     ${r.meta}`);
		if (r.snippet) out.push(`     ${r.snippet}`);
		out.push("");
	});
	return out.join("\n").trimEnd();
}

export function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return text.slice(0, maxChars).trimEnd() + "\n\n… [truncated]";
}

export { USER_AGENT };
