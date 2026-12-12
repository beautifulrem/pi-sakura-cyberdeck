export function isAbortError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const err = error as { name?: unknown; code?: unknown };
	return err.name === "AbortError" || err.code === "ABORT_ERR";
}

export function createAbortError(signal?: AbortSignal): Error {
	if (signal?.reason instanceof Error) return signal.reason;
	const error = new Error("The operation was aborted");
	error.name = "AbortError";
	(error as Error & { code?: string }).code = "ABORT_ERR";
	return error;
}
