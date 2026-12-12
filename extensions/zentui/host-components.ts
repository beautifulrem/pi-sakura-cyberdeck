import * as pi from "@earendil-works/pi-coding-agent";

type Cleanup = () => void;

/**
 * Pi has public renderers for a tool's content, but no outer-frame hook.
 * Resolve individual components at install time so an absent export cannot
 * prevent the entire extension (including unrelated public APIs) from loading.
 */
export function componentPrototype(name: string): object | undefined {
	const component = (pi as Record<string, unknown>)[name];
	if (typeof component !== "function") return undefined;
	const prototype = component.prototype;
	return prototype && typeof prototype.render === "function" ? prototype : undefined;
}

/** Restore all hooks even if one disposer fails. Paired hooks also roll back on install failure. */
export function installComponents(
	installers: readonly (() => Cleanup)[],
	mode: "independent" | "paired" = "independent",
): Cleanup {
	const cleanups: Cleanup[] = [];
	const dispose = () => {
		const errors: unknown[] = [];
		while (cleanups.length) {
			try {
				cleanups.pop()!();
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length) throw errors[0];
	};
	for (const install of installers) {
		try {
			cleanups.push(install());
		} catch (error) {
			if (mode === "independent") continue;
			dispose();
			throw error;
		}
	}
	return dispose;
}
