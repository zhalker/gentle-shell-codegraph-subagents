/** How one automatic `codegraph` run failed. */
export type RunFailure = "timeout" | "spawn" | "exit";

/** The bounded result of one `codegraph` run: `stderr` is only kept (and capped) when the run failed. */
export interface RunOutcome {
	ok: boolean;
	failure?: RunFailure;
	stderr: string;
}

/** How many characters of a sanitized reason are kept before it is cut with an ASCII `...`. */
const REASON_MAX_CHARS = 160;

/** Removes ANSI escape sequences and the control characters a CLI can leave in captured stderr; line breaks survive. */
function stripEscapesAndControl(text: string): string {
	return text
		// CSI sequences (color, cursor movement): ESC [ ... final byte.
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		// OSC sequences (e.g. a terminal title): ESC ] ... BEL, ST (ESC \) or end of input when unterminated.
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, "")
		// Any other escape byte.
		.replace(/\x1b/g, "")
		// Tabs keep words apart; other control characters carry no meaning here, and \r/\n split the lines below.
		.replace(/\t/g, " ")
		.replace(/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

/**
 * A short, sanitized reason from a failed `codegraph` run's stderr, or undefined when nothing usable remains.
 * It strips ANSI/control characters, prefers the remainder after the CLI's own `Failed to index/sync/init:` line,
 * otherwise the last non-empty line, then strips leading/trailing decoration and collapses inner whitespace.
 */
export function cliFailureReason(stderr: string): string | undefined {
	const lines = stripEscapesAndControl(stderr)
		.split(/\r\n|\n|\r/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (lines.length === 0) return undefined;
	// The CLI's own `✗ Failed to index:` prefix is not repeated: keep only what follows it.
	let message: string | undefined;
	for (const line of lines) {
		const match = /failed to (?:index|sync|init):\s*(.+)$/i.exec(line);
		if (match) { message = match[1]; break; }
	}
	message ??= lines[lines.length - 1];
	message = message
		.replace(/^[\s\p{S}\p{P}]+/u, "")
		.replace(/[\s\p{S}\p{P}]+$/u, "")
		.replace(/\s+/g, " ")
		.trim();
	if (message.length === 0) return undefined;
	return message.length > REASON_MAX_CHARS ? `${message.slice(0, REASON_MAX_CHARS)}...` : message;
}

/** A human-readable description of a failed run, or undefined when the generic warning should stand. */
export function describeRunFailure(outcome: RunOutcome): string | undefined {
	if (outcome.ok) return undefined;
	switch (outcome.failure) {
		case "timeout": return "timed out";
		case "spawn": return "could not start codegraph";
		case "exit": return cliFailureReason(outcome.stderr);
		default: return undefined;
	}
}

/**
 * The warning shown when an automatic index run fails: the operation, the project, and the sanitized reason when the
 * run left one. Without a usable reason the message is exactly the generic one the package has always shown.
 */
export function failureWarning(operation: string, cwd: string, outcome?: RunOutcome): string {
	const detail = outcome !== undefined ? describeRunFailure(outcome) : undefined;
	return `codegraph ${operation} failed in ${cwd}${detail !== undefined ? `: ${detail}` : ""}`;
}
