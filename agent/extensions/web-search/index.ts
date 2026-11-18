/**
 * Web Search & Fetch — `web_search` and `web_fetch` tools.
 *
 * Replaces the old web-search skill (DDG script + w3m fetch) so the model
 * never hand-writes curl incantations or improvises fallback chains:
 *
 * - web_search: Exa via the keyless MCP HTTP endpoint as the primary general
 *   backend (was 9/9 reliable where DDG failed 9/14 in real usage), DuckDuckGo
 *   HTML endpoint as fallback. Queries targeting Hacker News, Wikipedia, or
 *   Stack Overflow route to those sites' official APIs — automatically
 *   (`source: "auto"` detection on `site:` operators / site mentions) or
 *   explicitly via the `source` parameter.
 * - web_fetch: page → clean text. HN item URLs render through the Algolia
 *   API (HN's table-heavy markup defeats w3m); everything else goes
 *   curl-style fetch + w3m, with Jina Reader as fallback for JS-heavy or
 *   bot-blocked pages.
 *
 * Every failure is reported as "provider failed", never "no results exist".
 *
 * Layout: index.ts holds tool wiring + network calls; core.ts is pure
 * (parsing/detection/formatting) and unit-tested in tests/web-search.test.ts.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	cleanRich,
	cleanSourceQuery,
	detectSource,
	exaResultsFrom,
	formatResults,
	hnItemId,
	parseDdgHtml,
	renderHnItem,
	truncateText,
	USER_AGENT,
	type KnownSource,
	type SearchResult,
} from "./core.ts";

const EXA_ENDPOINT = "https://mcp.exa.ai/mcp";
const DEFAULT_COUNT = 8;
const DEFAULT_MAX_CHARS = 20_000;

const SearchParams = Type.Object({
	query: Type.String({ description: "Search query" }),
	count: Type.Optional(Type.Number({ description: "Maximum number of results (default 8, max 20)" })),
	source: Type.Optional(
		StringEnum(["auto", "web", "hn", "wikipedia", "stackoverflow"] as const, {
			description:
				'Result source. auto (default): detect from the query (site: operator or site mention) and use the site API when matched, else general web search; web: force general web search; hn / wikipedia / stackoverflow: use that site\'s official API',
		}),
	),
	provider: Type.Optional(
		StringEnum(["auto", "exa", "ddg"] as const, {
			description: 'Backend for general web results: auto (default) = Exa, fall back to DuckDuckGo on failure',
		}),
	),
});

const FetchParams = Type.Object({
	url: Type.String({ description: "URL to fetch (http/https)" }),
	maxChars: Type.Optional(Type.Number({ description: `Maximum characters of text to return (default ${DEFAULT_MAX_CHARS})` })),
});

// ── Low-level helpers ──────────────────────────────────────────────────

function linkSignal(signal: AbortSignal | undefined): { ac: AbortController; done: () => void } {
	const ac = new AbortController();
	const onAbort = () => ac.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	return { ac, done: () => signal?.removeEventListener("abort", onAbort) };
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
	const { ac, done } = linkSignal(signal);
	const timer = setTimeout(() => ac.abort(), timeoutMs);
	try {
		return await fetch(url, { ...init, signal: ac.signal });
	} finally {
		clearTimeout(timer);
		done();
	}
}

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
	const res = await fetchWithTimeout(url, { headers: { "User-Agent": USER_AGENT } }, 15_000, signal);
	if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
	return (await res.json()) as T;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const t = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(t);
			reject(signal.reason ?? new Error("aborted"));
		}, { once: true });
	});
}

// ── Backends ───────────────────────────────────────────────────────────

async function exaSearch(query: string, count: number, signal?: AbortSignal): Promise<SearchResult[]> {
	const { ac, done } = linkSignal(signal);
	const timer = setTimeout(() => ac.abort(), 30_000);
	try {
		const res = await fetch(EXA_ENDPOINT, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"MCP-Protocol-Version": "2025-03-26",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "web_search_exa", arguments: { query, numResults: count } },
			}),
			signal: ac.signal,
		});
		const raw = await res.text();
		if (!res.ok) throw new Error(`exa HTTP ${res.status}`);
		return exaResultsFrom(raw);
	} finally {
		clearTimeout(timer);
		done();
	}
}

async function ddgSearch(query: string, count: number, signal?: AbortSignal): Promise<SearchResult[]> {
	const res = await fetchWithTimeout(
		`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
		{ headers: { "User-Agent": USER_AGENT, "Accept-Language": "en-US,en;q=0.9" } },
		20_000,
		signal,
	);
	if (!res.ok) throw new Error(`ddg HTTP ${res.status}`);
	const results = parseDdgHtml(await res.text(), count);
	if (!results.length) throw new Error("ddg returned no parsable results (rate limit, block, or markup change)");
	return results;
}

/** Run a backend up to twice; returns undefined if both attempts failed. */
async function withRetry(fn: () => Promise<SearchResult[]>, signal?: AbortSignal): Promise<SearchResult[] | undefined> {
	for (let attempt = 1; attempt <= 2; attempt++) {
		try {
			const results = await fn();
			if (results.length) return results;
		} catch (err) {
			if (signal?.aborted) throw err;
			if (attempt === 1) await sleep(1500, signal).catch(() => undefined);
		}
	}
	return undefined;
}

// ── Site-specific API searches ─────────────────────────────────────────

interface HnSearchHit {
	objectID?: string;
	title?: string;
	url?: string | null;
	author?: string;
	points?: number | null;
	created_at?: string;
	story_text?: string | null;
}

async function searchHn(query: string, count: number, signal?: AbortSignal): Promise<SearchResult[]> {
	const q = cleanSourceQuery(query, "hn");
	const data = await fetchJson<{ hits?: HnSearchHit[] }>(
		`https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(q)}&hitsPerPage=${count}&tags=story`,
		signal,
	);
	return (data.hits ?? []).map((h) => ({
		title: h.title ?? "(untitled)",
		url: h.url || (h.objectID ? `https://news.ycombinator.com/item?id=${h.objectID}` : ""),
		meta: [
			h.points != null ? `${h.points} points` : undefined,
			h.author ? `by ${h.author}` : undefined,
			h.created_at?.slice(0, 10),
		].filter(Boolean).join(" · "),
		snippet: h.story_text ? cleanRich(h.story_text).slice(0, 300) : undefined,
	}));
}

async function searchWikipedia(query: string, count: number, signal?: AbortSignal): Promise<SearchResult[]> {
	const q = cleanSourceQuery(query, "wikipedia");
	const data = await fetchJson<{ query?: { search?: Array<{ title: string; snippet?: string }> } }>(
		`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&format=json&srlimit=${count}`,
		signal,
	);
	return (data.query?.search ?? []).map((s) => ({
		title: s.title,
		url: `https://en.wikipedia.org/wiki/${encodeURIComponent(s.title.replace(/ /g, "_"))}`,
		snippet: s.snippet ? cleanRich(s.snippet) : undefined,
	}));
}

async function searchStackOverflow(query: string, count: number, signal?: AbortSignal): Promise<SearchResult[]> {
	const q = cleanSourceQuery(query, "stackoverflow");
	const data = await fetchJson<{ items?: Array<{ title: string; link: string; score?: number; is_answered?: boolean; tags?: string[]; excerpt?: string }> }>(
		`https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(q)}&site=stackoverflow&pagesize=${count}`,
		signal,
	);
	return (data.items ?? []).map((it) => ({
		title: cleanRich(it.title),
		url: it.link,
		meta: [
			it.score != null ? `${it.score} points` : undefined,
			it.is_answered ? "answered" : "unanswered",
			it.tags?.length ? `tags: ${it.tags.slice(0, 4).join(", ")}` : undefined,
		].filter(Boolean).join(" · "),
		snippet: it.excerpt ? cleanRich(it.excerpt) : undefined,
	}));
}

const SOURCE_SEARCH: Record<KnownSource, (query: string, count: number, signal?: AbortSignal) => Promise<SearchResult[]>> = {
	hn: searchHn,
	wikipedia: searchWikipedia,
	stackoverflow: searchStackOverflow,
};

const SOURCE_LABEL: Record<KnownSource, string> = {
	hn: "Hacker News API",
	wikipedia: "Wikipedia API",
	stackoverflow: "StackExchange API",
};

// ── Page fetching ──────────────────────────────────────────────────────

async function fetchHnItem(id: string, signal?: AbortSignal): Promise<string> {
	const item = await fetchJson<Parameters<typeof renderHnItem>[0]>(
		`https://hn.algolia.com/api/v1/items/${id}`,
		signal,
	);
	return renderHnItem(item);
}

async function fetchViaW3m(
	url: string,
	exec: (command: string, args: string[], options?: { timeout?: number; signal?: AbortSignal }) => Promise<{ stdout: string }>,
	signal?: AbortSignal,
): Promise<string> {
	const res = await fetchWithTimeout(
		url,
		{ headers: { "User-Agent": USER_AGENT, "Accept-Language": "en-US,en;q=0.9" }, redirect: "follow" },
		30_000,
		signal,
	);
	if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
	const html = await res.text();
	if (!html.trim()) throw new Error("empty response body");

	// w3m needs a file (it renders stdin only with -T, but pi.exec has no stdin)
	const dir = mkdtempSync(join(tmpdir(), "web-fetch-"));
	const file = join(dir, "page.html");
	try {
		writeFileSync(file, html);
		const proc = await exec("w3m", ["-dump", "-T", "text/html", "-cols", "120", file], { timeout: 20_000, signal });
		const text = proc.stdout.trim();
		if (!text) throw new Error("w3m produced no text (JS-heavy or bot-blocked page)");
		return text;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function fetchViaJina(url: string, signal?: AbortSignal): Promise<string> {
	const res = await fetchWithTimeout(`https://r.jina.ai/${url}`, {}, 30_000, signal);
	if (!res.ok) throw new Error(`jina HTTP ${res.status}`);
	const text = (await res.text()).trim();
	if (!text) throw new Error("jina returned empty text");
	return text;
}

// ── Tool wiring ───────────────────────────────────────────────────────

export default function webSearchExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			"Search the web via Exa (keyless MCP endpoint) with DuckDuckGo fallback, or via the official APIs of Hacker News, Wikipedia, and Stack Overflow. Queries mentioning those sites are routed automatically; failures mean the backend was unreachable, not that no results exist.",
		promptSnippet: "Search the web (Exa with DuckDuckGo fallback) or dedicated HN/Wikipedia/StackExchange APIs, with automatic site detection",
		promptGuidelines: [
			'Use web_search for web research instead of ad-hoc curl to search engines. Pass source="hn"/"wikipedia"/"stackoverflow" for queries targeting those sites, or rely on the default auto detection.',
			"A web_search failure means the provider was unreachable or rate-limited — not that no results exist.",
		],
		parameters: SearchParams,
		async execute(_toolCallId, params, signal) {
			const query = params.query.trim();
			if (!query) throw new Error("web_search: empty query");
			const count = Math.min(Math.max(Math.trunc(params.count ?? DEFAULT_COUNT), 1), 20);

			// 1. Site-targeted search: explicit source, or auto-detected. Auto detection
			// runs both when source is omitted and when it is "auto".
			const source = params.source && params.source !== "auto" && params.source !== "web"
				? params.source
				: (params.source === undefined || params.source === "auto") ? detectSource(query) : undefined;
			if (source) {
				try {
					const results = await SOURCE_SEARCH[source](query, count, signal);
					if (results.length) {
						return {
							content: [{ type: "text", text: formatResults(SOURCE_LABEL[source], query, results) }],
							details: { backend: source, query, results: results.length },
						};
					}
				} catch (err) {
					if (signal?.aborted) throw err;
					// fall through to the general web chain; note it in the output below
				}
			}

			// 2. General web chain: Exa first, DDG fallback — each with one retry.
			const provider = params.provider ?? "auto";
			let results: SearchResult[] | undefined;
			let backend = "";
			if (provider === "auto" || provider === "exa") {
				results = await withRetry(() => exaSearch(query, count, signal), signal);
				if (results?.length) backend = "exa";
			}
			if (!results?.length && (provider === "auto" || provider === "ddg")) {
				results = await withRetry(() => ddgSearch(query, count, signal), signal);
				if (results?.length) backend = "ddg";
			}
			if (!results?.length) {
				const tried = source ? `${SOURCE_LABEL[source]}, then ` : "";
				throw new Error(
					`web_search: all providers failed for "${query}" (tried ${tried}${provider === "auto" ? "exa, ddg" : provider}) — network/rate limit, not evidence that no results exist`,
				);
			}
			return {
				content: [{ type: "text", text: formatResults(backend, query, results) }],
				details: { backend, query, results: results.length },
			};
		},
	});

	pi.registerTool({
		name: "web_fetch",
		label: "Web Fetch",
		description:
			"Fetch a web page and return its content as clean text. Renders HTML via w3m; Hacker News threads via the Algolia API; Jina Reader as fallback for JS-heavy or bot-blocked pages.",
		promptSnippet: "Fetch a URL and return the page content as clean text (w3m rendering, HN threads via API, Jina Reader fallback)",
		promptGuidelines: [
			"Use web_fetch to read the contents of a URL; a failure means the page could not be fetched or rendered, not that the page has no content.",
		],
		parameters: FetchParams,
		async execute(_toolCallId, params, signal) {
			const url = params.url.trim();
			if (!/^https?:\/\//i.test(url)) throw new Error(`web_fetch: only http(s) URLs are supported, got: ${url}`);
			const maxChars = Math.min(Math.max(Math.trunc(params.maxChars ?? DEFAULT_MAX_CHARS), 1_000), 100_000);

			const hnId = hnItemId(url);
			if (hnId) {
				const text = await fetchHnItem(hnId, signal);
				return { content: [{ type: "text", text: truncateText(text, maxChars) }], details: { url, renderer: "hn-api" } };
			}

			const errors: string[] = [];
			try {
				const text = await fetchViaW3m(url, pi.exec.bind(pi), signal);
				return { content: [{ type: "text", text: truncateText(text, maxChars) }], details: { url, renderer: "w3m" } };
			} catch (err) {
				if (signal?.aborted) throw err;
				errors.push(`w3m: ${err instanceof Error ? err.message : String(err)}`);
			}
			try {
				const text = await fetchViaJina(url, signal);
				return { content: [{ type: "text", text: truncateText(text, maxChars) }], details: { url, renderer: "jina" } };
			} catch (err) {
				if (signal?.aborted) throw err;
				errors.push(`jina: ${err instanceof Error ? err.message : String(err)}`);
			}
			throw new Error(`web_fetch: all renderers failed for ${url}\n  ${errors.join("\n  ")}`);
		},
	});
}
