import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXT_ROOT = join(ROOT, "extensions");
const TS_LIB = join(ROOT, ".dev", "node_modules", "typescript", "lib", "typescript.js");

function listTsFiles(dir: string): string[] {
	const results: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) results.push(...listTsFiles(full));
		else if (entry.endsWith(".ts")) results.push(full);
	}
	return results.sort();
}

async function loadTypeScript() {
	if (!existsSync(TS_LIB)) return undefined;
	const mod = await import(pathToFileURL(TS_LIB).href);
	return mod.default ?? mod;
}

type TsModule = NonNullable<Awaited<ReturnType<typeof loadTypeScript>>>;

type TsNode = {
	kind: number;
	flags?: number;
	parent?: TsNode;
	expression?: TsNode;
	argumentExpression?: TsNode;
	arguments?: readonly TsNode[];
	operand?: TsNode;
	operator?: number;
	name?: TsNode & { text?: string; getText?: (sf: unknown) => string };
	text?: string;
	left?: TsNode;
	right?: TsNode;
	operatorToken?: { kind: number };
	questionDotToken?: TsNode;
	initializer?: TsNode;
	variableDeclaration?: TsNode;
	statements?: readonly TsNode[];
	elements?: readonly TsNode[];
	properties?: readonly TsNode[];
	declarations?: readonly TsNode[];
	declarationList?: TsNode;
	importClause?: TsNode;
	namedBindings?: TsNode;
	isTypeOnly?: boolean;
	caseBlock?: TsNode;
	clauses?: readonly TsNode[];
	condition?: TsNode;
	whenTrue?: TsNode;
	whenFalse?: TsNode;
	thenStatement?: TsNode;
	elseStatement?: TsNode;
	tryBlock?: TsNode;
	catchClause?: TsNode;
	finallyBlock?: TsNode;
	statement?: TsNode;
	block?: TsNode;
	label?: TsNode;
	tag?: TsNode;
	template?: TsNode;
	templateSpans?: readonly { expression?: TsNode }[];
	getStart: (sf: unknown) => number;
};

type EvalOutcome = "unrefed" | "leaked" | "continue";

type TimerBinding = {
	targetKey: string;
	container: TsNode;
	stmtIndex: number;
	/** VariableStatement: next declarator index (`declIndex + 1`). ExpressionStatement: `-1`. */
	startDeclIndex: number;
};

const TIMER_NAMES = new Set(["setTimeout", "setInterval", "setImmediate"]);

const REFLECTIVE_MUTATORS = new Set([
	"Object.assign",
	"Object.defineProperty",
	"Object.defineProperties",
	"Reflect.set",
	"Reflect.deleteProperty",
]);

function isFunctionScopeBoundary(node: TsNode, ts: TsModule): boolean {
	return (
		ts.isFunctionDeclaration(node) ||
		ts.isFunctionExpression(node) ||
		ts.isArrowFunction(node) ||
		ts.isMethodDeclaration(node) ||
		ts.isGetAccessorDeclaration(node) ||
		ts.isSetAccessorDeclaration(node) ||
		ts.isConstructorDeclaration(node) ||
		ts.isClassStaticBlockDeclaration(node) ||
		ts.isClassDeclaration(node) ||
		ts.isClassExpression(node)
	);
}

function isFunctionLikeForCc(node: TsNode, ts: TsModule): boolean {
	return (
		ts.isFunctionDeclaration(node) ||
		ts.isFunctionExpression(node) ||
		ts.isArrowFunction(node) ||
		ts.isMethodDeclaration(node) ||
		ts.isGetAccessorDeclaration(node) ||
		ts.isSetAccessorDeclaration(node) ||
		ts.isConstructorDeclaration(node) ||
		ts.isClassStaticBlockDeclaration(node)
	);
}

function isTransparentWrapper(node: TsNode, ts: TsModule): boolean {
	return (
		ts.isParenthesizedExpression(node) ||
		ts.isNonNullExpression(node) ||
		ts.isAsExpression(node) ||
		ts.isSatisfiesExpression(node) ||
		ts.isTypeAssertionExpression(node) ||
		ts.isExpressionWithTypeArguments(node)
	);
}

function unwrapExpression(node: TsNode, ts: TsModule): TsNode {
	let cur = node;
	while (isTransparentWrapper(cur, ts) && cur.expression) {
		cur = cur.expression;
	}
	return cur;
}

function liftThroughWrappers(node: TsNode, ts: TsModule): TsNode {
	let cur = node;
	while (cur.parent && isTransparentWrapper(cur.parent, ts) && cur.parent.expression === cur) {
		cur = cur.parent;
	}
	return cur;
}

function unwrapCalleeExpression(node: TsNode, ts: TsModule): TsNode {
	let cur = unwrapExpression(node, ts);
	while (
		ts.isBinaryExpression(cur) &&
		cur.operatorToken?.kind === ts.SyntaxKind.CommaToken &&
		cur.right
	) {
		cur = unwrapExpression(cur.right, ts);
	}
	return cur;
}

function isDeferredFunctionBody(node: TsNode, ts: TsModule): boolean {
	if (
		ts.isFunctionDeclaration(node) ||
		ts.isMethodDeclaration(node) ||
		ts.isGetAccessorDeclaration(node) ||
		ts.isSetAccessorDeclaration(node) ||
		ts.isConstructorDeclaration(node)
	) {
		return true;
	}
	if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
		const lifted = liftThroughWrappers(node, ts);
		const parent = lifted.parent;
		if (parent && ts.isCallExpression(parent) && parent.expression === lifted) {
			return false; // IIFE executes immediately
		}
		return true;
	}
	return false;
}

function getStaticPropertyKey(node: TsNode | undefined, ts: TsModule): string | undefined {
	if (!node) return undefined;
	const cur = unwrapExpression(node, ts);
	if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) {
		return cur.text ?? "";
	}
	if (ts.isNumericLiteral(cur)) {
		return cur.text ?? "";
	}
	if (ts.isBigIntLiteral(cur) && cur.text) {
		try {
			return BigInt(cur.text.slice(0, -1).replace(/_/g, "")).toString();
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function escapeTargetSegment(segment: string): string {
	return segment.replace(/\\/g, "\\\\").replace(/\./g, "\\.").replace(/\0/g, "\\0");
}

function canonicalTarget(
	expr: TsNode | undefined,
	ts: TsModule,
	allowOptionalChain = true,
): string | undefined {
	if (!expr) return undefined;
	const cur = unwrapExpression(expr, ts);
	if (ts.isIdentifier(cur)) {
		return cur.text ? escapeTargetSegment(cur.text) : undefined;
	}
	if (cur.kind === ts.SyntaxKind.ThisKeyword) {
		return "this";
	}
	if (ts.isPropertyAccessExpression(cur)) {
		if (!allowOptionalChain && cur.questionDotToken) return undefined;
		const base = canonicalTarget(cur.expression, ts, allowOptionalChain);
		if (base === undefined || !cur.name) return undefined;
		if (ts.isPrivateIdentifier(cur.name) && cur.name.text) {
			return `${base}.\0${escapeTargetSegment(cur.name.text)}`;
		}
		if (ts.isIdentifier(cur.name) && cur.name.text) {
			return `${base}.${escapeTargetSegment(cur.name.text)}`;
		}
		return undefined;
	}
	if (ts.isElementAccessExpression(cur)) {
		if (!allowOptionalChain && cur.questionDotToken) return undefined;
		const base = canonicalTarget(cur.expression, ts, allowOptionalChain);
		const key = getStaticPropertyKey(cur.argumentExpression, ts);
		if (base === undefined || key === undefined) return undefined;
		return `${base}.${escapeTargetSegment(key)}`;
	}
	return undefined;
}

function longestCanonicalChainPrefix(expr: TsNode | undefined, ts: TsModule): string | undefined {
	let cur = expr ? unwrapExpression(expr, ts) : undefined;
	while (cur) {
		const key = canonicalTarget(cur, ts, true);
		if (key !== undefined) return key;
		if ((ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) && cur.expression) {
			cur = unwrapExpression(cur.expression, ts);
			continue;
		}
		return undefined;
	}
	return undefined;
}

function rootIdentifier(targetKey: string): string | null {
	if (!targetKey) return null;
	const dot = targetKey.indexOf(".");
	const root = dot < 0 ? targetKey : targetKey.slice(0, dot);
	return root === "this" ? null : root;
}

function targetMatchesOrPrefixes(lhsKey: string, targetKey: string): boolean {
	return lhsKey === targetKey || targetKey.startsWith(`${lhsKey}.`);
}

function isStatementListContainer(node: TsNode, ts: TsModule): boolean {
	return (
		ts.isBlock(node) ||
		ts.isSourceFile(node) ||
		ts.isCaseClause(node) ||
		ts.isDefaultClause(node) ||
		ts.isModuleBlock(node)
	);
}

function isTimerCall(node: TsNode, ts: TsModule): boolean {
	if (!ts.isCallExpression(node) || !node.expression) return false;
	const expr = unwrapCalleeExpression(node.expression, ts);
	let name: string | undefined;
	if (ts.isIdentifier(expr)) {
		name = expr.text;
	} else if (ts.isPropertyAccessExpression(expr) && expr.name && ts.isIdentifier(expr.name)) {
		name = expr.name.text;
	} else if (ts.isElementAccessExpression(expr)) {
		name = getStaticPropertyKey(expr.argumentExpression, ts);
	}
	return name !== undefined && TIMER_NAMES.has(name);
}

function isUnrefMemberAccess(node: TsNode, ts: TsModule): boolean {
	if (ts.isPropertyAccessExpression(node)) {
		return Boolean(node.name && ts.isIdentifier(node.name) && node.name.text === "unref");
	}
	if (ts.isElementAccessExpression(node)) {
		return getStaticPropertyKey(node.argumentExpression, ts) === "unref";
	}
	return false;
}

function isDirectUnrefChain(timerCall: TsNode, ts: TsModule): boolean {
	const lifted = liftThroughWrappers(timerCall, ts);
	const prop = lifted.parent;
	if (!prop || prop.expression !== lifted || !isUnrefMemberAccess(prop, ts)) {
		return false;
	}
	const liftedProp = liftThroughWrappers(prop, ts);
	const call = liftedProp.parent;
	return Boolean(
		call &&
			ts.isCallExpression(call) &&
			call.expression === liftedProp &&
			(!call.arguments || call.arguments.length === 0),
	);
}

function isUnrefCallOnTarget(node: TsNode, targetKey: string, ts: TsModule): boolean {
	if (!ts.isCallExpression(node) || !node.expression) return false;
	if (node.arguments && node.arguments.length > 0) return false;
	const callee = unwrapExpression(node.expression, ts);
	if (!isUnrefMemberAccess(callee, ts)) return false;
	return canonicalTarget(callee.expression, ts, true) === targetKey;
}

function extractTimerBinding(timerCall: TsNode, ts: TsModule): TimerBinding | null {
	const lifted = liftThroughWrappers(timerCall, ts);
	const parent = lifted.parent;
	if (!parent) return null;

	// Case A: `const/let/var t = setTimeout(...)` strictly inside a VariableStatement
	if (
		ts.isVariableDeclaration(parent) &&
		parent.initializer === lifted &&
		parent.name &&
		ts.isIdentifier(parent.name) &&
		parent.name.text
	) {
		const declList = parent.parent;
		if (!declList || !ts.isVariableDeclarationList(declList) || !declList.declarations) {
			return null;
		}
		const declIndex = declList.declarations.indexOf(parent);
		if (declIndex < 0) return null;

		const varStmt = declList.parent;
		if (!varStmt || !ts.isVariableStatement(varStmt)) return null;

		const container = varStmt.parent;
		if (!container || !isStatementListContainer(container, ts) || !container.statements) {
			return null;
		}
		const stmtIndex = container.statements.indexOf(varStmt);
		if (stmtIndex < 0) return null;

		return {
			targetKey: escapeTargetSegment(parent.name.text),
			container,
			stmtIndex,
			startDeclIndex: declIndex + 1,
		};
	}

	// Case B: `target = setTimeout(...)` strictly inside an ExpressionStatement
	if (
		ts.isBinaryExpression(parent) &&
		parent.operatorToken?.kind === ts.SyntaxKind.EqualsToken &&
		parent.right === lifted
	) {
		const targetKey = canonicalTarget(parent.left, ts, false);
		if (targetKey === undefined) return null;

		const liftedAssign = liftThroughWrappers(parent, ts);
		const exprStmt = liftedAssign.parent;
		if (!exprStmt || !ts.isExpressionStatement(exprStmt)) return null;

		const container = exprStmt.parent;
		if (!container || !isStatementListContainer(container, ts) || !container.statements) {
			return null;
		}
		const stmtIndex = container.statements.indexOf(exprStmt);
		if (stmtIndex < 0) return null;

		return {
			targetKey,
			container,
			stmtIndex,
			startDeclIndex: -1,
		};
	}

	return null;
}

function collectBindingIdentifiers(
	name: TsNode | undefined,
	ts: TsModule,
	out: Set<string> = new Set(),
): Set<string> {
	if (!name) return out;
	if (ts.isIdentifier(name)) {
		if (name.text) out.add(name.text);
		return out;
	}
	if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
		for (const el of name.elements ?? []) {
			if (ts.isBindingElement(el)) {
				collectBindingIdentifiers(el.name, ts, out);
			}
		}
	}
	return out;
}

function collectImportIdentifiers(
	importClause: TsNode | undefined,
	ts: TsModule,
	out: Set<string> = new Set(),
): Set<string> {
	if (!importClause || importClause.isTypeOnly) return out;
	if (importClause.name && ts.isIdentifier(importClause.name) && importClause.name.text) {
		out.add(importClause.name.text);
	}
	const nb = importClause.namedBindings;
	if (nb) {
		if (ts.isNamespaceImport(nb) && nb.name && ts.isIdentifier(nb.name) && nb.name.text) {
			out.add(nb.name.text);
		} else if (ts.isNamedImports(nb)) {
			for (const spec of nb.elements ?? []) {
				if (!spec.isTypeOnly && spec.name && ts.isIdentifier(spec.name) && spec.name.text) {
					out.add(spec.name.text);
				}
			}
		}
	}
	return out;
}

function isVarDeclarationList(list: TsNode | undefined, ts: TsModule): boolean {
	return Boolean(list) && (((list?.flags ?? 0) & ts.NodeFlags.BlockScoped) === 0);
}

function declListShadowsIdentifier(list: TsNode | undefined, ident: string, ts: TsModule): boolean {
	if (!list?.declarations) return false;
	for (const decl of list.declarations) {
		if (collectBindingIdentifiers(decl.name, ts).has(ident)) return true;
	}
	return false;
}

function statementDeclaresIdentifier(stmt: TsNode, ident: string, ts: TsModule): boolean {
	if (ts.isVariableStatement(stmt)) {
		return declListShadowsIdentifier(stmt.declarationList, ident, ts);
	}
	if (
		ts.isFunctionDeclaration(stmt) ||
		ts.isClassDeclaration(stmt) ||
		ts.isEnumDeclaration(stmt)
	) {
		return Boolean(stmt.name && ts.isIdentifier(stmt.name) && stmt.name.text === ident);
	}
	if (ts.isImportDeclaration(stmt)) {
		return collectImportIdentifiers(stmt.importClause, ts).has(ident);
	}
	if (ts.isImportEqualsDeclaration(stmt)) {
		return Boolean(!stmt.isTypeOnly && stmt.name && ts.isIdentifier(stmt.name) && stmt.name.text === ident);
	}
	return false;
}

function scopeNodeShadowsIdentifier(node: TsNode, ident: string, ts: TsModule): boolean {
	if (ts.isBlock(node)) {
		for (const s of node.statements ?? []) {
			if (statementDeclaresIdentifier(s, ident, ts)) return true;
		}
		return false;
	}
	if (ts.isCaseBlock(node)) {
		for (const clause of node.clauses ?? []) {
			for (const s of clause.statements ?? []) {
				if (statementDeclaresIdentifier(s, ident, ts)) return true;
			}
		}
		return false;
	}
	if (ts.isSwitchStatement(node)) {
		return Boolean(node.caseBlock && scopeNodeShadowsIdentifier(node.caseBlock, ident, ts));
	}
	if (
		(ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
		node.initializer &&
		ts.isVariableDeclarationList(node.initializer)
	) {
		return declListShadowsIdentifier(node.initializer, ident, ts);
	}
	if (ts.isCatchClause(node) && node.variableDeclaration) {
		return collectBindingIdentifiers(node.variableDeclaration.name, ts).has(ident);
	}
	return false;
}

function isAssignmentOperator(kind: number, ts: TsModule): boolean {
	return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

function isLogicalAssignmentOperator(kind: number, ts: TsModule): boolean {
	return (
		kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
		kind === ts.SyntaxKind.BarBarEqualsToken ||
		kind === ts.SyntaxKind.QuestionQuestionEqualsToken
	);
}

function isUpdateOperator(kind: number, ts: TsModule): boolean {
	return kind === ts.SyntaxKind.PlusPlusToken || kind === ts.SyntaxKind.MinusMinusToken;
}

function assignmentTargetMutates(lhs: TsNode | undefined, targetKey: string, ts: TsModule): boolean {
	if (!lhs) return false;
	const cur = unwrapExpression(lhs, ts);

	const directKey = canonicalTarget(cur, ts, true);
	if (directKey !== undefined) {
		return targetMatchesOrPrefixes(directKey, targetKey) || directKey === `${targetKey}.unref`;
	}

	if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
		const prefix = longestCanonicalChainPrefix(cur, ts);
		return prefix !== undefined && targetMatchesOrPrefixes(prefix, targetKey);
	}

	if (ts.isBinaryExpression(cur) && cur.operatorToken?.kind === ts.SyntaxKind.EqualsToken) {
		return assignmentTargetMutates(cur.left, targetKey, ts);
	}

	if (ts.isObjectLiteralExpression(cur)) {
		for (const prop of cur.properties ?? []) {
			if (ts.isShorthandPropertyAssignment(prop)) {
				if (assignmentTargetMutates(prop.name, targetKey, ts)) return true;
			} else if (ts.isPropertyAssignment(prop)) {
				if (assignmentTargetMutates(prop.initializer, targetKey, ts)) return true;
			} else if (ts.isSpreadAssignment(prop)) {
				if (assignmentTargetMutates(prop.expression, targetKey, ts)) return true;
			}
		}
		return false;
	}

	if (ts.isArrayLiteralExpression(cur)) {
		for (const el of cur.elements ?? []) {
			if (ts.isOmittedExpression(el)) continue;
			if (ts.isSpreadElement(el)) {
				if (assignmentTargetMutates(el.expression, targetKey, ts)) return true;
			} else if (assignmentTargetMutates(el, targetKey, ts)) {
				return true;
			}
		}
		return false;
	}

	return false;
}

function isReflectiveTargetMutation(node: TsNode, targetKey: string, ts: TsModule): boolean {
	if (!ts.isCallExpression(node) || !node.expression || !node.arguments?.length) return false;
	const calleeKey = canonicalTarget(node.expression, ts, true);
	if (!calleeKey || !REFLECTIVE_MUTATORS.has(calleeKey)) return false;
	const arg0 = node.arguments[0];
	const argKey = canonicalTarget(arg0, ts, true);
	if (argKey !== undefined && targetMatchesOrPrefixes(argKey, targetKey)) return true;
	const prefix = longestCanonicalChainPrefix(arg0, ts);
	return prefix !== undefined && targetMatchesOrPrefixes(prefix, targetKey);
}

function mutatesTargetOrPrefix(node: TsNode, targetKey: string, ts: TsModule): boolean {
	if (
		ts.isBinaryExpression(node) &&
		node.operatorToken &&
		isAssignmentOperator(node.operatorToken.kind, ts)
	) {
		return assignmentTargetMutates(node.left, targetKey, ts);
	}
	if (
		(ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
		node.operator !== undefined &&
		isUpdateOperator(node.operator, ts)
	) {
		return assignmentTargetMutates(node.operand, targetKey, ts);
	}
	if (ts.isDeleteExpression(node)) {
		return assignmentTargetMutates(node.expression, targetKey, ts);
	}
	if ((ts.isForInStatement(node) || ts.isForOfStatement(node)) && node.initializer) {
		if (ts.isVariableDeclarationList(node.initializer)) {
			const root = rootIdentifier(targetKey);
			return Boolean(
				root &&
					isVarDeclarationList(node.initializer, ts) &&
					declListShadowsIdentifier(node.initializer, root, ts),
			);
		}
		return assignmentTargetMutates(node.initializer, targetKey, ts);
	}
	if (ts.isVariableDeclarationList(node)) {
		const root = rootIdentifier(targetKey);
		return Boolean(
			root && isVarDeclarationList(node, ts) && declListShadowsIdentifier(node, root, ts),
		);
	}
	return isReflectiveTargetMutation(node, targetKey, ts);
}

function subtreeMutatesTargetOrPrefix(rootNode: TsNode, targetKey: string, ts: TsModule): boolean {
	let mutated = false;
	const walk = (node: TsNode) => {
		if (mutated) return;
		if (node !== rootNode && isDeferredFunctionBody(node, ts)) {
			if (node.name && ts.isComputedPropertyName(node.name)) {
				walk(node.name);
			}
			return;
		}
		if (mutatesTargetOrPrefix(node, targetKey, ts)) {
			mutated = true;
			return;
		}
		ts.forEachChild(node, walk);
	};
	walk(rootNode);
	return mutated;
}

function subtreeCanExit(rootNode: TsNode, ts: TsModule, allowUnlabeledBreak = false): boolean {
	let exits = false;
	const walk = (node: TsNode) => {
		if (exits) return;
		if (node !== rootNode && isFunctionScopeBoundary(node, ts)) return;
		if (ts.isReturnStatement(node) || ts.isThrowStatement(node) || ts.isContinueStatement(node)) {
			exits = true;
			return;
		}
		if (ts.isBreakStatement(node)) {
			if (!allowUnlabeledBreak || node.label) {
				exits = true;
				return;
			}
		}
		ts.forEachChild(node, walk);
	};
	walk(rootNode);
	return exits;
}

/**
 * Sound, deny-by-default must-execute expression evaluator.
 * Only provably unconditional execution paths may return `"unrefed"`.
 */
function evalExpression(node: TsNode | undefined, targetKey: string, ts: TsModule): EvalOutcome {
	if (!node) return "continue";
	const cur = unwrapExpression(node, ts);

	// 1. Direct `.unref()` call on the timer target MUST precede optional-chain short-circuit checks.
	if (isUnrefCallOnTarget(cur, targetKey, ts)) {
		return "unrefed";
	}

	// 2. Scope boundaries / nested functions / classes never satisfy an outer unref.
	if (isFunctionScopeBoundary(cur, ts)) {
		return subtreeMutatesTargetOrPrefix(cur, targetKey, ts) ? "leaked" : "continue";
	}

	// 3. Suspension points (`await` / `yield`): evaluate operand, then fail closed.
	if (ts.isAwaitExpression(cur) || ts.isYieldExpression(cur)) {
		const inner = evalExpression(cur.expression, targetKey, ts);
		return inner === "unrefed" ? "unrefed" : "leaked";
	}

	// 4. Binary expressions (comma, short-circuit logical, assignments, standard binary ops).
	if (ts.isBinaryExpression(cur)) {
		const op = cur.operatorToken?.kind;
		if (op === ts.SyntaxKind.CommaToken) {
			const leftRes = evalExpression(cur.left, targetKey, ts);
			if (leftRes !== "continue") return leftRes;
			return evalExpression(cur.right, targetKey, ts);
		}
		if (
			op === ts.SyntaxKind.AmpersandAmpersandToken ||
			op === ts.SyntaxKind.BarBarToken ||
			op === ts.SyntaxKind.QuestionQuestionToken
		) {
			const leftRes = evalExpression(cur.left, targetKey, ts);
			if (leftRes !== "continue") return leftRes;
			return cur.right && subtreeMutatesTargetOrPrefix(cur.right, targetKey, ts)
				? "leaked"
				: "continue";
		}
		if (op !== undefined && isLogicalAssignmentOperator(op, ts)) {
			if (
				assignmentTargetMutates(cur.left, targetKey, ts) ||
				(cur.left && subtreeMutatesTargetOrPrefix(cur.left, targetKey, ts)) ||
				(cur.right && subtreeMutatesTargetOrPrefix(cur.right, targetKey, ts))
			) {
				return "leaked";
			}
			return "continue";
		}
		if (op !== undefined && isAssignmentOperator(op, ts)) {
			if (cur.left && subtreeMutatesTargetOrPrefix(cur.left, targetKey, ts)) {
				return "leaked";
			}
			const rightRes = evalExpression(cur.right, targetKey, ts);
			if (rightRes !== "continue") return rightRes;
			return assignmentTargetMutates(cur.left, targetKey, ts) ? "leaked" : "continue";
		}
		const leftRes = evalExpression(cur.left, targetKey, ts);
		if (leftRes !== "continue") return leftRes;
		return evalExpression(cur.right, targetKey, ts);
	}

	// 5. Conditional ternary: unrefed ONLY if both arms guarantee unref.
	if (ts.isConditionalExpression(cur)) {
		const condRes = evalExpression(cur.condition, targetKey, ts);
		if (condRes !== "continue") return condRes;
		const thenRes = evalExpression(cur.whenTrue, targetKey, ts);
		const elseRes = evalExpression(cur.whenFalse, targetKey, ts);
		if (thenRes === "unrefed" && elseRes === "unrefed") return "unrefed";
		if (thenRes === "leaked" || elseRes === "leaked") return "leaked";
		return "continue";
	}

	// 6. Optional chaining on non-unref expressions short-circuits its RHS/args/index.
	if (ts.isOptionalChain(cur)) {
		return subtreeMutatesTargetOrPrefix(cur, targetKey, ts) ? "leaked" : "continue";
	}

	// 7. Non-optional calls and `new` expressions.
	if (ts.isCallExpression(cur) || ts.isNewExpression(cur)) {
		const calleeRes = evalExpression(cur.expression, targetKey, ts);
		if (calleeRes !== "continue") return calleeRes;
		for (const arg of cur.arguments ?? []) {
			const argRes = evalExpression(arg, targetKey, ts);
			if (argRes !== "continue") return argRes;
		}
		if (isReflectiveTargetMutation(cur, targetKey, ts)) return "leaked";
		return "continue";
	}

	// 8. Non-optional member access.
	if (ts.isPropertyAccessExpression(cur)) {
		return evalExpression(cur.expression, targetKey, ts);
	}
	if (ts.isElementAccessExpression(cur)) {
		const baseRes = evalExpression(cur.expression, targetKey, ts);
		if (baseRes !== "continue") return baseRes;
		return evalExpression(cur.argumentExpression, targetKey, ts);
	}

	// 9. Unary / update / delete / void / typeof expressions.
	if (ts.isDeleteExpression(cur)) {
		const inner = evalExpression(cur.expression, targetKey, ts);
		if (inner !== "continue") return inner;
		return mutatesTargetOrPrefix(cur, targetKey, ts) ? "leaked" : "continue";
	}
	if (ts.isPrefixUnaryExpression(cur) || ts.isPostfixUnaryExpression(cur)) {
		const inner = evalExpression(cur.operand, targetKey, ts);
		if (inner !== "continue") return inner;
		return mutatesTargetOrPrefix(cur, targetKey, ts) ? "leaked" : "continue";
	}
	if (ts.isVoidExpression(cur) || ts.isTypeOfExpression(cur)) {
		return evalExpression(cur.expression, targetKey, ts);
	}

	// 10. Template literals & tagged templates.
	if (ts.isTemplateExpression(cur)) {
		for (const span of cur.templateSpans ?? []) {
			const spanRes = evalExpression(span.expression, targetKey, ts);
			if (spanRes !== "continue") return spanRes;
		}
		return "continue";
	}
	if (ts.isTaggedTemplateExpression(cur)) {
		const tagRes = evalExpression(cur.tag, targetKey, ts);
		if (tagRes !== "continue") return tagRes;
		return evalExpression(cur.template, targetKey, ts);
	}

	// 11. Array & object literals.
	if (ts.isArrayLiteralExpression(cur)) {
		for (const el of cur.elements ?? []) {
			if (ts.isOmittedExpression(el)) continue;
			const elRes = ts.isSpreadElement(el)
				? evalExpression(el.expression, targetKey, ts)
				: evalExpression(el, targetKey, ts);
			if (elRes !== "continue") return elRes;
		}
		return "continue";
	}
	if (ts.isObjectLiteralExpression(cur)) {
		for (const prop of cur.properties ?? []) {
			if (prop.name && ts.isComputedPropertyName(prop.name)) {
				const keyRes = evalExpression(prop.name.expression, targetKey, ts);
				if (keyRes !== "continue") return keyRes;
			}
			if (ts.isPropertyAssignment(prop)) {
				const initRes = evalExpression(prop.initializer, targetKey, ts);
				if (initRes !== "continue") return initRes;
			} else if (ts.isSpreadAssignment(prop)) {
				const spreadRes = evalExpression(prop.expression, targetKey, ts);
				if (spreadRes !== "continue") return spreadRes;
			}
		}
		return "continue";
	}

	// Deny-by-default fallback: never grant `"unrefed"`, abort on target/prefix mutation.
	return subtreeMutatesTargetOrPrefix(cur, targetKey, ts) ? "leaked" : "continue";
}

function evalVariableDeclarationList(
	declList: TsNode | undefined,
	startDeclIndex: number,
	targetKey: string,
	root: string | null,
	ts: TsModule,
): EvalOutcome {
	const declarations = declList?.declarations;
	if (!declarations) return "continue";
	for (let i = startDeclIndex; i < declarations.length; i += 1) {
		const decl = declarations[i]!;
		if (decl.initializer) {
			const initRes = evalExpression(decl.initializer, targetKey, ts);
			if (initRes !== "continue") return initRes;
		}
		if (root !== null && collectBindingIdentifiers(decl.name, ts).has(root)) {
			return "leaked";
		}
		// Destructuring defaults are conditional: never credit for unref, abort on mutation.
		if (decl.name && !ts.isIdentifier(decl.name) && subtreeMutatesTargetOrPrefix(decl.name, targetKey, ts)) {
			return "leaked";
		}
	}
	return "continue";
}

function evalStatementList(
	statements: readonly TsNode[] | undefined,
	startIndex: number,
	targetKey: string,
	root: string | null,
	ts: TsModule,
): EvalOutcome {
	if (!statements) return "continue";
	for (let i = startIndex; i < statements.length; i += 1) {
		const res = evalStatement(statements[i]!, targetKey, root, ts);
		if (res !== "continue") return res;
	}
	return "continue";
}

/**
 * Sound, deny-by-default must-execute statement evaluator.
 */
function evalStatement(
	stmt: TsNode | undefined,
	targetKey: string,
	root: string | null,
	ts: TsModule,
): EvalOutcome {
	if (!stmt) return "continue";

	if (
		ts.isEmptyStatement(stmt) ||
		ts.isDebuggerStatement(stmt) ||
		ts.isTypeAliasDeclaration(stmt) ||
		ts.isInterfaceDeclaration(stmt)
	) {
		return "continue";
	}

	// Redeclaring the root identifier in the same scope invalidates the prior binding.
	if (root !== null && statementDeclaresIdentifier(stmt, root, ts)) {
		return "leaked";
	}

	if (ts.isExpressionStatement(stmt)) {
		return evalExpression(stmt.expression, targetKey, ts);
	}

	if (ts.isVariableStatement(stmt)) {
		return evalVariableDeclarationList(stmt.declarationList, 0, targetKey, root, ts);
	}

	if (ts.isBlock(stmt)) {
		if (root !== null && scopeNodeShadowsIdentifier(stmt, root, ts)) {
			return "leaked";
		}
		return evalStatementList(stmt.statements, 0, targetKey, root, ts);
	}

	if (ts.isIfStatement(stmt)) {
		const condRes = evalExpression(stmt.expression, targetKey, ts);
		if (condRes !== "continue") return condRes;
		const thenRes = evalStatement(stmt.thenStatement, targetKey, root, ts);
		if (!stmt.elseStatement) {
			return thenRes === "leaked" ? "leaked" : "continue";
		}
		const elseRes = evalStatement(stmt.elseStatement, targetKey, root, ts);
		if (thenRes === "unrefed" && elseRes === "unrefed") return "unrefed";
		if (thenRes === "leaked" || elseRes === "leaked") return "leaked";
		return "continue";
	}

	if (ts.isTryStatement(stmt)) {
		const tryMutates = Boolean(stmt.tryBlock && subtreeMutatesTargetOrPrefix(stmt.tryBlock, targetKey, ts));
		const catchMutates = Boolean(
			stmt.catchClause && subtreeMutatesTargetOrPrefix(stmt.catchClause, targetKey, ts),
		);
		if (stmt.finallyBlock) {
			if (tryMutates || catchMutates) return "leaked";
			const finRes = evalStatement(stmt.finallyBlock, targetKey, root, ts);
			if (finRes !== "continue") return finRes;
			if (
				(stmt.tryBlock && subtreeCanExit(stmt.tryBlock, ts)) ||
				(stmt.catchClause && subtreeCanExit(stmt.catchClause, ts))
			) {
				return "leaked";
			}
			return "continue";
		}
		if (
			tryMutates ||
			catchMutates ||
			(stmt.tryBlock && subtreeCanExit(stmt.tryBlock, ts)) ||
			(stmt.catchClause && subtreeCanExit(stmt.catchClause, ts))
		) {
			return "leaked";
		}
		return "continue";
	}

	if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) {
		const exprRes = evalExpression(stmt.expression, targetKey, ts);
		return exprRes === "unrefed" ? "unrefed" : "leaked";
	}

	if (ts.isBreakStatement(stmt) || ts.isContinueStatement(stmt)) {
		return "leaked";
	}

	if (
		ts.isWhileStatement(stmt) ||
		ts.isDoStatement(stmt) ||
		ts.isForStatement(stmt) ||
		ts.isForInStatement(stmt) ||
		ts.isForOfStatement(stmt)
	) {
		if (subtreeMutatesTargetOrPrefix(stmt, targetKey, ts) || subtreeCanExit(stmt, ts)) {
			return "leaked";
		}
		return "continue";
	}

	if (ts.isSwitchStatement(stmt)) {
		const discRes = evalExpression(stmt.expression, targetKey, ts);
		if (discRes !== "continue") return discRes;
		if (
			stmt.caseBlock &&
			(subtreeMutatesTargetOrPrefix(stmt.caseBlock, targetKey, ts) ||
				subtreeCanExit(stmt.caseBlock, ts, true))
		) {
			return "leaked";
		}
		return "continue";
	}

	if (
		ts.isFunctionDeclaration(stmt) ||
		ts.isEnumDeclaration(stmt) ||
		ts.isImportDeclaration(stmt) ||
		ts.isImportEqualsDeclaration(stmt)
	) {
		return "continue";
	}

	if (ts.isClassDeclaration(stmt)) {
		return subtreeMutatesTargetOrPrefix(stmt, targetKey, ts) ? "leaked" : "continue";
	}

	// Unmodeled control flow (`WithStatement`, `LabeledStatement`, etc.) fails closed.
	return "leaked";
}

function hasGuaranteedFollowingUnref(binding: TimerBinding, ts: TsModule): boolean {
	const root = rootIdentifier(binding.targetKey);
	const statements = binding.container.statements;
	if (!statements) return false;

	if (binding.startDeclIndex >= 0) {
		const varStmt = statements[binding.stmtIndex];
		if (!varStmt || !ts.isVariableStatement(varStmt)) return false;
		const sameStmtRes = evalVariableDeclarationList(
			varStmt.declarationList,
			binding.startDeclIndex,
			binding.targetKey,
			root,
			ts,
		);
		if (sameStmtRes === "unrefed") return true;
		if (sameStmtRes === "leaked") return false;
	}

	return evalStatementList(statements, binding.stmtIndex + 1, binding.targetKey, root, ts) === "unrefed";
}

function findUnunrefedTimers(
	sourceText: string,
	fileName: string,
	ts: TsModule,
): { totalTimers: number; unrefMissing: string[] } {
	const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
	const unrefMissing: string[] = [];
	let totalTimers = 0;

	const visit = (node: TsNode) => {
		if (isTimerCall(node, ts)) {
			totalTimers += 1;
			let verified = isDirectUnrefChain(node, ts);
			if (!verified) {
				const binding = extractTimerBinding(node, ts);
				if (binding) {
					verified = hasGuaranteedFollowingUnref(binding, ts);
				}
			}
			if (!verified) {
				const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
				unrefMissing.push(`${fileName}:${pos.line + 1}`);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sf as TsNode);

	return { totalTimers, unrefMissing };
}

function findNamedDefinitions(sourceText: string, fileName: string, targetName: string, ts: TsModule): boolean {
	const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
	let found = false;

	const matchesPropName = (name: TsNode | undefined): boolean => {
		if (!name) return false;
		if (ts.isIdentifier(name)) return name.text === targetName;
		if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text === targetName;
		return false;
	};

	const visit = (node: TsNode) => {
		if (found) return;
		if (
			(ts.isFunctionDeclaration(node) ||
				ts.isFunctionExpression(node) ||
				ts.isClassDeclaration(node)) &&
			node.name &&
			ts.isIdentifier(node.name) &&
			node.name.text === targetName
		) {
			found = true;
			return;
		}
		if (ts.isVariableDeclaration(node) && collectBindingIdentifiers(node.name, ts).has(targetName)) {
			found = true;
			return;
		}
		if (
			(ts.isMethodDeclaration(node) ||
				ts.isGetAccessorDeclaration(node) ||
				ts.isPropertyDeclaration(node) ||
				ts.isPropertyAssignment(node)) &&
			matchesPropName(node.name)
		) {
			found = true;
			return;
		}
		ts.forEachChild(node, visit);
	};
	visit(sf as TsNode);
	return found;
}

test("package.json has zero runtime/dev/optional/bundled dependencies and all extensions strip cleanly", () => {
	const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
		dependencies?: unknown;
		devDependencies?: unknown;
		optionalDependencies?: unknown;
		bundledDependencies?: unknown;
		bundleDependencies?: unknown;
	};
	assert.equal(pkg.dependencies, undefined, "zero runtime dependencies");
	assert.equal(pkg.devDependencies, undefined, "zero devDependencies");
	assert.equal(pkg.optionalDependencies, undefined, "zero optionalDependencies");
	assert.equal(pkg.bundledDependencies, undefined, "zero bundledDependencies");
	assert.equal(pkg.bundleDependencies, undefined, "zero bundleDependencies");

	const files = listTsFiles(EXT_ROOT);
	assert.ok(files.length >= 30);
	for (const file of files) {
		const source = readFileSync(file, "utf8");
		assert.doesNotThrow(
			() => stripTypeScriptTypes(source, { mode: "strip" }),
			`${relative(ROOT, file)} must use erasable TypeScript syntax`,
		);
	}
});

test("Static invariant: exact single isInteractiveTui definition in extensions/shared/tui-context.ts", async () => {
	const ts = await loadTypeScript();
	assert.ok(ts, "typescript compiler available in .dev/");

	const definitions: string[] = [];
	for (const file of listTsFiles(EXT_ROOT)) {
		const source = readFileSync(file, "utf8");
		if (findNamedDefinitions(source, file, "isInteractiveTui", ts)) {
			definitions.push(relative(ROOT, file));
		}
	}

	assert.deepEqual(definitions, ["extensions/shared/tui-context.ts"]);

	// Self-check that destructuring and member definitions are caught while re-exports are ignored.
	assert.equal(findNamedDefinitions("const { isInteractiveTui } = h;", "d1.ts", "isInteractiveTui", ts), true);
	assert.equal(findNamedDefinitions("const f = function isInteractiveTui() {};", "d2.ts", "isInteractiveTui", ts), true);
	assert.equal(findNamedDefinitions("const o = { isInteractiveTui() {} };", "d3.ts", "isInteractiveTui", ts), true);
	assert.equal(findNamedDefinitions('const o = { "isInteractiveTui": () => true };', "d4.ts", "isInteractiveTui", ts), true);
	assert.equal(
		findNamedDefinitions('export { isInteractiveTui } from "../shared/tui-context";', "d5.ts", "isInteractiveTui", ts),
		false,
	);
});

test("Static invariant: zero un-unref'd setTimeout/setInterval/setImmediate timers across extensions/", async () => {
	const ts = await loadTypeScript();
	assert.ok(ts, "typescript compiler available in .dev/");

	const unrefMissing: string[] = [];
	let totalTimers = 0;

	for (const file of listTsFiles(EXT_ROOT)) {
		const source = readFileSync(file, "utf8");
		const result = findUnunrefedTimers(source, relative(ROOT, file), ts);
		// Moving timers to SessionLifecycle.defer removes creation sites. Check
		// the analyzer sees every direct call instead of requiring a fixed count.
		const directCalls = source.match(/^[^/\n]*\b(?:setTimeout|setInterval|setImmediate)\s*\(/gm) ?? [];
		assert.ok(result.totalTimers >= directCalls.length, `missed timer sites in ${file}`);
		totalTimers += result.totalTimers;
		unrefMissing.push(...result.unrefMissing);
	}

	assert.ok(totalTimers > 0, "timer verification must inspect real extension timers");
	assert.deepEqual(unrefMissing, [], `found un-unref'd timers: ${unrefMissing.join(", ")}`);
});

test("Static invariant self-check: sound AST timer verifier catches all un-unref'd mutations and accepts valid patterns", async () => {
	const ts = await loadTypeScript();
	assert.ok(ts, "typescript compiler available in .dev/");

	const violations: Array<{ name: string; code: string; expected: string[]; expectedTotal?: number }> = [
		// Group A — core violations
		{
			name: "bare timer call",
			code: "function f() {\n  setTimeout(() => {}, 100);\n}\n",
			expected: ["m1.ts:2"],
		},
		{
			name: "comment-spoofed unref",
			code: "function f() {\n  // remember to call t.unref()\n  const t = setTimeout(() => {}, 100);\n}\n",
			expected: ["m2.ts:3"],
		},
		{
			name: "sibling un-unref'd timer in same block",
			code: "function f() {\n  const t1 = setTimeout(() => {}, 100);\n  t1.unref?.();\n  const t2 = setTimeout(() => {}, 200);\n}\n",
			expected: ["m3.ts:4"],
			expectedTotal: 2,
		},
		{
			name: "outer-block bare timer blinded by nested helper calling unref",
			code: "export default function ext() {\n  function ok() {\n    const a = setTimeout(() => {}, 10);\n    a.unref?.();\n  }\n  setTimeout(() => {}, 5000);\n}\n",
			expected: ["m4a.ts:6"],
			expectedTotal: 2,
		},
		{
			name: "outer-block bound timer whose unref only lives inside a nested function",
			code: "export default function ext() {\n  const a = setTimeout(() => {}, 5000);\n  const ok = () => {\n    a.unref?.();\n  };\n}\n",
			expected: ["m4b.ts:2"],
		},
		{
			name: "timer reassigned to new timer before unref",
			code: "function f() {\n  let t = setTimeout(() => {}, 100);\n  t = setTimeout(() => {}, 200);\n  t.unref?.();\n}\n",
			expected: ["m5.ts:2"],
			expectedTotal: 2,
		},
		{
			name: "string-literal spoofed unref",
			code: 'function f() {\n  const t = setInterval(() => {}, 100);\n  const s = "t.unref?.()";\n}\n',
			expected: ["m6.ts:2"],
		},
		{
			name: "unref called before timer assignment",
			code: "function f() {\n  let t: { unref?: () => void } | undefined;\n  t?.unref?.();\n  t = setTimeout(() => {}, 100);\n}\n",
			expected: ["m7.ts:4"],
		},
		{
			name: "shadowed inner variable unref does not satisfy outer timer",
			code: "function f(other: { unref?: () => void }) {\n  const t = setTimeout(() => {}, 100);\n  {\n    const t = other;\n    t.unref?.();\n  }\n}\n",
			expected: ["m8.ts:2"],
		},
		{
			name: "unreachable unref after early return",
			code: "function f() {\n  const t = setImmediate(() => {});\n  return;\n  t.unref?.();\n}\n",
			expected: ["m9.ts:2"],
		},
		{
			name: "unref only inside timer callback does not satisfy outer timer",
			code: "function f() {\n  const t = setTimeout(() => {\n    t.unref?.();\n  }, 100);\n}\n",
			expected: ["m10.ts:2"],
		},

		// Group B — control-flow, destructuring shadowing, base reassignment, computed callees, multi-declarator
		{
			name: "template interpolation short-circuit &&",
			code: "function f(cond: boolean) {\n  const t = setTimeout(() => {}, 100);\n  const s = `${cond && t.unref?.()}`;\n}\n",
			expected: ["m07.ts:2"],
		},
		{
			name: "conditional if (cond) without else",
			code: "function f(cond: boolean) {\n  const t = setTimeout(() => {}, 100);\n  if (cond) { t.unref?.(); }\n}\n",
			expected: ["m14.ts:2"],
		},
		{
			name: "dead if (false) branch",
			code: "function f() {\n  const t = setTimeout(() => {}, 100);\n  if (false) { t.unref?.(); }\n}\n",
			expected: ["m15.ts:2"],
		},
		{
			name: "if/else where else leaks",
			code: 'function f(cond: boolean) {\n  const t = setTimeout(() => {}, 100);\n  if (cond) { t.unref?.(); } else { console.log("leaked"); }\n}\n',
			expected: ["m16.ts:2"],
		},
		{
			name: "logical && short-circuit",
			code: "function f(cond: boolean) {\n  const t = setTimeout(() => {}, 100);\n  cond && t.unref?.();\n}\n",
			expected: ["m17.ts:2"],
		},
		{
			name: "ternary ? : with non-unrefing arm",
			code: "function f(cond: boolean) {\n  const t = setTimeout(() => {}, 100);\n  cond ? t.unref?.() : null;\n}\n",
			expected: ["m18.ts:2"],
		},
		{
			name: "guarded early return before unref",
			code: "function f(cond: boolean) {\n  const t = setTimeout(() => {}, 100);\n  if (cond) return;\n  t.unref?.();\n}\n",
			expected: ["m19.ts:2"],
		},
		{
			name: "catch-only unref",
			code: "function f(work: () => void) {\n  const t = setTimeout(() => {}, 100);\n  try { work(); } catch { t.unref?.(); }\n}\n",
			expected: ["m20.ts:2"],
		},
		{
			name: "while (false) dead loop",
			code: "function f() {\n  const t = setTimeout(() => {}, 100);\n  while (false) { t.unref?.(); }\n}\n",
			expected: ["m21.ts:2"],
		},
		{
			name: "switch missing default",
			code: "function f(x: number) {\n  const t = setTimeout(() => {}, 100);\n  switch (x) { case 1: t.unref?.(); break; }\n}\n",
			expected: ["m22.ts:2"],
		},
		{
			name: "nested block return before unref",
			code: "function f() {\n  const t = setTimeout(() => {}, 100);\n  { return; t.unref?.(); }\n}\n",
			expected: ["m23.ts:2"],
		},
		{
			name: "try throws before unref",
			code: 'function f() {\n  const t = setTimeout(() => {}, 100);\n  try { throw new Error("boom"); t.unref?.(); } catch {}\n}\n',
			expected: ["m24.ts:2"],
		},
		{
			name: "object destructuring shadowing in block",
			code: "function f(other: { t: { unref?: () => void } }) {\n  const t = setTimeout(() => {}, 100);\n  { const { t } = other; t.unref?.(); }\n}\n",
			expected: ["m26.ts:2"],
		},
		{
			name: "array destructuring shadowing in block",
			code: "function f(other: Array<{ unref?: () => void }>) {\n  const t = setTimeout(() => {}, 100);\n  { const [t] = other; t.unref?.(); }\n}\n",
			expected: ["m27.ts:2"],
		},
		{
			name: "for-of object destructuring shadowing",
			code: "function f(list: Array<{ t: { unref?: () => void } }>) {\n  const t = setTimeout(() => {}, 100);\n  for (const { t } of list) { t.unref?.(); }\n}\n",
			expected: ["m28.ts:2"],
		},
		{
			name: "catch destructuring shadowing",
			code: "function f() {\n  const t = setTimeout(() => {}, 100);\n  try { throw { t: { unref() {} } }; } catch ({ t }: any) { t.unref?.(); }\n}\n",
			expected: ["m29.ts:2"],
		},
		{
			name: "property-chain base reassignment",
			code: "function f(other: { t?: { unref?: () => void } }) {\n  let obj: { t?: ReturnType<typeof setTimeout> | { unref?: () => void } } = {};\n  obj.t = setTimeout(() => {}, 100);\n  obj = other;\n  obj.t?.unref?.();\n}\n",
			expected: ["m30.ts:3"],
		},
		{
			name: "property-chain base shadowing in block",
			code: "function f(other: { t?: { unref?: () => void } }) {\n  const obj: { t?: ReturnType<typeof setTimeout> } = {};\n  obj.t = setTimeout(() => {}, 100);\n  { const obj = other; obj.t?.unref?.(); }\n}\n",
			expected: ["m31.ts:3"],
		},
		{
			name: "computed string-literal timer callee",
			code: 'function f() {\n  globalThis["setTimeout"](() => {}, 100);\n}\n',
			expected: ["m38.ts:2"],
		},
		{
			name: "same-VariableStatement multi-declarator overwrite",
			code: "function f() {\n  let t: any = setTimeout(() => {}, 100), u = (t = undefined);\n  t?.unref?.();\n}\n",
			expected: ["m42b.ts:2"],
		},

		// Group C — subtle bypasses (destructuring/delete/bracket/var/await/optional-chain/aliasing)
		{
			name: "destructuring prefix overwrite ({ obj } = other)",
			code: "function f(other: { obj: any }) {\n  let obj: any = {};\n  obj.t = setTimeout(() => {}, 100);\n  ({ obj } = other);\n  obj.t?.unref?.();\n}\n",
			expected: ["s01.ts:3"],
		},
		{
			name: "array destructuring overwrite [t] = other",
			code: "function f(other: any[]) {\n  let t: any = setTimeout(() => {}, 100);\n  [t] = other;\n  t?.unref?.();\n}\n",
			expected: ["s02.ts:2"],
		},
		{
			name: "object destructuring overwrite ({ t } = other)",
			code: "function f(other: { t: any }) {\n  let t: any = setTimeout(() => {}, 100);\n  ({ t } = other);\n  t?.unref?.();\n}\n",
			expected: ["s03.ts:2"],
		},
		{
			name: "nested property destructuring overwrite ({ a: obj.t } = other)",
			code: "function f(other: { a: any }) {\n  const obj: any = {};\n  obj.t = setTimeout(() => {}, 100);\n  ({ a: obj.t } = other);\n  obj.t?.unref?.();\n}\n",
			expected: ["s04.ts:3"],
		},
		{
			name: "delete obj.t before unref",
			code: "function f() {\n  const obj: any = {};\n  obj.t = setTimeout(() => {}, 100);\n  delete obj.t;\n  obj.t?.unref?.();\n}\n",
			expected: ["s05.ts:3"],
		},
		{
			name: 'delete obj["t"] before unref',
			code: 'function f() {\n  const obj: any = {};\n  obj.t = setTimeout(() => {}, 100);\n  delete obj["t"];\n  obj.t?.unref?.();\n}\n',
			expected: ["s06.ts:3"],
		},
		{
			name: "dynamic delete obj[k] before unref",
			code: "function f(k: string) {\n  const obj: any = {};\n  obj.t = setTimeout(() => {}, 100);\n  delete obj[k];\n  obj.t?.unref?.();\n}\n",
			expected: ["s07.ts:3"],
		},
		{
			name: 'bracket overwrite obj["t"] = undefined',
			code: 'function f() {\n  const obj: any = {};\n  obj.t = setTimeout(() => {}, 100);\n  obj["t"] = undefined;\n  obj.t?.unref?.();\n}\n',
			expected: ["s08.ts:3"],
		},
		{
			name: "dynamic bracket overwrite obj[k] = undefined",
			code: "function f(k: string) {\n  const obj: any = {};\n  obj.t = setTimeout(() => {}, 100);\n  obj[k] = undefined;\n  obj.t?.unref?.();\n}\n",
			expected: ["s09.ts:3"],
		},
		{
			name: "template-literal computed timer callee",
			code: "function f() {\n  globalThis[`setInterval`](() => {}, 100);\n}\n",
			expected: ["s10.ts:2"],
		},
		{
			name: "return (t = setTimeout(...)) with dead unref after return",
			code: "function f() {\n  let t: any;\n  return (t = setTimeout(() => {}, 100));\n  t.unref?.();\n}\n",
			expected: ["s11.ts:3"],
		},
		{
			name: "for (let t = setTimeout(...); false;) {} with out-of-scope unref",
			code: "function f(t: any) {\n  for (let t = setTimeout(() => {}, 100); false;) {}\n  t.unref?.();\n}\n",
			expected: ["s12.ts:2"],
		},
		{
			name: "try call before unref can throw",
			code: "function f(mayThrow: () => void) {\n  const t = setTimeout(() => {}, 100);\n  try { mayThrow(); t.unref?.(); } catch {}\n}\n",
			expected: ["s13.ts:2"],
		},
		{
			name: "try overwrites t before finally unref",
			code: "function f(other: any) {\n  let t: any = setTimeout(() => {}, 100);\n  try { t = other; } finally { t.unref?.(); }\n}\n",
			expected: ["s14.ts:2"],
		},
		{
			name: "catch overwrites t before finally unref",
			code: "function f(work: () => void, other: any) {\n  let t: any = setTimeout(() => {}, 100);\n  try { work(); } catch { t = other; } finally { t.unref?.(); }\n}\n",
			expected: ["s15.ts:2"],
		},
		{
			name: "conditional if overwrites t before unref",
			code: "function f(cond: boolean, other: any) {\n  let t: any = setTimeout(() => {}, 100);\n  if (cond) { t = other; }\n  t.unref?.();\n}\n",
			expected: ["s16.ts:2"],
		},
		{
			name: "short-circuit && overwrites t before unref",
			code: "function f(cond: boolean, other: any) {\n  let t: any = setTimeout(() => {}, 100);\n  cond && (t = other);\n  t.unref?.();\n}\n",
			expected: ["s17.ts:2"],
		},
		{
			name: "for (t of list) loop header overwrites t",
			code: "function f(list: any[]) {\n  let t: any = setTimeout(() => {}, 100);\n  for (t of list) {}\n  t.unref?.();\n}\n",
			expected: ["s18.ts:2"],
		},
		{
			name: "for (t in rec) loop header overwrites t",
			code: "function f(rec: Record<string, unknown>) {\n  let t: any = setTimeout(() => {}, 100);\n  for (t in rec) {}\n  t.unref?.();\n}\n",
			expected: ["s19.ts:2"],
		},
		{
			name: "do { if (cond) break; t.unref?.(); } while (cond)",
			code: "function f(cond: boolean) {\n  const t = setTimeout(() => {}, 100);\n  do { if (cond) break; t.unref?.(); } while (cond);\n}\n",
			expected: ["s20.ts:2"],
		},
		{
			name: "do { t = other; } while (cond) overwrites t",
			code: "function f(cond: boolean, other: any) {\n  let t: any = setTimeout(() => {}, 100);\n  do { t = other; } while (cond);\n  t.unref?.();\n}\n",
			expected: ["s21.ts:2"],
		},
		{
			name: "switch with non-unrefing default",
			code: "function f(x: number) {\n  const t = setTimeout(() => {}, 100);\n  switch (x) { case 1: t.unref?.(); break; default: break; }\n}\n",
			expected: ["s22.ts:2"],
		},
		{
			name: "switch with non-unrefing case",
			code: "function f(x: number) {\n  const t = setTimeout(() => {}, 100);\n  switch (x) { case 1: break; default: t.unref?.(); }\n}\n",
			expected: ["s23.ts:2"],
		},
		{
			name: "cond || t?.unref?.() short-circuit",
			code: "function f(cond: boolean) {\n  const t = setTimeout(() => {}, 100);\n  cond || t?.unref?.();\n}\n",
			expected: ["s24.ts:2"],
		},
		{
			name: "cond ?? t?.unref?.() nullish short-circuit",
			code: "function f(cond: unknown) {\n  const t = setTimeout(() => {}, 100);\n  cond ?? t?.unref?.();\n}\n",
			expected: ["s25.ts:2"],
		},
		{
			name: "logical assignment t ||= t.unref?.() short-circuit",
			code: "function f() {\n  let t: any = setTimeout(() => {}, 100);\n  t ||= t.unref?.();\n}\n",
			expected: ["s26.ts:2"],
		},
		{
			name: "optional-chain call argument maybeObj?.foo(t.unref?.())",
			code: "function f(maybeObj?: { foo: (x: unknown) => void }) {\n  const t = setTimeout(() => {}, 100);\n  maybeObj?.foo(t.unref?.());\n}\n",
			expected: ["s27.ts:2"],
		},
		{
			name: "destructuring default const { a = t.unref?.() } = other",
			code: "function f(other: { a?: unknown }) {\n  const t = setTimeout(() => {}, 100);\n  const { a = t.unref?.() } = other;\n  void a;\n}\n",
			expected: ["s28.ts:2"],
		},
		{
			name: "block-escaping var overwrite { var t = other; }",
			code: "function f(other: any) {\n  var t: any = setTimeout(() => {}, 100);\n  { var t = other; }\n  t.unref?.();\n}\n",
			expected: ["s29.ts:2"],
		},
		{
			name: "same-VariableStatement duplicate var overwrite",
			code: "function f(other: any) {\n  var t: any = setTimeout(() => {}, 100), t = other;\n  t.unref?.();\n}\n",
			expected: ["s30.ts:2"],
		},
		{
			name: "await suspension before unref",
			code: "async function f(p: Promise<void>) {\n  const t = setTimeout(() => {}, 100);\n  await p;\n  t.unref?.();\n}\n",
			expected: ["s31.ts:2"],
		},
		{
			name: "class shadowing in nested block",
			code: "function f() {\n  const t = setTimeout(() => {}, 100);\n  { class t { static unref() {} } t.unref(); }\n}\n",
			expected: ["s32.ts:2"],
		},
		{
			name: "non-call property access void t.unref",
			code: "function f() {\n  const t = setTimeout(() => {}, 100);\n  void t.unref;\n}\n",
			expected: ["s33.ts:2"],
		},
		{
			name: 'dot-delimiter collision obj["a.b"] vs obj.a.b',
			code: 'function f(obj: any) {\n  obj["a.b"] = setTimeout(() => {}, 100);\n  obj.a.b.unref?.();\n}\n',
			expected: ["s34.ts:2"],
		},
		{
			name: "unbound indirect unref (0, t.unref)()",
			code: "function f() {\n  const t = setTimeout(() => {}, 100);\n  (0, t.unref)();\n}\n",
			expected: ["s35.ts:2"],
		},
		{
			name: "unref with smuggled throwing argument",
			code: "function f(evil: () => never) {\n  const t: any = setTimeout(() => {}, 100);\n  t.unref?.(evil());\n}\n",
			expected: ["s36.ts:2"],
		},
		{
			name: "overwrite t.unref method before calling it",
			code: "function f() {\n  const t: any = setTimeout(() => {}, 100);\n  t.unref = () => t;\n  t.unref?.();\n}\n",
			expected: ["s37.ts:2"],
		},
		{
			name: "nested class static field rebinds this",
			code: "class C {\n  t: any;\n  start() {\n    this.t = setTimeout(() => {}, 100);\n    class Inner { static x = (this as any).t?.unref?.(); }\n    void Inner;\n  }\n}\n",
			expected: ["s38.ts:4"],
		},
		{
			name: "reflective Object.assign overwrite on prefix",
			code: "function f(other: any) {\n  const obj: any = {};\n  obj.t = setTimeout(() => {}, 100);\n  Object.assign(obj, other);\n  obj.t?.unref?.();\n}\n",
			expected: ["s39.ts:3"],
		},
	];

	for (const { name, code, expected, expectedTotal } of violations) {
		const fileName = expected[0]!.split(":")[0]!;
		const res = findUnunrefedTimers(code, fileName, ts);
		assert.equal(res.totalTimers, expectedTotal ?? expected.length, `timer count mismatch: ${name}`);
		assert.deepEqual(res.unrefMissing, expected, `mutation must be caught: ${name}`);
	}

	const validCode = [
		"class C {",
		"  timer?: ReturnType<typeof setInterval>;",
		"  start(kind: number, cond: boolean, obj: Record<string, any>, work: () => void) {",
		"    // 1-4: Direct chaining (incl. computed key)",
		"    setTimeout(() => {}, 10).unref?.();",
		"    globalThis.setInterval(() => {}, 10).unref();",
		"    (setImmediate(() => {}))?.unref?.();",
		'    globalThis["setTimeout"](() => {}, 10)?.["unref"]?.();',
		"    // 5-9: Straight-line const / let / var + unref variants",
		"    const t1 = setTimeout(() => {}, 10);",
		"    t1.unref?.();",
		"    let t2: ReturnType<typeof setTimeout> | undefined;",
		"    t2 = setTimeout(() => {}, 20);",
		"    (t2!).unref?.();",
		"    var t3 = setTimeout(() => {}, 25);",
		"    t3.unref();",
		"    const t4 = setTimeout(() => {}, 26);",
		"    t4?.unref?.();",
		"    const t4b = setTimeout(() => {}, 27);",
		'    t4b?.["unref"]?.();',
		"    // 10-12: Straight-line this.prop, obj.prop, and obj['t'] -> obj.t",
		"    this.timer = setInterval(() => {}, 30);",
		"    this.timer.unref?.();",
		"    obj.timer = setTimeout(() => {}, 35);",
		"    obj.timer.unref?.();",
		'    obj["t"] = setTimeout(() => {}, 36);',
		"    obj.t.unref?.();",
		"    // 13: switch CaseClause straight-line bind + unref",
		"    switch (kind) {",
		"      case 1:",
		"        const t5 = setTimeout(() => {}, 40);",
		"        t5.unref?.();",
		"        break;",
		"    }",
		"    // 14-15: Both-branch guaranteed if/else and ternary",
		"    const t6 = setTimeout(() => {}, 50);",
		"    if (cond) { t6.unref?.(); } else { t6.unref?.(); }",
		"    const t7 = setTimeout(() => {}, 55);",
		"    cond ? t7.unref?.() : t7.unref?.();",
		"    // 16-17: Guaranteed try/finally and try/catch/finally without overwrite",
		"    const t8 = setTimeout(() => {}, 60);",
		"    try { work(); } finally { t8.unref?.(); }",
		"    const t9 = setTimeout(() => {}, 65);",
		"    try { work(); } catch { work(); } finally { t9.unref?.(); }",
		"    // 18: Unconditional expression evaluation (template literal)",
		"    const t10 = setTimeout(() => {}, 70);",
		"    const s = `${t10.unref?.()}`;",
		"    void s;",
		"    // 19: Multi-declarator unconditional next declarator",
		"    const t11 = setTimeout(() => {}, 75), u11 = t11.unref?.();",
		"    void u11;",
		"    // 20: return t.unref?.()",
		"    const t12 = setTimeout(() => {}, 80);",
		"    return t12.unref?.();",
		"  }",
		"}",
	].join("\n");
	const validRes = findUnunrefedTimers(validCode, "valid.ts", ts);
	assert.equal(validRes.totalTimers, 20);
	assert.deepEqual(validRes.unrefMissing, []);
});

test("Static invariant: all extension functions stay strictly below McCabe CC 15", async () => {
	const ts = await loadTypeScript();
	assert.ok(ts, "typescript compiler available in .dev/");

	const extensionFiles = listTsFiles(EXT_ROOT);

	const computeCc = (fnNode: TsNode): number => {
		let cc = 1;
		const walk = (node: TsNode) => {
			if (node !== fnNode && isFunctionLikeForCc(node, ts)) return;
			if (
				ts.isIfStatement(node) ||
				ts.isConditionalExpression(node) ||
				ts.isForStatement(node) ||
				ts.isForInStatement(node) ||
				ts.isForOfStatement(node) ||
				ts.isWhileStatement(node) ||
				ts.isDoStatement(node) ||
				ts.isCatchClause(node) ||
				ts.isCaseClause(node)
			) {
				cc += 1;
			} else if (
				ts.isBinaryExpression(node) &&
				(node.operatorToken?.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
					node.operatorToken?.kind === ts.SyntaxKind.BarBarToken ||
					node.operatorToken?.kind === ts.SyntaxKind.QuestionQuestionToken ||
					node.operatorToken?.kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
					node.operatorToken?.kind === ts.SyntaxKind.BarBarEqualsToken ||
					node.operatorToken?.kind === ts.SyntaxKind.QuestionQuestionEqualsToken)
			) {
				cc += 1;
			}
			ts.forEachChild(node, walk);
		};
		walk(fnNode);
		return cc;
	};

	const violations: string[] = [];
	for (const file of extensionFiles) {
		const rel = relative(ROOT, file);
		const source = readFileSync(file, "utf8");
		const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
		const visit = (node: TsNode) => {
			if (isFunctionLikeForCc(node, ts)) {
				const cc = computeCc(node);
				if (cc >= 15) {
					const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
					const fallbackName =
						node.parent && ts.isVariableDeclaration(node.parent)
							? node.parent.name?.getText?.(sf)
							: undefined;
					const named = node.name?.getText?.(sf) ?? fallbackName ?? "<anon>";
					violations.push(`${rel}:${pos.line + 1} ${named} CC=${cc}`);
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(sf as TsNode);
	}

	assert.deepEqual(violations, [], `extension complexity violations (target < 15): ${violations.join("; ")}`);
});
