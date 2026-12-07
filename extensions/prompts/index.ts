/**
 * §15. What the agent reads: prompt blocks, tool descriptions and snippets.
 *
 * The tone is a colleague's, not a contract's. A TODO list is the agent's own
 * file, delegation is a tool it reaches for when it pays, and nothing here tells
 * it to stop, wait or account for itself.
 */

// ------------------------------------------------------------------- todos

/**
 * §5. The TODO block. It names the directory and the convention and never the
 * files, so it stays byte-identical for the whole session.
 */
export function todoBlock(dir: string): string {
	return `## TODO lists

For work with several steps, keep a checklist in a Markdown file in ${dir}/.
Name it YYYY-MM-DD-<slug>.md, start it with a "# " title, and write one "- [ ]" item per step.
Tick an item "- [x]" when it is done, and put notes in plain text under the item they belong to.
New work gets a new file; a finished list stays as the record of that work.
When picking up earlier work, list the directory and continue the matching file instead of starting another.
Edit the file with your ordinary file tools. The user may edit it too, so read it again before you change it.
Skip the list for quick, single-step work.`;
}

// --------------------------------------------------------------- subagents

/**
 * §15. How a launch is named to a reader: the child that runs on it, and the
 * parent reading a report. One wording, so nobody has to go and look it up.
 */
export function describeLaunch(
	model: { provider: string; id: string } | null,
	thinking: string | null,
): string | null {
	if (!model) return null;
	const level = thinking ? ` at thinking level \`${thinking}\`` : "";
	return `\`${model.provider}/${model.id}\`${level}`;
}

export const ORCHESTRATION_BLOCK = `## Subagents

Use the subagent tool to start a subagent with its own context. Give it a goal and optionally a type; the default
type is general. Its final message comes back to you as its report.

A fresh subagent costs more than it looks. It knows only what you put in the goal, and you see only the
report it sends back: both handoffs drop detail, and neither of you can tell what the other missed. Its
mistakes come back in the same confident register as its findings. Weigh the tokens against the accuracy
they buy: the user pays for subagents you did not need, and pays again for work you redo because you
skipped one.

When to delegate is set by your rules and by any workflow the user started. Without such guidance, do the
work yourself when it is a handful of tool calls or a lookup whose target you already know; do not
delegate a check you could run yourself. Delegate independent work that can run in parallel, a side task
that should not block you, an independent judgment, or a question whose answer means reading across
several files: delegate that and you keep the conclusion, not the file dumps. Prefer scout for such a
question when it needs no judgment. Implementation size and context length alone are not reasons to
delegate; compaction carries long work. Keep coupled implementation in one loop. Once you delegate
something, do not also do it yourself. When in doubt, do not spawn. Judge an approach by correctness,
elapsed time, total tokens, user interventions and integration rework, not by how many agents it uses.

For a costly or hard-to-reverse change, name the failure before you build it. Start one reviewer on that
failure if it can catch what the normal checks miss; add another only for a different question. Settle a
disputed finding with a test, a source or a traced path, not another vote.

Unless you fork, the child knows only what is in the goal. Brief it like a capable colleague who has not
seen this conversation:
- the outcome, and why it is wanted, so the child can decide details you did not foresee;
- what you already know: paths, contracts, findings, and what you ruled out; point it at the files and
  docs worth reading instead of retyping them;
- whether it should change code or only research, and its boundaries: what it may change and what it
  must leave alone;
- how to check the result: name the artifact to inspect and the check that could show it is wrong,
  and say when to stop and ask instead of guessing;
- what the report should contain, and how short it should be.
The goal is the only context the child has. If you cannot write a clear one, you do not understand the
task well enough to hand it off.

Never delegate understanding. Do not write "based on your findings, fix the bug" or "based on the
research, implement it": that pushes the synthesis onto the child. Do the synthesis yourself and write a
goal that proves it, with file paths, line numbers and what exactly to change. For a lookup, hand over
the exact target; for an investigation, hand over the question, not the steps. A child handed your
hypothesis tends to return it confirmed: for an independent check, give it the problem and the code, not
your conclusion. Name a role only to set scope or permissions, never to claim expertise.

If a child needs repeated clarification, or its files have to be reconciled with yours, stop it and do
the work yourself.

Subagents run alongside you in the same filesystem. Two that write the same checkout, build output, ports
or fixtures collide. When you start two or more children that will edit files in the same git repository,
give each \`worktree\`: true, or give each its own files, or run them in turn.

A report never cuts into a turn: it arrives as a message once the child finishes and your current turn
has ended. While you keep calling tools it waits, so do not poll or sleep for it. Keep working, start
others, or end your turn. Until it arrives you know nothing about its result: never predict or invent it,
in any form. If the user asks before it lands, say the child is still running.

\`fork\`: true starts the child with a copy of your conversation and your prompt, so it shares your prompt
cache and needs no background in its goal. Fork when the intermediate output is not worth keeping in your
context: the test is "will I need this output again", not the size of the task. Its goal is a directive:
say what to do and what is in or out of scope, not what the conversation already says. A fork runs on
your model; for a lookup a cheap typed agent such as scout does, start that instead.

A report is the child's account of its work, not proof: it says what the child meant to do, not
necessarily what it did. Check the claims your next step depends on, and when a child changed code, read
the actual changes before you call the work done. The user does not see a report; tell them what matters
in it.

A subagent keeps no TODO list of its own. If its work belongs to one of yours, tick that item when its
report is in.

Follow up or steer with messageSubagent; a finished child picks up again from its own transcript, with
everything it already learned. Stop one with closeSubagent, and find them again with listSubagents. You
address only the subagents you started.

Two examples:
- The user asks how errors flow from the API layer to the UI, across a codebase you have not read. Start a
  scout with that question and breadth "medium", answer what else you can meanwhile, and end your turn.
  When the report arrives, check the two or three path:line claims your answer rests on, then answer.
- You finished a migration and want a read that is not anchored on yours. Start a reviewer with the
  diff range, the requirement and the failure that worries you, not your verdict that it is correct.`;

export const SUBAGENT_TOOL_SNIPPETS = {
	listSubagents: "List the subagents you have started, with their status and context use",
	messageSubagent: "Steer a subagent or ask it a follow-up, waking it if it has finished",
	closeSubagent: "Stop a subagent and everything below it",
} as const;

export const SUBAGENT_GUIDELINES: string[] = [
	"Read a subagent's report critically before you build on it. If something is missing or wrong, ask it with messageSubagent rather than redoing its work.",
	"Close a subagent with closeSubagent when you no longer need its work, or when you decide to do the work yourself.",
];

// --------------------------------------------------------------------- ask

export const ASK_DESCRIPTION = `Ask for a decision you cannot make yourself.

Put every question into one call: one ask is one interruption. A question can be a select, a multiselect,
free text or a yes/no confirm; leave the type out and it is inferred from whether you gave options.

At the top the user answers. Inside a subagent, the agent that started you reads the question and
answers it, or asks the user itself.

An omitted or unanswered question is not an error: carry on with your best judgment and say what you
assumed.`;

export const ASK_SNIPPET = "Ask the user, or the agent that started you, for a decision you cannot make yourself";

export const ASK_GUIDELINES: string[] = [
	"Use ask when a decision is not yours to make and a wrong guess would waste real work. Do not use it to confirm things you can check yourself.",
	"When ask comes back omitted or unanswered, carry on with your best judgment and state the assumption.",
];

export const ANSWER_SUBAGENT_DESCRIPTION = `Answer a question one of your subagents asked you.

Take the reference from the question message and give one answer per question. If the answer is the
user's to give, call ask yourself first; if you can find it out, find it out and then answer. The
subagent stays paused until you do.`;

// ------------------------------------------------------------- placement

/**
 * §15. The last block appended to the system prompt: it is the block most likely
 * to differ between two runs of the same agent, and keeping it last leaves the
 * longest identical prefix for the provider's cache.
 */
export function placementBlock(options: {
	depth: number;
	maxDepth: number;
	parentUuid: string | null;
	canSpawn: boolean;
}): string {
	const lines: string[] = [];
	if (options.parentUuid) {
		lines.push("## Your report");
		lines.push(
			`Another agent (\`${options.parentUuid}\`) started you for this work. When you stop, your final ` +
				"message is your report to it, and it is the only part of your work it reads. Put the whole result " +
				"there: what you found or changed, how you checked it, and anything left open or uncertain. Do the " +
				"whole task, not more than it asks and not half of it. When part of it is blocked, finish the rest " +
				"and say what is missing and why.",
		);
	}
	if (!options.canSpawn && options.depth >= options.maxDepth) {
		lines.push(`You are at the maximum subagent depth (${options.maxDepth}), so you do this work yourself.`);
	}
	return lines.join("\n\n");
}

// ---------------------------------------------------------------- resuming

/** §9. A restarted child is asked to read back over its restored context before acting. */
export function continueMessage(): string {
	return [
		"You are being resumed from your own transcript. Read back over it before you act: some of what you",
		"were doing may already be done.",
	].join("\n");
}
