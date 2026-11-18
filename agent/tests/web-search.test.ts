/**
 * Tests for the web-search extension's pure core (extensions/web-search/core.ts).
 *
 *   node --import ~/.local/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib/jiti-register.mjs \
 *     agent/tests/web-search.test.ts
 */

import assert from "node:assert/strict";
import {
	cleanRich,
	cleanSourceQuery,
	decodeDdgUrl,
	decodeEntities,
	detectSource,
	exaResultsFrom,
	formatResults,
	hnItemId,
	parseDdgHtml,
	parseExaResponse,
	parseExaResultBlock,
	renderHnItem,
	stripSiteOperator,
	truncateText,
} from "../extensions/web-search/core.ts";

// ── decodeEntities / cleanRich ─────────────────────────────────────────
assert.equal(decodeEntities("a &amp; b &#39; &#x27; c"), "a & b ' ' c");
assert.equal(decodeEntities("plain &notanentity; &amp"), "plain &notanentity; &amp");
assert.equal(cleanRich("<b>Hello</b>  <span class='searchmatch'>world</span>&nbsp;!"), "Hello world !");
assert.equal(cleanRich("multi\n  space\t\ttext"), "multi space text");

// ── parseExaResponse: SSE and plain JSON-RPC bodies ────────────────────
{
	const sse = [
		"event: message",
		'data: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"first"},{"type":"text","text":"second"}]}}',
		"",
		"event: ping",
		"data: [DONE]",
		"",
	].join("\n");
	assert.deepEqual(parseExaResponse(sse), ["first", "second"]);

	const json = '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"solo"}]}}';
	assert.deepEqual(parseExaResponse(json), ["solo"]);

	assert.deepEqual(parseExaResponse("garbage\r\ndata: not json\ndata: {\"jsonrpc\": \"2.0\"}"), []);

	// JSON-looking body that is not valid JSON falls back to SSE parsing
	assert.deepEqual(parseExaResponse("{nope\ndata: {\"jsonrpc\":\"2.0\",\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"x\"}]}}"), ["x"]);
}

// ── parseExaResultBlock / exaResultsFrom ───────────────────────────────
{
	const block = [
		"Title: Intro to C2 JIT Compiler, Part 0",
		"URL: https://eme64.github.io/blog/2024/12/24/Intro-to-C2-Part00.html",
		"Published: 2024-12-24T00:00:00.000Z",
		"Author: Emanuel Peter",
		"Highlights:",
		"# Intro",
		"Parsing Java bytecode into IR (sea-of-nodes).",
	].join("\n");
	const r = parseExaResultBlock(block)!;
	assert.equal(r.title, "Intro to C2 JIT Compiler, Part 0");
	assert.equal(r.url, "https://eme64.github.io/blog/2024/12/24/Intro-to-C2-Part00.html");
	assert.equal(r.meta, "2024-12-24 · Emanuel Peter");
	assert.equal(r.snippet, "# Intro Parsing Java bytecode into IR (sea-of-nodes).");

	assert.equal(parseExaResultBlock("no fields here"), undefined);
	assert.equal(parseExaResultBlock("Title: only title"), undefined);

	// "N/A" fields are dropped from meta
	const na = parseExaResultBlock("Title: T\nURL: https://x.y\nPublished: N/A\nAuthor: N/A\nHighlights:\nbody")!;
	assert.equal(na.meta, undefined);
	assert.equal(na.snippet, "body");

	// multiple results concatenated in ONE text block (what mcp.exa.ai returns) are split on "Title:" starts
	const concatenated = exaResultsFrom(
		'data: {"jsonrpc":"2.0","result":{"content":[{"type":"text","text":"Title: A\\nURL: https://a.b\\nHighlights:\\nfirst\\n\\nTitle: B\\nURL: https://c.d\\nHighlights:\\nsecond"}]}}',
	);
	assert.equal(concatenated.length, 2);
	assert.equal(concatenated[0].url, "https://a.b");
	assert.equal(concatenated[1].title, "B");
	assert.equal(concatenated[1].snippet, "second");

	// unparsable blocks pass through as raw results rather than being dropped
	const results = exaResultsFrom('data: {"jsonrpc":"2.0","result":{"content":[{"type":"text","text":"Title: A\\nURL: https://a.b"},{"type":"text","text":"raw block"}]}}');
	assert.equal(results.length, 2);
	assert.equal(results[0].url, "https://a.b");
	assert.equal(results[1].title, "raw block");
	assert.equal(results[1].url, "");
}

// ── parseDdgHtml / decodeDdgUrl ────────────────────────────────────────
{
	const page = [
		'<div class="result">',
		'<h2><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fv8.dev%2Fdocs%2Fturbofan&amp;rut=x">TurboFan &middot; V8</a></h2>',
		'<a class="result__snippet" href="#">TurboFan is one of V8&#39;s <b>optimizing</b> compilers</a>',
		'<h2><a class="result__a" href="https://direct.example.com">Direct link</a></h2>',
		"</div>",
	].join("");
	const results = parseDdgHtml(page, 10);
	assert.equal(results.length, 2);
	assert.equal(results[0].title, "TurboFan · V8");
	assert.equal(results[0].url, "https://v8.dev/docs/turbofan");
	assert.equal(results[0].snippet, "TurboFan is one of V8's optimizing compilers");
	assert.equal(results[1].url, "https://direct.example.com");

	// count is respected
	assert.equal(parseDdgHtml(page, 1).length, 1);
	assert.equal(decodeDdgUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.b%2Fc"), "https://a.b/c");
	assert.equal(parseDdgHtml("<p>no results</p>", 5).length, 0);
}

// ── detectSource / stripSiteOperator ───────────────────────────────────
assert.equal(detectSource("V8 TurboFan internals"), undefined);
assert.equal(detectSource("gc escape analysis"), undefined);
assert.equal(detectSource("hacker news thread about JITs"), "hn");
assert.equal(detectSource("site:news.ycombinator.com sea of nodes"), "hn");
assert.equal(detectSource("wikipedia article on SSA form"), "wikipedia");
assert.equal(detectSource("site:en.wikipedia.org TurboFan"), "wikipedia");
assert.equal(detectSource("stack overflow question on goroutine leaks"), "stackoverflow");
assert.equal(detectSource("site:stackoverflow.com go escape analysis"), "stackoverflow");
assert.equal(stripSiteOperator("site:news.ycombinator.com sea of nodes"), "sea of nodes");
assert.equal(stripSiteOperator("site:en.wikipedia.org TurboFan"), "TurboFan");
assert.equal(stripSiteOperator("no operator"), "no operator");
assert.equal(cleanSourceQuery("wikipedia sea of nodes", "wikipedia"), "sea of nodes");
assert.equal(cleanSourceQuery("hacker news thread on JITs", "hn"), "thread on JITs");
assert.equal(cleanSourceQuery("site:stackoverflow.com go escape analysis", "stackoverflow"), "go escape analysis");
assert.equal(cleanSourceQuery("stack overflow Python GIL", "stackoverflow"), "Python GIL");
assert.equal(cleanSourceQuery("plain query", "wikipedia"), "plain query");

// ── hnItemId ───────────────────────────────────────────────────────────
assert.equal(hnItemId("https://news.ycombinator.com/item?id=41827391"), "41827391");
assert.equal(hnItemId("https://news.ycombinator.com/item?id=41827391&utm=x"), "41827391");
assert.equal(hnItemId("https://example.com/item?id=123"), undefined);
assert.equal(hnItemId("https://news.ycombinator.com/from?site=example.com"), undefined);

// ── renderHnItem ───────────────────────────────────────────────────────
{
	const thread = {
		title: "Show HN: Pi",
		url: "https://example.com/pi",
		author: "badprinter",
		points: 42,
		text: "<p>A coding agent.</p>",
		children: [
			{ author: "alice", text: "Great <b>tool</b>!", children: [{ author: "bob", text: "Reply" }] },
			{ author: "carol", text: "Nice" },
			{ author: "dave" }, // no text — not counted
		],
	};
	const text = renderHnItem(thread, 40);
	assert.ok(text.startsWith("Show HN: Pi  (42 points, by badprinter)"));
	assert.ok(text.includes("Link: https://example.com/pi"));
	assert.ok(text.includes("A coding agent."));
	assert.ok(text.includes("[alice] Great tool!"));
	assert.ok(text.includes("  [bob] Reply"), "nested comment is depth-prefixed");
	assert.ok(text.includes("[carol] Nice"));
	assert.ok(!text.includes("more comments omitted"));

	// Algolia returns null (not undefined) points/urls for dead or link-less stories
	const dead = renderHnItem({ title: null, url: null, author: "hwc", points: null, children: [{ author: "x", text: "hi" }] }, 40);
	assert.ok(dead.startsWith("(untitled)"), "null title → (untitled)");
	assert.ok(!dead.includes("null"), "null points/url must not leak into output");
	assert.ok(!dead.includes("Link:"));

	// comment cap: 3 comments, cap at 2 → trailer reports the rest
	const capped = renderHnItem(thread, 2);
	assert.ok(capped.includes("(1 more comments omitted)"));
	assert.ok(!capped.includes("Nice"));
}

// ── formatResults / truncateText ───────────────────────────────────────
{
	const empty = formatResults("exa", "query", []);
	assert.ok(empty.includes("not proof that no results exist"));

	const out = formatResults("exa", "v8 blog", [
		{ title: "TurboFan", url: "https://v8.dev", meta: "2024-01-01 · author", snippet: "Sea of nodes" },
		{ title: "No URL result" },
	]);
	assert.ok(out.includes('[web_search via exa] "v8 blog"'));
	assert.ok(out.includes("  1. TurboFan"));
	assert.ok(out.includes("     URL: https://v8.dev"));
	assert.ok(out.includes("     2024-01-01 · author"));
	assert.ok(out.includes("     Sea of nodes"));
	assert.ok(out.includes("  2. No URL result"));
	assert.ok(!out.includes("URL: undefined"));

	const t = truncateText("x".repeat(30), 10);
	assert.ok(t.startsWith("xxxxxxxxxx"));
	assert.ok(t.includes("[truncated]"));
	assert.equal(truncateText("short", 100), "short");
}

console.log("web-search: all tests passed");
