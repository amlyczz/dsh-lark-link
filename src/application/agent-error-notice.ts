// AgentErrorNotice: surface upstream quota / rate-limit failures (GH #19).
//
// dsh-agent-loop's kick() swallows the driver error, so a turn that dies in
// the provider call only reached `agent/error` → a warn line in web.out.log.
// When the provider returned 429 (weekly quota exhausted / rate limited) the
// Feishu side saw ZERO reply: the user could not tell a dead bridge from a
// dead model and had to read logs to find out. This module classifies those
// errors, formats a short Chinese notice, and rate-limits delivery per
// conversation so a permanently exhausted quota cannot flood the chat.
//
// Harness-agnostic: delivery is injected (`notify`), so it is unit-testable
// without DSH or Feishu.

export type AgentErrorKind = "quota" | "rate-limit";

export interface AgentErrorInfo {
	/** Error text as DSH surfaced it (usually "<status>: <upstream body>"). */
	text: string;
	/** Structured code carried by the error object, when present. */
	code?: string;
}

export interface AgentErrorVerdict {
	kind: AgentErrorKind;
	/** Upstream HTTP-ish status when the text/code carries one (429). */
	status?: number;
	/** Upstream error code (AccountQuotaExceeded, insufficient_quota, …). */
	code?: string;
	/** Reset moment as a display string ("2026-11-23 00:00:00" / "约 3 小时后"). */
	resetAt?: string;
}

/**
 * Image-input rejections own a different path: the adapter marks the
 * conversation and retries text-only, so they must never be reported as an
 * upstream limit (GH #19 shares the handler with that retry).
 */
const IMAGE_REJECTION =
	/does not support (?:\w+ )?(?:image|vision)|(?:image|vision|multimodal) (?:input|content) is not supported|unsupported (?:image|content)|cannot represent .*image|UNSUPPORTED_CONTENT|model .* does not support/i;

const QUOTA_HINT =
	/quota|额度|配额|余额|resource[_ ]?exhausted|insufficient[_ ]?quota|billing|充值|超限/i;

const RATE_LIMIT_HINT =
	/rate[_ ]?limit|rate-limit|too many requests|requests? per (?:second|minute|hour|day)|throttl|限流|频率|请求过于频繁/i;

/** Absolute reset timestamps: "reset at 2026-11-23 00:00:00 +0800 CST". */
const RESET_ABSOLUTE =
	/(?:reset(?:s|ting)?\s+(?:at|on)\s+|(?:重置时间|恢复时间|额度重置)\s*[:：]?\s*|将于\s*|(?:将|会)在\s*)([0-9]{4}[-/][0-9]{1,2}[-/][0-9]{1,2}(?:[ T][0-9]{1,2}:[0-9]{2}(?::[0-9]{2})?)?)/i;

/** Relative reset hints: "retry after 3 hours", "2 小时后重置". */
const RESET_RELATIVE_EN =
	/(?:retry|reset|available|try again|come back|cooldown)\D{0,24}?(?:after|in|of)\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/i;

const RESET_RELATIVE_ZH = /(\d+(?:\.\d+)?)\s*(秒|分钟|分|小时|天)\s*(?:后|之后|以后)/;

const UNIT_ZH: Record<string, string> = {
	s: "秒",
	秒: "秒",
	m: "分钟",
	分: "分钟",
	分钟: "分钟",
	h: "小时",
	小时: "小时",
	d: "天",
	天: "天",
};

function unitKey(raw: string): string {
	const k = raw.toLowerCase();
	if (k.startsWith("sec") || k === "s") return "s";
	if (k.startsWith("min") || k === "m") return "m";
	if (k.startsWith("hour") || k === "hr" || k === "h") return "h";
	if (k.startsWith("day") || k === "d") return "d";
	return "s";
}

function extractResetAt(text: string): string | undefined {
	const abs = RESET_ABSOLUTE.exec(text);
	if (abs) return abs[1];

	const relEn = RESET_RELATIVE_EN.exec(text);
	if (relEn) {
		const n = relEn[1];
		const unit = UNIT_ZH[unitKey(relEn[2] ?? "")] ?? "";
		return `约 ${n} ${unit}后`;
	}

	const relZh = RESET_RELATIVE_ZH.exec(text);
	if (relZh) return `约 ${relZh[1]} ${UNIT_ZH[relZh[2] ?? ""] ?? ""}后`;

	return undefined;
}

/** Upstream code: the structured one, else the JSON/text token when obvious. */
function extractCode(explicit: string | undefined, text: string): string | undefined {
	if (explicit && /[A-Za-z]/.test(explicit)) return explicit;
	const quoted = /"code"\s*:\s*"([^"]{1,80})"/.exec(text);
	if (quoted?.[1]) return quoted[1];
	const token =
		/\b(AccountQuotaExceeded|insufficient_quota|quota_exceeded|RESOURCE_EXHAUSTED|rate_limit_exceeded|RateLimitExceeded|TooManyRequests)\b/i.exec(
			text,
		);
	return token?.[1];
}

function extractStatus(explicit: string | undefined, text: string): number | undefined {
	if (explicit && /^\d{3}$/.test(explicit.trim())) return Number(explicit.trim());
	const m = /\b(429)\b/.exec(text);
	return m ? Number(m[1]) : undefined;
}

/**
 * Classify one `agent/error` payload. Returns undefined for anything that is
 * not an upstream quota/rate-limit failure (those keep their existing paths:
 * image degradation, silent-turn recovery, …).
 */
export function classifyAgentError(info: AgentErrorInfo): AgentErrorVerdict | undefined {
	const text = info.text ?? "";
	const code = info.code?.trim() || undefined;
	const hay = `${code ?? ""} ${text}`;

	// Checked FIRST: an image rejection may also mention a provider/model and
	// would otherwise be misread as an upstream limit.
	if (IMAGE_REJECTION.test(hay)) return undefined;

	const status = extractStatus(code, text);
	const quotaish = QUOTA_HINT.test(hay);
	const limited = RATE_LIMIT_HINT.test(hay) || status === 429;
	if (!quotaish && !limited) return undefined;

	const kind: AgentErrorKind = quotaish ? "quota" : "rate-limit";
	return {
		kind,
		status,
		code: extractCode(code, text),
		resetAt: extractResetAt(text),
	};
}

/** The exact text the Feishu user receives. */
export function formatAgentErrorNotice(verdict: AgentErrorVerdict): string {
	const head = verdict.kind === "quota" ? "⚠️ 模型额度已耗尽" : "⚠️ 模型侧限流";
	const detail = [
		verdict.status !== undefined ? `上游 ${verdict.status}` : undefined,
		verdict.code,
	]
		.filter(Boolean)
		.join(" · ");

	const lines = [detail ? `${head}（${detail}）。` : `${head}。`];
	if (verdict.resetAt) lines.push(`重置时间：${verdict.resetAt}。`);
	lines.push(
		verdict.kind === "quota"
			? "请稍后再试，或让管理员切换模型 / 套餐。"
			: "请稍等片刻再发一条消息重试。",
	);
	return lines.join("\n");
}

export type AgentErrorNoticeOutcome = "notified" | "duplicate" | "ignored";

export interface AgentErrorNotifierDeps {
	/** Deliver one notice to the conversation's chat (outbox / direct send). */
	notify(key: string, text: string): void | Promise<void>;
	/** Minimum gap between two notices for one conversation (default 10 min). */
	cooldownMs?: number;
	logger?: { info(msg: string): void; warn(msg: string): void };
	now?: () => number;
}

export interface AgentErrorNotifier {
	/**
	 * Classify + (cooldown) + deliver. `duplicate` means the window already
	 * carried a notice for this conversation; `ignored` means the error is not
	 * an upstream quota/limit failure.
	 */
	handle(key: string, info: AgentErrorInfo): AgentErrorNoticeOutcome;
	/** Claim the window for `key` — used by other notice paths (silent turn). */
	mark(key: string): void;
	/** True when ANY notice for `key` was delivered within `windowMs`. */
	notifiedWithin(key: string, windowMs?: number): boolean;
	/** Forget the window for one conversation, or all of them. */
	clear(key?: string): void;
}

export function createAgentErrorNotifier(
	deps: AgentErrorNotifierDeps,
): AgentErrorNotifier {
	const now = deps.now ?? Date.now;
	const cooldownMs = deps.cooldownMs ?? 10 * 60_000;
	const lastNoticeAt = new Map<string, number>();

	const mark = (key: string): void => {
		lastNoticeAt.set(key, now());
	};

	return {
		handle(key, info) {
			const verdict = classifyAgentError(info);
			if (!verdict) return "ignored";

			const last = lastNoticeAt.get(key);
			if (last !== undefined && now() - last < cooldownMs) return "duplicate";

			const text = formatAgentErrorNotice(verdict);
			// Claim BEFORE delivering: a throwing/rejecting channel must not
			// re-open the window and re-notify on every retry of the same turn.
			mark(key);
			try {
				const pending = deps.notify(key, text) as
					| Promise<void>
					| void
					| undefined;
				if (pending && typeof pending.catch === "function") {
					void pending.catch((err: unknown) => {
						deps.logger?.warn(
							`agent error notice delivery failed for ${key}: ${
								err instanceof Error ? err.message : String(err)
							}`,
						);
					});
				}
			} catch (err) {
				deps.logger?.warn(
					`agent error notice delivery failed for ${key}: ${
						err instanceof Error ? err.message : String(err)
					}`,
				);
			}
			deps.logger?.info(
				`surfaced upstream ${verdict.kind} error to ${key} (cooldown ${cooldownMs}ms)`,
			);
			return "notified";
		},
		mark,
		notifiedWithin(key, windowMs = cooldownMs) {
			const last = lastNoticeAt.get(key);
			return last !== undefined && now() - last < windowMs;
		},
		clear(key) {
			if (key) lastNoticeAt.delete(key);
			else lastNoticeAt.clear();
		},
	};
}
