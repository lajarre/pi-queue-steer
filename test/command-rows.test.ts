import assert from "node:assert/strict";
import test from "node:test";
import type { SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { DeliveryQueue, parseQueuedCommand, type QueuedMessage } from "../queue-state.ts";

function extensionCommand(name: string): SlashCommandInfo {
	return {
		name,
		source: "extension",
		sourceInfo: { path: "/extension.ts", source: "test", scope: "temporary", origin: "top-level" },
	};
}

test("parses /compact with and without instructions", () => {
	assert.deepEqual(parseQueuedCommand("/compact"), { kind: "compact" });
	assert.deepEqual(parseQueuedCommand("  /compact  "), { kind: "compact" });
	assert.deepEqual(parseQueuedCommand("/compact keep the API notes"), {
		kind: "compact",
		instructions: "keep the API notes",
	});
	assert.deepEqual(parseQueuedCommand("/compact   "), { kind: "compact" });
});

test("parses /reload exactly", () => {
	assert.deepEqual(parseQueuedCommand("/reload"), { kind: "reload" });
	assert.deepEqual(parseQueuedCommand(" /reload "), { kind: "reload" });
	assert.equal(parseQueuedCommand("/reload now"), undefined);
});

test("recognizes only extension commands in the current Pi registry", () => {
	const commands: SlashCommandInfo[] = [
		extensionCommand("retro"),
		{ ...extensionCommand("review"), source: "prompt" },
	];
	assert.deepEqual(parseQueuedCommand("/retro focus on testing", commands), {
		kind: "extension",
		name: "retro",
	});
	assert.deepEqual(parseQueuedCommand("  /retro  keep arguments  ", commands), {
		kind: "extension",
		name: "retro",
	});
	assert.equal(parseQueuedCommand("/retro\tfocus", commands), undefined);
	assert.equal(parseQueuedCommand("/review now", commands), undefined);
	assert.equal(parseQueuedCommand("/unknown", commands), undefined);
	assert.equal(parseQueuedCommand("/retro", []), undefined);
});

test("never lets extension registrations shadow Pi 1.5 TUI built-ins", () => {
	const builtinNames = [
		"settings", "model", "tree", "thinking", "scoped-models", "export", "import", "share", "bug",
		"copy", "name", "session", "changelog", "hotkeys", "fork", "clone", "trust", "login", "logout",
		"new", "compact", "resume", "reload", "quit",
	];
	const commands = builtinNames.map(extensionCommand);

	for (const name of builtinNames) {
		const parsed = parseQueuedCommand(`/${name} example`, commands);
		if (name === "compact") {
			assert.deepEqual(parsed, { kind: "compact", instructions: "example" });
		} else {
			assert.equal(parsed, undefined, `/${name} must remain reserved to the TUI`);
		}
	}
	assert.deepEqual(parseQueuedCommand("/reload", commands), { kind: "reload" });
});

test("does not treat messages or other commands as command rows", () => {
	assert.equal(parseQueuedCommand("continue"), undefined);
	assert.equal(parseQueuedCommand("/compactor settings"), undefined);
	assert.equal(parseQueuedCommand("/model"), undefined);
	assert.equal(parseQueuedCommand("please /compact later"), undefined);
	assert.equal(parseQueuedCommand(""), undefined);
});

test("shiftWhile stops at the first rejected row and preserves FIFO", () => {
	const queue = new DeliveryQueue<string>();
	queue.enqueue("followUp", "one");
	queue.enqueue("followUp", "two");
	queue.enqueue("followUp", "/compact");
	queue.enqueue("followUp", "three");
	queue.enqueue("steer", "steer one");

	const isMessage = (item: QueuedMessage<string>) => parseQueuedCommand(item.text) === undefined;
	const batch = queue.shiftWhile("followUp", isMessage);

	assert.deepEqual(batch.map((item) => item.text), ["one", "two"]);
	assert.deepEqual(
		queue.snapshot().map((item) => [item.lane, item.text]),
		[
			["steer", "steer one"],
			["followUp", "/compact"],
			["followUp", "three"],
		],
	);
});

test("shiftWhile with a command head takes nothing", () => {
	const queue = new DeliveryQueue<string>();
	queue.enqueue("followUp", "/compact focus on tests");
	queue.enqueue("followUp", "continue");

	const isMessage = (item: QueuedMessage<string>) => parseQueuedCommand(item.text) === undefined;
	assert.deepEqual(queue.shiftWhile("followUp", isMessage), []);
	assert.equal(queue.laneLength("followUp"), 2);
});

test("shiftWhile drains a lane with no command rows", () => {
	const queue = new DeliveryQueue<string>();
	queue.enqueue("steer", "a");
	queue.enqueue("steer", "b");
	queue.enqueue("followUp", "later");

	const isMessage = (item: QueuedMessage<string>) => parseQueuedCommand(item.text) === undefined;
	assert.deepEqual(queue.shiftWhile("steer", isMessage).map((item) => item.text), ["a", "b"]);
	assert.equal(queue.laneLength("steer"), 0);
	assert.equal(queue.laneLength("followUp"), 1);
});
