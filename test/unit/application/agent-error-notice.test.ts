// GH #19: upstream quota / rate-limit (429) failures must reach the Feishu
// user instead of dying in the log. These tests pin the classifier (what
// counts as quota vs rate-limit vs something else), the notice text, and the
// per-conversation cooldown that keeps a permanently exhausted quota from
// flooding the chat.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	classifyAgentError,
	formatAgentErrorNotice,
	createAgentErrorNotifier,
} from "../../../src/application/agent-error-notice.ts";

// The exact upstream text from the incident (火山方舟 Agent Plan, GH #19).
const VOLC_QUOTA =
	'429: {"code":"AccountQuotaExceeded","message":"You have exceeded the weekly usage quota. It will reset at 2026-11-23 00:00:00 +0800 CST. Please upgrade your plan or wait for the reset."}';

test("classify: 429 AccountQuotaExceeded → quota + upstream code + reset time", () => {
	const v = classifyAgentError({ text: VOLC_QUOTA });
	assert.ok(v, "must classify the incident error");
	assert.equal(v!.kind, "quota");
	assert.equal(v!.status, 429);
	assert.equal(v!.code, "AccountQuotaExceeded");
	assert.equal(v!.resetAt, "2026-11-23 00:00:00");
});

test("classify: OpenAI insufficient_quota → quota", () => {
	const v = classifyAgentError({
		text:
			'429: {"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}}',
	});
	assert.ok(v);
	assert.equal(v!.kind, "quota");
	assert.equal(v!.code, "insufficient_quota");
	assert.equal(v!.resetAt, undefined, "no reset time quoted → no fabricated one");
});

test("classify: quota without any reset hint still classifies", () => {
	const v = classifyAgentError({ text: "模型额度已用完，请充值后重试" });
	assert.ok(v);
	assert.equal(v!.kind, "quota");
});

test("classify: plain 429 / rate limit → rate-limit, not quota", () => {
	const cases: Array<[string, number | undefined]> = [
		["429: Too Many Requests", 429],
		["rate limit exceeded for model deepseek-v4-flash", undefined],
		['Error: 429 {"message":"Rate limit reached for requests"}', 429],
	];
	for (const [text, status] of cases) {
		const v = classifyAgentError({ text });
		assert.ok(v, `must classify: ${text}`);
		assert.equal(v!.kind, "rate-limit", `kind for: ${text}`);
		assert.equal(v!.status, status, `status for: ${text}`);
	}
});

test("classify: structured code alone (no 429 in text) still classifies", () => {
	const v = classifyAgentError({ text: "request failed", code: "429" });
	assert.ok(v);
	assert.equal(v!.kind, "rate-limit");
	assert.equal(v!.status, 429);

	const q = classifyAgentError({ text: "request failed", code: "AccountQuotaExceeded" });
	assert.ok(q);
	assert.equal(q!.kind, "quota");
	assert.equal(q!.code, "AccountQuotaExceeded");
});

test("classify: relative reset hints become readable text", () => {
	const en = classifyAgentError({ text: "429 rate limit, please retry after 3 hours" });
	assert.ok(en);
	assert.match(String(en!.resetAt), /3/);

	const zh = classifyAgentError({ text: "额度不足，将于 2 小时后重置" });
	assert.ok(zh);
	assert.match(String(zh!.resetAt), /2/);
});

test("classify: image-input rejections and unrelated errors are NOT quota/limit", () => {
	for (const text of [
		'The DeepSeek chat-completions adapter does not support image content.',
		'pi-ai model "glm-5.3" does not support image input',
		"ECONNREFUSED 127.0.0.1:443",
		"tool 'read_image' failed: ENOENT",
		"no provider/model configured for session",
	]) {
		assert.equal(classifyAgentError({ text }), undefined, `must ignore: ${text}`);
	}
});

test("format: quota notice carries reset time and a next step", () => {
	const text = formatAgentErrorNotice(classifyAgentError({ text: VOLC_QUOTA })!);
	assert.match(text, /额度/);
	assert.match(text, /429/);
	assert.match(text, /AccountQuotaExceeded/);
	assert.match(text, /2026-11-23 00:00:00/);
	assert.match(text, /切换|稍后/, "tells the user what to do next");
});

test("format: rate-limit notice asks for a retry and never claims a reset", () => {
	const text = formatAgentErrorNotice(classifyAgentError({ text: "429: Too Many Requests" })!);
	assert.match(text, /限流/);
	assert.doesNotMatch(text, /重置时间/);
});

test("notifier: delivers one notice per cooldown window, then again after it", () => {
	let t = 1_000;
	const sent: Array<{ key: string; text: string }> = [];
	const n = createAgentErrorNotifier({
		notify: (key, text) => {
			sent.push({ key, text });
		},
		cooldownMs: 10 * 60_000,
		now: () => t,
	});

	assert.equal(n.handle("dm:ou_a", { text: VOLC_QUOTA }), "notified");
	assert.equal(sent.length, 1);
	assert.equal(sent[0]!.key, "dm:ou_a");
	assert.match(sent[0]!.text, /额度/);

	t += 60_000;
	assert.equal(n.handle("dm:ou_a", { text: VOLC_QUOTA }), "duplicate");
	assert.equal(sent.length, 1, "same conversation is not spammed inside the window");

	// A different conversation has its own window.
	assert.equal(n.handle("dm:ou_b", { text: VOLC_QUOTA }), "notified");
	assert.equal(sent.length, 2);

	t += 10 * 60_000;
	assert.equal(n.handle("dm:ou_a", { text: VOLC_QUOTA }), "notified");
	assert.equal(sent.length, 3);
});

test("notifier: ignores unrelated errors and never touches the channel", () => {
	const sent: string[] = [];
	const n = createAgentErrorNotifier({
		notify: (_key, text) => {
			sent.push(text);
		},
	});
	assert.equal(n.handle("dm:ou_a", { text: "does not support image input" }), "ignored");
	assert.equal(n.handle("dm:ou_a", { text: "ECONNRESET" }), "ignored");
	assert.equal(sent.length, 0);
});

test("notifier: notifiedWithin marks the quiet window used by the generic silent-turn notice", () => {
	let t = 0;
	const n = createAgentErrorNotifier({ notify: () => {}, cooldownMs: 600_000, now: () => t });
	assert.equal(n.notifiedWithin("dm:ou_a"), false);
	n.handle("dm:ou_a", { text: VOLC_QUOTA });
	assert.equal(n.notifiedWithin("dm:ou_a"), true);
	assert.equal(n.notifiedWithin("dm:ou_a", 500), true, "inside a custom window");
	t += 600_000;
	assert.equal(n.notifiedWithin("dm:ou_a"), false, "window elapsed");
	// mark() lets another notice path (generic silent-turn) claim the window.
	n.mark("dm:ou_b");
	assert.equal(n.notifiedWithin("dm:ou_b"), true);
	// clear() forgets everything (key-scoped and global).
	n.clear("dm:ou_a");
	assert.equal(n.notifiedWithin("dm:ou_a"), false);
	n.mark("dm:ou_a");
	n.clear();
	assert.equal(n.notifiedWithin("dm:ou_a"), false);
});

test("notifier: a throwing / rejecting channel never breaks the agent error path", async () => {
	const n = createAgentErrorNotifier({
		notify: () => {
			throw new Error("feishu down");
		},
	});
	assert.doesNotThrow(() => n.handle("dm:ou_a", { text: VOLC_QUOTA }));

	const rejecting = createAgentErrorNotifier({
		notify: async () => {
			throw new Error("feishu down");
		},
	});
	assert.doesNotThrow(() => rejecting.handle("dm:ou_a", { text: VOLC_QUOTA }));
	await new Promise((r) => setTimeout(r, 5)); // let the rejected promise settle
});
