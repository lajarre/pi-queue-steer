import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/compat";
import {
	CustomEditor,
	SettingsManager,
	VERSION,
	type ExtensionAPI,
	type ExtensionContext,
	type SlashCommandInfo,
	type Theme,
	type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
	type EditorComponent,
	type KeybindingsManager,
	type KeyId,
} from "@earendil-works/pi-tui";
import { extractEmbeddedStatusBorder, extractInlineEditorLines } from "./editor-render.ts";
import {
	expandQueuedInput,
	queuesDuringCompaction,
	supportsExtensionCommandDispatch,
} from "./queued-input.ts";
import {
	DeliveryQueue,
	parseQueuedCommand,
	QueueEditSession,
	type QueuedCommand,
	type QueuedMessage,
	type QueueLane,
} from "./queue-state.ts";

const WIDGET_ID = "queue-steer.timeline";
const HINT_WIDGET_ID = "queue-steer.controls";
const EDITOR_FEATURES = Symbol.for("@tmustier/pi-editor-features");
const QUEUE_STEER_FEATURE = "queue-steer";
const NEXT_ROW_KEYS = ["f8", "alt+down"] as const;
const TOGGLE_LANE_KEYS = ["f7", "alt+t"] as const;
const REMOVE_ROW_KEYS = ["alt+x"] as const;
const SUBMIT_GUARD = Symbol.for("@tmustier/pi-queue-steer.submit-guard");

/** Queue state parked on globalThis across Pi's in-process runtime swap. */
interface ReloadStash {
	paused: boolean;
	rows: QueuedMessage<ImageContent>[];
}
declare global {
	var __tmustierPiQueueSteerReloadStash: ReloadStash | undefined;
}
type QueueMode = "all" | "one-at-a-time";
type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;
type ComposedEditorFactory = EditorFactory & { [EDITOR_FEATURES]?: ReadonlySet<string> };
type InlineEditorRenderer = (width: number) => string[];

function editorFeatures(factory: EditorFactory | undefined): ReadonlySet<string> {
	return (factory as ComposedEditorFactory | undefined)?.[EDITOR_FEATURES] ?? new Set();
}

function laneLabel(lane: QueueLane): string {
	return lane === "steer" ? "steer" : "follow-up";
}

function laneColor(lane: QueueLane): ThemeColor {
	return lane === "steer" ? "accent" : "warning";
}

function compactText(item: QueuedMessage<ImageContent>): string {
	const text = item.text.replace(/\s+/g, " ").trim();
	const imageNote = item.images.length > 0 ? ` [${item.images.length} image${item.images.length === 1 ? "" : "s"}]` : "";
	return `${text || `[image ${laneLabel(item.lane)}]`}${imageNote}`;
}

function fitCell(content: string, width: number): string {
	const clipped = truncateToWidth(content, Math.max(0, width), "");
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function keyList(keys: readonly string[]): string {
	return [...new Set(keys)].join("/");
}

function configuredKeys(
	keybindings: KeybindingsManager | undefined,
	action: Parameters<KeybindingsManager["getKeys"]>[0],
	fallback: readonly string[],
): string[] {
	return keybindings?.getKeys(action) ?? [...fallback];
}

function matchesFixedKey(data: string, keys: readonly KeyId[]): boolean {
	return keys.some((key) => matchesKey(data, key));
}

function packHintSegments(segments: readonly string[], width: number): string[] {
	if (width <= 0) return [""];
	const separator = " · ";
	const lines: string[] = [];
	let line = "";
	for (const segment of segments) {
		if (!line) {
			line = truncateToWidth(segment, width, "");
			continue;
		}
		const candidate = `${line}${separator}${segment}`;
		if (visibleWidth(candidate) <= width) {
			line = candidate;
			continue;
		}
		lines.push(line);
		line = truncateToWidth(segment, width, "");
	}
	if (line || lines.length === 0) lines.push(line);
	return lines;
}

interface QueueControls {
	followUp: string;
	previous: string;
	next: string;
	toggleLane: string;
	remove: string;
	submit: string;
	save: string;
	cancel: string;
}

interface QueueModes {
	steer: QueueMode;
	followUp: QueueMode;
}

/** A queue row with session drafts applied for display and navigation. */
interface TimelineItem extends QueuedMessage<ImageContent> {
	removed: boolean;
	movedLane: boolean;
	held: boolean;
	command: QueuedCommand | undefined;
}

class QueueControlHintWidget implements Component {
	private readonly controls: QueueControls;
	private readonly editingLane: QueueLane | undefined;
	private readonly idle: boolean;
	private readonly queueLength: number;
	private readonly theme: Theme;

	constructor(options: {
		controls: QueueControls;
		editingLane: QueueLane | undefined;
		idle: boolean;
		queueLength: number;
		theme: Theme;
	}) {
		this.controls = options.controls;
		this.editingLane = options.editingLane;
		this.idle = options.idle;
		this.queueLength = options.queueLength;
		this.theme = options.theme;
	}

	render(width: number): string[] {
		let segments: string[];
		if (this.editingLane) {
			const destination = this.editingLane === "steer" ? "follow-up" : "steer";
			segments = [
				`${this.controls.previous} prev`,
				`${this.controls.next} next`,
				`${this.controls.toggleLane} ${laneLabel(this.editingLane)} → ${destination}`,
				`${this.controls.remove} remove`,
				`${this.controls.save} save`,
				`${this.controls.cancel} cancel`,
			];
		} else {
			const followUpAction = this.idle ? "send now (follow-up when busy)" : "queue follow-up";
			segments = [
				`${this.controls.followUp} ${followUpAction}`,
				`${this.controls.previous} edit queued row${this.queueLength > 0 ? ` (${this.queueLength})` : ""}`,
			];
		}
		return packHintSegments(segments, width).map((line) => this.theme.fg("dim", line));
	}

	invalidate(): void {}
}

class QueueTimelineWidget implements Component {
	private readonly items: TimelineItem[];
	private readonly editingId: string | undefined;
	private readonly renderInlineEditor: InlineEditorRenderer | undefined;
	private readonly paused: boolean;
	private readonly modes: QueueModes;
	private readonly controls: QueueControls;
	private readonly theme: Theme;

	constructor(options: {
		items: TimelineItem[];
		editingId: string | undefined;
		renderInlineEditor: InlineEditorRenderer | undefined;
		paused: boolean;
		modes: QueueModes;
		controls: QueueControls;
		theme: Theme;
	}) {
		this.items = options.items;
		this.editingId = options.editingId;
		this.renderInlineEditor = options.renderInlineEditor;
		this.paused = options.paused;
		this.modes = options.modes;
		this.controls = options.controls;
		this.theme = options.theme;
	}

	render(width: number): string[] {
		const steering = this.items.filter((item) => item.lane === "steer");
		const followUps = this.items.filter((item) => item.lane === "followUp");
		if (width < 28) {
			const counts = [
				this.theme.fg("accent", `S${steering.length}`),
				this.theme.fg("warning", `F${followUps.length}`),
			].join(" ");
			const summary = `queued ${counts}${this.paused ? " paused" : ""}`;
			return [truncateToWidth(summary, width, "")];
		}

		const lines: string[] = [];
		if (steering.length > 0) this.renderLaneBox(lines, "steer", steering, width);
		if (followUps.length > 0) this.renderLaneBox(lines, "followUp", followUps, width);
		return lines;
	}

	private renderLaneBox(
		lines: string[],
		lane: QueueLane,
		items: TimelineItem[],
		width: number,
	): void {
		const color = laneColor(lane);
		const border = (text: string) => this.theme.fg(color, text);
		const laneHeld = items.some((item) => item.held);
		const stage = lane === "steer" ? "next turn" : "after this run";
		const state = this.paused ? "paused" : laneHeld ? "held while editing" : stage;
		const name = lane === "steer" ? "steering queue" : "follow-ups";
		const fullTitle = ` ${name} (${items.length}) · ${state} `;
		const shortTitle = ` ${name} (${items.length}) `;
		const title = visibleWidth(fullTitle) + 2 <= width ? fullTitle : shortTitle;
		const topFill = "─".repeat(Math.max(0, width - visibleWidth(title) - 2));
		lines.push(border(`┌${title}${topFill}┐`));
		const cellWidth = width - 4;

		for (const item of items) this.renderItem(lines, item, items, cellWidth, border);

		const selectedHere = items.some((item) => item.id === this.editingId);
		const help = this.editingId
			? selectedHere
				? `${this.controls.previous} prev · ${this.controls.next} next · ${this.controls.toggleLane} lane · ${this.controls.save} save · ${this.controls.cancel} cancel`
				: `${this.controls.previous}/${this.controls.next} move here · ${this.controls.cancel} cancel`
			: this.paused
				? `${this.controls.submit} resume · ${this.controls.previous} edit · ${this.controls.cancel} keep paused`
				: lane === "steer"
					? `${this.controls.submit} steer/send next · ${this.controls.previous} edit`
					: `${this.controls.followUp} add follow-up · ${this.controls.submit} send next · ${this.controls.previous} edit`;
		lines.push(`${border("│")} ${fitCell(this.theme.fg("dim", help), cellWidth)} ${border("│")}`);
		lines.push(border(`└${"─".repeat(width - 2)}┘`));
	}

	private renderItem(
		lines: string[],
		item: TimelineItem,
		laneItems: TimelineItem[],
		cellWidth: number,
		border: (text: string) => string,
	): void {
		const selected = item.id === this.editingId;
		const head = laneItems[0]?.id === item.id;
		const armed = this.modes[item.lane] === "all" || head;
		const color = laneColor(item.lane);

		if (!selected) {
			if (item.removed) {
				const prefix = this.theme.fg("error", "✕ ");
				const body = this.theme.fg("dim", `${compactText(item)} · removed on save`);
				lines.push(`${border("│")} ${fitCell(`${prefix}${body}`, cellWidth)} ${border("│")}`);
				return;
			}
			const marker = item.held || (this.paused && armed)
				? "⏸"
				: item.command
					? "⚙"
					: item.lane === "followUp"
						? "○"
						: armed
							? "▶"
							: "»";
			const prefix = this.theme.fg(color, `${marker} `);
			const moved = item.movedLane ? this.theme.fg("dim", " · moves here on save") : "";
			const commandNote = item.command && !item.movedLane ? this.theme.fg("dim", " · runs when idle") : "";
			const body = this.theme.fg("muted", compactText(item));
			lines.push(`${border("│")} ${fitCell(`${prefix}${body}${commandNote}${moved}`, cellWidth)} ${border("│")}`);
			return;
		}

		const prefixText = "› ";
		const prefixWidth = visibleWidth(prefixText);
		const editorWidth = Math.max(1, cellWidth - prefixWidth);
		const editorLines = this.renderInlineEditor?.(editorWidth) ?? [item.text];
		for (const [index, editorLine] of editorLines.entries()) {
			const prefix = index === 0 ? this.theme.fg(color, prefixText) : " ".repeat(prefixWidth);
			lines.push(`${border("│")} ${fitCell(`${prefix}${editorLine}`, cellWidth)} ${border("│")}`);
		}
		const notes: string[] = [];
		if (item.removed) notes.push(`removed on save · ${this.controls.remove} undoes`);
		else if (item.movedLane) notes.push(`moves here on save · ${this.controls.toggleLane} undoes`);
		if (item.command && !item.removed) notes.push(`command row · runs when idle`);
		if (item.images.length > 0) {
			notes.push(`${item.images.length} image${item.images.length === 1 ? "" : "s"} preserved`);
		}
		for (const note of notes) {
			lines.push(`${border("│")} ${fitCell(this.theme.fg("dim", `${" ".repeat(prefixWidth)}↳ ${note}`), cellWidth)} ${border("│")}`);
		}
	}

	invalidate(): void {}
}

function userContent(item: QueuedMessage<ImageContent>): string | (TextContent | ImageContent)[] {
	if (item.images.length === 0) return item.text;
	return [{ type: "text", text: item.text }, ...item.images];
}

function itemCommand(
	item: Pick<QueuedMessage<ImageContent>, "text" | "images">,
	commands: readonly SlashCommandInfo[],
): QueuedCommand | undefined {
	// Treat an image-bearing row as a message so executing a command can never
	// silently discard its attachments.
	return item.images.length === 0 ? parseQueuedCommand(item.text, commands) : undefined;
}

export default function queueSteerExtension(pi: ExtensionAPI) {
	const queue = new DeliveryQueue<ImageContent>();
	let editSession: QueueEditSession<ImageContent> | undefined;
	let activeContext: ExtensionContext | undefined;
	let renderInlineEditor: InlineEditorRenderer | undefined;
	let editorInstallTimer: ReturnType<typeof setTimeout> | undefined;
	let baseEditorFactory: EditorFactory | undefined;
	let baseEditorFactoryCaptured = false;
	let reloadSubmitTimer: ReturnType<typeof setTimeout> | undefined;
	let commandContinuationTimer: ReturnType<typeof setTimeout> | undefined;
	let renderingInline = false;
	let paused = false;
	let settingsManager: SettingsManager | undefined;
	let activeKeybindings: KeybindingsManager | undefined;
	let blockingActivity: "compact" | "auto-compact" | "reload" | "extension-command" | undefined;
	let compactionFinishTimer: ReturnType<typeof setTimeout> | undefined;
	let nativeCompactionInput: "none" | "pending" | "running" = "none";
	const isCompacting = (): boolean => blockingActivity === "compact" || blockingActivity === "auto-compact";
	const trackNativeCompactionSubmission = (
		text: string,
		behavior: "submit" | "followUp" = "submit",
	): void => {
		if (isCompacting() && queuesDuringCompaction(text, pi.getCommands(), behavior)) {
			nativeCompactionInput = "pending";
		}
	};
	// Pi's own editor submit handler, captured by the submit guard. Replaying text
	// through it is the only public route to the built-in /reload.
	let tuiSubmit: ((text: string) => void) | undefined;

	const queueModes = (): QueueModes => ({
		steer: settingsManager?.getSteeringMode() ?? "one-at-a-time",
		followUp: settingsManager?.getFollowUpMode() ?? "one-at-a-time",
	});

	const queueControls = (): QueueControls => {
		const followUpKeys = configuredKeys(activeKeybindings, "app.message.followUp", ["alt+enter"]);
		const submitKeys = configuredKeys(activeKeybindings, "tui.input.submit", ["enter"]);
		return {
			followUp: keyList(followUpKeys) || "unbound",
			previous: keyList(configuredKeys(activeKeybindings, "app.message.dequeue", ["alt+up"])) || "unbound",
			next: keyList(NEXT_ROW_KEYS),
			toggleLane: keyList(TOGGLE_LANE_KEYS),
			remove: keyList(REMOVE_ROW_KEYS),
			submit: keyList(submitKeys) || "unbound",
			save: keyList(["enter", ...submitKeys, ...followUpKeys]),
			cancel: keyList(configuredKeys(activeKeybindings, "app.interrupt", ["escape"])) || "unbound",
		};
	};

	const pauseAfterPreparationFailure = (ctx: ExtensionContext, lane: QueueLane, error: unknown): void => {
		paused = true;
		renderQueue(ctx);
		ctx.ui.notify(
			`Could not prepare queued ${laneLabel(lane)}; queue paused: ${error instanceof Error ? error.message : String(error)}`,
			"error",
		);
	};

	const laneIsHeld = (lane: QueueLane): boolean => {
		if (!editSession) return false;
		const mode = queueModes()[lane];
		if (mode === "all") return editSession.touchesLane(queue, lane);
		const head = queue.peek(lane);
		return !!head && editSession.touches(head.id);
	};

	/**
	 * Queue rows with session drafts applied, in visual timeline order.
	 *
	 * Rows keep their FIFO position; rows re-laned in the current session
	 * preview at their destination lane's tail, matching where commit puts
	 * them. Held flags follow dispatch truth: they reflect each row's
	 * *committed* lane, so an uncommitted lane draft never changes delivery.
	 */
	const timelineItems = (): TimelineItem[] => {
		const modes = queueModes();
		const commands = pi.getCommands();
		const heldLane: Record<QueueLane, boolean> = {
			steer: laneIsHeld("steer"),
			followUp: laneIsHeld("followUp"),
		};
		const heads: Record<QueueLane, string | undefined> = {
			steer: queue.peek("steer")?.id,
			followUp: queue.peek("followUp")?.id,
		};
		const decorated = queue.snapshot().map((item): TimelineItem => {
			const lane = editSession?.laneFor(item.id) ?? item.lane;
			const text = editSession?.textFor(item.id) ?? item.text;
			const images = editSession?.imagesFor(item.id) ?? item.images;
			return {
				...item,
				text,
				images,
				lane,
				removed: editSession?.isRemoved(item.id) ?? false,
				movedLane: lane !== item.lane,
				held: heldLane[item.lane] && (modes[item.lane] === "all" || heads[item.lane] === item.id),
				command: itemCommand({ text, images }, commands),
			};
		});
		return [
			...decorated.filter((item) => item.lane === "steer" && !item.movedLane),
			...decorated.filter((item) => item.lane === "steer" && item.movedLane),
			...decorated.filter((item) => item.lane === "followUp" && !item.movedLane),
			...decorated.filter((item) => item.lane === "followUp" && item.movedLane),
		];
	};

	const renderQueue = (ctx: ExtensionContext): void => {
		activeContext = ctx;
		if (queue.length === 0) paused = false;
		if (ctx.mode !== "tui") {
			ctx.ui.setWidget(WIDGET_ID, undefined);
			ctx.ui.setWidget(HINT_WIDGET_ID, undefined);
			return;
		}

		const controls = queueControls();
		const editingLane = editSession
			? editSession.laneFor(editSession.selectedId) ?? queue.get(editSession.selectedId)?.lane
			: undefined;
		ctx.ui.setWidget(
			HINT_WIDGET_ID,
			(_tui, theme) => new QueueControlHintWidget({
				controls,
				editingLane,
				idle: ctx.isIdle(),
				queueLength: queue.length,
				theme,
			}),
			{ placement: "belowEditor" },
		);

		if (queue.length === 0) {
			ctx.ui.setWidget(WIDGET_ID, undefined);
			return;
		}

		const items = timelineItems();
		ctx.ui.setWidget(
			WIDGET_ID,
			(_tui, theme) => new QueueTimelineWidget({
				items,
				editingId: editSession?.selectedId,
				renderInlineEditor,
				paused,
				modes: queueModes(),
				controls,
				theme,
			}),
		);
	};

	const dispatchLaneAtBoundary = (ctx: ExtensionContext, lane: QueueLane): boolean => {
		activeContext = ctx;
		if (paused || blockingActivity || nativeCompactionInput === "pending" || laneIsHeld(lane)) {
			renderQueue(ctx);
			return false;
		}
		const mode = queueModes()[lane];
		const headId = queue.peek(lane)?.id;
		const commands = pi.getCommands();
		const items = queue.shiftWhile(lane, (item) => (
			!itemCommand(item, commands) && (mode === "all" || item.id === headId)
		));
		if (items.length === 0) {
			renderQueue(ctx);
			return false;
		}
		let prepared: QueuedMessage<ImageContent>[];
		try {
			prepared = items.map((item) => ({
				...item,
				text: expandQueuedInput(item.text, commands, {
					preserveExtensionCommand: item.images.length > 0,
				}),
			}));
		} catch (error) {
			queue.prependMany(items);
			pauseAfterPreparationFailure(ctx, lane, error);
			return false;
		}
		renderQueue(ctx);
		let submitted = 0;
		try {
			for (const item of prepared) {
				pi.sendUserMessage(userContent(item), { deliverAs: lane });
				submitted += 1;
			}
			// The public send API is fire-and-forget. Once invoked, do not infer
			// rejection from aggregate queue timing: a delayed preflight could
			// otherwise accept the original after we restored and duplicate it.
			return true;
		} catch (error) {
			queue.prependMany(items.slice(submitted));
			renderQueue(ctx);
			ctx.ui.notify(
				`Could not deliver queued ${laneLabel(lane)}: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
			return false;
		}
	};

	// Execute the command row at the lane head. Only called when the agent is idle.
	const executeCommandRow = (ctx: ExtensionContext, lane: QueueLane): boolean => {
		const next = queue.peek(lane);
		if (!next) return false;
		const command = itemCommand(next, pi.getCommands());
		if (!command) return false;
		const submit = tuiSubmit;
		if (command.kind === "reload" && !submit) {
			paused = true;
			renderQueue(ctx);
			ctx.ui.notify("Could not run queued /reload; queue paused because no interactive submit handler is available", "error");
			return false;
		}
		if (command.kind === "extension" && !supportsExtensionCommandDispatch(VERSION)) {
			paused = true;
			renderQueue(ctx);
			ctx.ui.notify(
				`Queued /${command.name} needs Pi 1.5.0 command dispatch (current: ${VERSION}); queue paused`,
				"error",
			);
			return false;
		}
		queue.shift(lane);
		paused = false;
		renderQueue(ctx);
		if (command.kind === "compact") {
			startCompaction(ctx, command.instructions);
			return true;
		}
		if (command.kind === "reload") {
			blockingActivity = "reload";
			// Defer so the extension runtime is never torn down from inside this handler.
			reloadSubmitTimer = setTimeout(() => {
				reloadSubmitTimer = undefined;
				submit?.("/reload");
			}, 0);
			return true;
		}

		// Pi 1.5.0's public expansion path dispatches registered commands. Keep
		// the queue blocked through the current microtask turn: a handler that
		// immediately starts a Pi turn gets normal lifecycle scheduling, while a
		// no-turn handler releases the next row on the following timer tick.
		blockingActivity = "extension-command";
		try {
			pi.sendUserMessage(next.text.trim(), { expandPromptTemplates: true });
		} catch (error) {
			blockingActivity = undefined;
			queue.prepend(next);
			paused = true;
			renderQueue(ctx);
			ctx.ui.notify(
				`Could not dispatch queued /${command.name}; queue paused: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
			return false;
		}
		commandContinuationTimer = setTimeout(() => {
			commandContinuationTimer = undefined;
			if (blockingActivity === "extension-command") blockingActivity = undefined;
			const current = activeContext ?? ctx;
			renderQueue(current);
			if (!paused && !editSession && current.isIdle()) dispatchFromIdle(current);
		}, 0);
		return true;
	};

	const sendHeadMessage = (ctx: ExtensionContext, lane: QueueLane, deliverAs?: QueueLane): boolean => {
		const head = queue.peek(lane);
		if (!head) return false;
		let prepared: QueuedMessage<ImageContent>;
		try {
			prepared = {
				...head,
				text: expandQueuedInput(head.text, pi.getCommands(), {
					preserveExtensionCommand: head.images.length > 0,
				}),
			};
		} catch (error) {
			pauseAfterPreparationFailure(ctx, lane, error);
			return false;
		}
		queue.shift(lane);
		paused = false;
		renderQueue(ctx);
		try {
			pi.sendUserMessage(userContent(prepared), deliverAs ? { deliverAs } : undefined);
			return true;
		} catch (error) {
			queue.prepend(head);
			renderQueue(ctx);
			ctx.ui.notify(
				`Could not send queued ${laneLabel(lane)}: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
			return false;
		}
	};

	const dispatchFromIdle = (ctx: ExtensionContext): boolean => {
		activeContext = ctx;
		if (blockingActivity || nativeCompactionInput !== "none") {
			renderQueue(ctx);
			return false;
		}
		const lane: QueueLane | undefined = queue.laneLength("steer") > 0
			? "steer"
			: queue.laneLength("followUp") > 0
				? "followUp"
				: undefined;
		if (!lane || laneIsHeld(lane)) {
			renderQueue(ctx);
			return false;
		}
		const head = queue.peek(lane);
		if (head && itemCommand(head, pi.getCommands())) return executeCommandRow(ctx, lane);
		return sendHeadMessage(ctx, lane);
	};

	const finishCompaction = (ctx: ExtensionContext): void => {
		if (!isCompacting()) return;
		blockingActivity = undefined;
		renderQueue(ctx);
		if (compactionFinishTimer) clearTimeout(compactionFinishTimer);
		compactionFinishTimer = setTimeout(() => {
			compactionFinishTimer = undefined;
			const current = activeContext ?? ctx;
			if (!paused && !editSession && current.isIdle()) dispatchFromIdle(current);
		}, 0);
	};

	const startCompaction = (ctx: ExtensionContext, instructions: string | undefined): void => {
		blockingActivity = "compact";
		nativeCompactionInput = "none";
		ctx.compact({
			customInstructions: instructions,
			onComplete: () => finishCompaction(ctx),
			onError: () => finishCompaction(ctx),
		});
	};

	const deferCommand = (ctx: ExtensionContext, text: string): void => {
		queue.enqueue("followUp", text);
		paused = false;
		renderQueue(ctx);
	};

	const deferExtensionCommand = (ctx: ExtensionContext, lane: QueueLane, text: string): void => {
		queue.enqueue(lane, text);
		paused = false;
		renderQueue(ctx);
	};

	const sendFollowUpNow = (ctx: ExtensionContext): boolean => {
		const head = queue.peek("followUp");
		if (!head) return false;
		const headCommand = itemCommand(head, pi.getCommands());
		if (headCommand) {
			if (blockingActivity === "reload" || !ctx.isIdle()) {
				const name = headCommand.kind === "extension" ? headCommand.name : headCommand.kind;
				ctx.ui.notify(`Queued /${name} runs when the agent is idle`, "info");
				return false;
			}
			return executeCommandRow(ctx, "followUp");
		}
		return sendHeadMessage(ctx, "followUp", ctx.isIdle() ? undefined : "steer");
	};

	const finishEditing = (
		ctx: ExtensionContext,
		save: boolean,
		text = ctx.ui.getEditorText(),
		images?: readonly ImageContent[],
	): void => {
		const session = editSession;
		if (!session) return;
		const result = save ? session.commit(queue, text, images) : undefined;

		editSession = undefined;
		ctx.ui.setEditorText(session.composerDraft);
		if (result?.removed) {
			ctx.ui.notify(`Removed ${result.removed} queued message${result.removed === 1 ? "" : "s"}`, "info");
		}
		if (result?.moved) {
			ctx.ui.notify(`Moved ${result.moved} queued message${result.moved === 1 ? "" : "s"} to the other lane`, "info");
		}
		renderQueue(ctx);

		// A pinned head may have let the agent settle while it was edited.
		if (ctx.isIdle() && !paused && !blockingActivity) dispatchFromIdle(ctx);
	};

	const selectQueueItem = (ctx: ExtensionContext, direction: "previous" | "next"): void => {
		activeContext = ctx;
		if (queue.length === 0) {
			ctx.ui.notify("No queued messages to edit", "info");
			return;
		}

		if (!editSession) {
			const composerDraft = ctx.ui.getEditorText();
			const selectedId = queue.mostRecentId();
			const selected = selectedId ? queue.get(selectedId) : undefined;
			if (!selected) return;
			editSession = new QueueEditSession(selected, composerDraft);
			ctx.ui.setEditorText(selected.text);
			renderQueue(ctx);
			return;
		}

		// Navigate the visual timeline so movement matches what is on screen
		// even while a lane draft previews a row inside the other box.
		const session = editSession;
		const ordered = timelineItems();
		const currentText = ctx.ui.getEditorText();
		const index = ordered.findIndex((item) => item.id === session.selectedId);
		const selectedId = direction === "previous"
			? index <= 0
				? ordered.at(-1)?.id
				: ordered[index - 1]?.id
			: index === -1 || index === ordered.length - 1
				? ordered[0]?.id
				: ordered[index + 1]?.id;
		const selected = selectedId ? queue.get(selectedId) : undefined;
		if (!selected) return;
		const selectedText = session.select(selected, currentText);
		ctx.ui.setEditorText(selectedText);
		renderQueue(ctx);
	};

	const installEditor = (ctx: ExtensionContext): void => {
		if (ctx.mode !== "tui") return;

		const previousFactory = ctx.ui.getEditorComponent();
		const features = editorFeatures(previousFactory);
		if (features.has(QUEUE_STEER_FEATURE)) return;

		const factory = ((tui, theme, keybindings) => {
			activeKeybindings = keybindings;
			const editor = previousFactory?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
			installSubmitGuard(editor, ctx);
			const handleInput = editor.handleInput.bind(editor);
			const renderEditor = editor.render.bind(editor);
			const isShowingAutocomplete = (): boolean => {
				const candidate = editor as typeof editor & { isShowingAutocomplete?: () => boolean };
				return candidate.isShowingAutocomplete?.() ?? false;
			};

			renderInlineEditor = (width: number): string[] => {
				renderingInline = true;
				try {
					const candidate = editor as typeof editor & { getPaddingX?: () => number };
					const paddingX = candidate.getPaddingX?.() ?? 0;
					return extractInlineEditorLines(renderEditor(width), paddingX);
				} finally {
					renderingInline = false;
				}
			};

			const embedsWorkingStatus = "embedWorkingStatus" in editor && editor.embedWorkingStatus === true;
			editor.render = (width: number): string[] => {
				if (!editSession || renderingInline) return renderEditor(width);
				return embedsWorkingStatus ? extractEmbeddedStatusBorder(renderEditor(width)) : [];
			};

			editor.handleInput = (data: string): void => {
				if (editSession) {
					if (keybindings.matches(data, "app.message.dequeue")) {
						selectQueueItem(ctx, "previous");
						return;
					}
					if (matchesFixedKey(data, NEXT_ROW_KEYS)) {
						selectQueueItem(ctx, "next");
						return;
					}
					if (matchesFixedKey(data, REMOVE_ROW_KEYS)) {
						editSession.toggleRemoved(editSession.selectedId);
						renderQueue(ctx);
						return;
					}
					if (matchesFixedKey(data, TOGGLE_LANE_KEYS)) {
						editSession.toggleLane(editSession.selectedId);
						renderQueue(ctx);
						return;
					}
					if (keybindings.matches(data, "app.interrupt") && !isShowingAutocomplete()) {
						finishEditing(ctx, false);
						return;
					}
					if (keybindings.matches(data, "app.message.followUp")) {
						finishEditing(ctx, true);
						return;
					}
					if (
						(matchesKey(data, "enter") || keybindings.matches(data, "tui.input.submit"))
						&& !isShowingAutocomplete()
					) {
						finishEditing(ctx, true);
						return;
					}
				}

				if (keybindings.matches(data, "app.message.followUp")) {
					const text = (editor.getExpandedText?.() ?? editor.getText()).trim();
					const command = parseQueuedCommand(text, pi.getCommands());
					// Pi checks extension commands before emitting input. Capture the
					// configured follow-up action here so a busy command cannot run early.
					if (command?.kind === "extension" && (isCompacting() || !ctx.isIdle())) {
						deferExtensionCommand(ctx, "followUp", text);
						editor.addToHistory?.(text);
						editor.setText("");
						return;
					}
					if (isCompacting() && command) {
						deferCommand(ctx, text);
						editor.addToHistory?.(text);
						editor.setText("");
						return;
					}
					trackNativeCompactionSubmission(text, "followUp");
				}

				if (queue.length > 0 && keybindings.matches(data, "app.message.dequeue")) {
					selectQueueItem(ctx, "previous");
					return;
				}
				if (
					queue.length > 0 &&
					!ctx.isIdle() &&
					keybindings.matches(data, "app.interrupt") &&
					!isShowingAutocomplete()
				) {
					paused = true;
					ctx.abort();
					renderQueue(ctx);
					return;
				}
				if (
					queue.length > 0 &&
					!editor.getText().trim() &&
					keybindings.matches(data, "tui.input.submit")
				) {
					if (isCompacting()) {
						ctx.ui.notify("Queued messages will run after compaction finishes", "info");
						return;
					}
					if (paused) {
						paused = false;
						if (ctx.isIdle()) dispatchFromIdle(ctx);
						else renderQueue(ctx);
						return;
					}
					if (queue.laneLength("followUp") > 0) {
						sendFollowUpNow(ctx);
						return;
					}
				}
				handleInput(data);
			};
			return editor;
		}) as ComposedEditorFactory;
		factory[EDITOR_FEATURES] = new Set([...features, QUEUE_STEER_FEATURE]);
		// Preserve the factory from before this runtime's first wrapper. A later
		// unmarked composer may itself close over our wrapper; restoring that on
		// reload would carry stale submit guards into the replacement runtime.
		if (!baseEditorFactoryCaptured) {
			baseEditorFactory = previousFactory;
			baseEditorFactoryCaptured = true;
		}
		ctx.ui.setEditorComponent(factory);
		renderQueue(ctx);
	};

	const installSubmitGuard = (editor: EditorComponent, ctx: ExtensionContext): void => {
		const guarded = editor as EditorComponent & { [SUBMIT_GUARD]?: boolean };
		if (guarded[SUBMIT_GUARD]) return;
		guarded[SUBMIT_GUARD] = true;
		let innerSubmit = editor.onSubmit;
		if (innerSubmit) tuiSubmit = innerSubmit;
		const wrappedSubmit = (text: string) => {
			const command = parseQueuedCommand(text, pi.getCommands());
			if (
				!editSession
				&& command?.kind === "extension"
				&& (isCompacting() || !ctx.isIdle())
			) {
				deferExtensionCommand(ctx, "steer", text);
				editor.addToHistory?.(text);
				editor.setText("");
				return;
			}
			if (!editSession && command && isCompacting()) {
				deferCommand(ctx, text);
				editor.addToHistory?.(text);
				editor.setText("");
				return;
			}
			if (command?.kind === "compact" && !editSession) {
				editor.addToHistory?.(text);
				editor.setText("");
				startCompaction(ctx, command.instructions);
				return;
			}
			if (command?.kind === "reload" && !editSession && (blockingActivity === "reload" || !ctx.isIdle())) {
				queue.enqueue("followUp", text, []);
				paused = false;
				renderQueue(ctx);
				return;
			}
			if (!editSession) trackNativeCompactionSubmission(text);
			innerSubmit?.(text);
		};
		Object.defineProperty(editor, "onSubmit", {
			configurable: true,
			enumerable: true,
			get: () => wrappedSubmit,
			set: (fn: ((text: string) => void) | undefined) => {
				innerSubmit = fn;
				if (fn) tuiSubmit = fn;
			},
		});
	};

	const scheduleEditorInstall = (ctx: ExtensionContext): void => {
		if (editorInstallTimer) clearTimeout(editorInstallTimer);
		editorInstallTimer = setTimeout(() => {
			editorInstallTimer = undefined;
			installEditor(ctx);
		}, 0);
	};

	pi.on("session_start", (event, ctx) => {
		activeContext = ctx;
		settingsManager = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: ctx.isProjectTrusted() });
		ctx.ui.setWidget(WIDGET_ID, undefined);
		ctx.ui.setWidget(HINT_WIDGET_ID, undefined);
		restoreReloadStash(event.reason, ctx);
		installEditor(ctx);
		scheduleEditorInstall(ctx);
		renderQueue(ctx);
	});

	// Recompose after late-installed editor chrome, such as pi-session-hud.
	pi.on("agent_start", async (_event, ctx) => {
		installEditor(ctx);
		scheduleEditorInstall(ctx);
		await settingsManager?.reload();
		renderQueue(ctx);
	});

	pi.on("input", (event, ctx) => {
		if (ctx.mode !== "tui" || event.source !== "interactive") return { action: "continue" };
		activeContext = ctx;

		// Safety net for editor wrappers installed after ours: an editing submit
		// always saves in place and never changes the row's delivery lane.
		if (editSession) {
			finishEditing(ctx, true, event.text, event.images);
			return { action: "handled" };
		}

		const command = parseQueuedCommand(event.text, pi.getCommands());
		if (event.streamingBehavior === "steer" || event.streamingBehavior === "followUp") {
			queue.enqueue(event.streamingBehavior, event.text, event.images);
			paused = false;
			renderQueue(ctx);
			return { action: "handled" };
		}

		// Alt+Enter can bypass Pi's built-in command dispatch while idle.
		if (event.streamingBehavior === undefined && command && (event.images?.length ?? 0) === 0 && ctx.isIdle()) {
			queue.enqueue("followUp", event.text, event.images ?? []);
			paused = false;
			renderQueue(ctx);
			dispatchFromIdle(ctx);
			return { action: "handled" };
		}

		return { action: "continue" };
	});

	pi.on("session_before_compact", (event, ctx) => {
		activeContext = ctx;
		if (blockingActivity || event.reason === "manual") return;
		blockingActivity = "auto-compact";
		nativeCompactionInput = "none";
		renderQueue(ctx);
	});

	pi.on("session_compact", (_event, ctx) => finishCompaction(ctx));
	pi.on("session_compact_failed", (_event, ctx) => finishCompaction(ctx));

	pi.on("turn_start", (_event, ctx) => {
		activeContext = ctx;
		if (nativeCompactionInput === "pending") nativeCompactionInput = "running";
	});

	pi.on("turn_end", async (event, ctx) => {
		activeContext = ctx;
		if (event.message.role === "assistant" && event.message.stopReason === "aborted") {
			if (queue.length > 0 && blockingActivity !== "compact") paused = true;
			renderQueue(ctx);
			return;
		}
		if (paused) return;
		await dispatchLaneAtBoundary(ctx, "steer");
	});

	// Pi checks its native queues again after extension agent_end handlers.
	// Feeding one item (or an all-mode batch) here preserves native follow-up
	// continuation semantics without relinquishing later editable rows early.
	pi.on("agent_end", async (event, ctx) => {
		activeContext = ctx;
		if (paused) return;
		const lastMessage = event.messages.at(-1);
		if (
			lastMessage?.role === "assistant"
			&& (
				lastMessage.stopReason === "length"
				|| lastMessage.stopReason === "error"
				|| isContextOverflow(lastMessage, ctx.model?.contextWindow ?? 0)
			)
		) {
			// Pi decides whether to retry or auto-compact only after agent_end.
			// Injecting a follow-up here would start it first and hide that signal.
			return;
		}
		if (queue.laneLength("steer") > 0) {
			await dispatchLaneAtBoundary(ctx, "steer");
			return;
		}
		await dispatchLaneAtBoundary(ctx, "followUp");
	});

	pi.on("agent_settled", (_event, ctx) => {
		activeContext = ctx;
		if (nativeCompactionInput === "pending") return;
		nativeCompactionInput = "none";
		renderQueue(ctx);
		if (!paused && !editSession && ctx.isIdle()) dispatchFromIdle(ctx);
	});

	pi.on("session_shutdown", (event) => {
		if (event.reason === "reload" && queue.length > 0) {
			const stash: ReloadStash = { paused, rows: queue.snapshot() };
			globalThis.__tmustierPiQueueSteerReloadStash = stash;
		} else {
			globalThis.__tmustierPiQueueSteerReloadStash = undefined;
		}
		if (editorInstallTimer) clearTimeout(editorInstallTimer);
		if (reloadSubmitTimer) clearTimeout(reloadSubmitTimer);
		if (commandContinuationTimer) clearTimeout(commandContinuationTimer);
		if (compactionFinishTimer) clearTimeout(compactionFinishTimer);
		if (activeContext?.hasUI) {
			const currentFactory = activeContext.ui.getEditorComponent();
			if (
				baseEditorFactoryCaptured
				&& currentFactory
				&& editorFeatures(currentFactory).has(QUEUE_STEER_FEATURE)
			) {
				activeContext.ui.setEditorComponent(baseEditorFactory);
			}
			activeContext.ui.setWidget(WIDGET_ID, undefined);
			activeContext.ui.setWidget(HINT_WIDGET_ID, undefined);
		}
		activeContext = undefined;
		renderInlineEditor = undefined;
		editorInstallTimer = undefined;
		baseEditorFactory = undefined;
		baseEditorFactoryCaptured = false;
		reloadSubmitTimer = undefined;
		commandContinuationTimer = undefined;
		compactionFinishTimer = undefined;
		editSession = undefined;
		settingsManager = undefined;
		activeKeybindings = undefined;
		paused = false;
		blockingActivity = undefined;
		nativeCompactionInput = "none";
		tuiSubmit = undefined;
		queue.clear();
	});

	/** Re-adopt committed queue state after Pi's in-process runtime swap. */
	function restoreReloadStash(reason: string, ctx: ExtensionContext): void {
		const stash = globalThis.__tmustierPiQueueSteerReloadStash;
		globalThis.__tmustierPiQueueSteerReloadStash = undefined;
		if (!stash || reason !== "reload" || stash.rows.length === 0) return;
		queue.restore(stash.rows);
		paused = stash.paused;
		ctx.ui.notify(`Restored ${stash.rows.length} queued row${stash.rows.length === 1 ? "" : "s"} after reload`, "info");
		setTimeout(() => {
			const current = activeContext;
			if (current && !paused && !editSession && queue.length > 0 && current.isIdle()) {
				dispatchFromIdle(current);
			}
		}, 0);
	}
}
