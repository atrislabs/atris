# Agent page (beta)

Agent page is one small browser file, in beta. An AI agent reads the controls on a page by their names, and presses them, without screenshots. It works on the page a person already has when that page is built from normal form controls and ARIA roles. It has no dependencies. The limits are listed below.

The marks are a guardrail for well-behaved agents, not security. A page must still enforce its real rules on its server. Do not put real secrets in a page and rely on a mark to hide them: any software running in that page can read them.

Load it with a plain script tag, or `require` it in Node and bundlers:

```html
<script src="node_modules/atris/lib/agent-page.js"></script>
```

```js
const agent = AgentPage.createAgent({
  allow: (request) => window.confirm(`Let the agent ${request.action} "${request.label}"?`),
  timeout: 5 * 60 * 1000,
});
agent.snapshot();
await agent.act({ steps: [{ label: 'Project name', action: 'set', args: { value: 'Atlas' } }] });
await agent.query({ text: 'Role', kind: 'select' });
```

Three calls do the work.

`snapshot()` lists the controls. Each one has a ref, a kind, a label, its value or checked or open state, and the actions it accepts right now. The list is capped at 100. A disabled or read-only control says so and accepts no actions.

`act({ steps })` runs steps in order and stops at the first failure. Each step names a control by `ref` (from a snapshot) or by `label`, and gives an `action`: `click`, `set`, `check`, or `uncheck`. Each result shows the changes, the current value, and any error.

After a change, the file finds the control again in the live page (the same element, or else the one visible control with the same kind and name) and reads its value there. A typed value, a tick, or a choice that did not stick reads as a failure, and so does a press on something that should open or close but did not. A plain press on a button or link says ok once it is delivered; the changes list shows what the page did with it. A disabled choice is refused.

A select or listbox that holds more than one choice shows every chosen value as a list. To change it, send `set` the full list of choices to keep, for example `args: { value: ['Email', 'Chat'] }`. A single value is refused when it would clear other choices, so nothing is cleared unless the agent names the whole list. Hidden choices in such a list are left as they are.

`query({ text, within, kind })` finds controls and lists the choices of a select or listbox. The list is capped at 50. With `text`, only the matching choices are listed, so a choice past the cap can still be found.

Dropdowns whose list shows only while open work too: a select-only combobox (a button with `role="combobox"`), an editable combobox (a text box with `role="combobox"` that names its list), and a menu button (`aria-haspopup="menu"`). Snapshot shows the value the control shows and a `popup` of `listbox` or `menu`. `set` picks one choice by its label or value: `args: { value: 'codex' }`. A press on a menu item names it: `{ label: 'Actions', action: 'click', args: { item: 'Rename' } }`. Query lists the choices when its `text` names the control.

To read or pick, the file may open a closed list, then it closes it again and puts focus back where it was. Opening counts as a change, so it goes through the same check as any other step: a confirm mark on the control, its labels, its form, or a choice in the page that the step would pick or clear needs the person before anything opens. With an `allow` callback, the person is asked before a list opens, even just to read it. Once the list is open, the choices the step touches are checked again. A mark that appears only while the list is open closes it, and the person is asked before it opens again; without an `allow` callback the step fails.

The list is found only through the control's `aria-controls` or `aria-owns`, so a list rendered elsewhere (a portal, the top layer, a popover) is read, and a list that merely sits nearby is not. A pick says ok only when the control shows the new choice after the list has closed. If the page keeps its old value, the step fails with "the page did not keep the new choice." A menu press says ok once the item is pressed and the menu is closed.

Opening a list is a press on its trigger. A trigger that would send a form (a button with no type inside a form, or a submit button) brings that form and its fields into the check, like any submit press. Query never opens such a trigger, or one inside a link; it says those choices are unread. Only one list is opened at a time on a page, so a second agent is told to try again.

A choice is matched by its label first. When the agent's words are one choice's label and another choice's value, the label is used and the step's `note` says so. A pick says ok only if the asked choice is now the chosen one, by the option being marked selected or else by its label on the control, never by a value.

When the chosen choice is secret, the control's value reads `[redacted]` everywhere, including changes and later snapshots. When it is hidden, the value is empty. For a list made only while open, the file knows this once it has seen the list open.

A list that holds more than one choice and opens in a popup is not changed yet. An editable combobox that names its list takes only one of its choices; free text cannot be typed into it.

Three marks on the page set the rules, with the `allow` callback.

The `allow` callback decides, and it may return a promise. If you pass one, it runs before every change the agent makes, so the person sees each click, change, or tick first. It gets the control's label, the action and its args, whether the step is marked for confirmation, and the page's own confirm sentences in `reasons`. If the callback throws, the step fails with a fixed sentence; the error's own message is never passed to the agent.

Before asking, the file lists the elements the step involves and the confirm marks around them. It lists them again after the answer and refuses the step if anything differs: a mark added, removed or reworded, or the control moved under a different mark. It reads the marks again before each part of the change too (after focus, between events, and before each choice it clicks), and stops with the rest undone if a new mark appears.

One approval at a time per page. While a step waits for the person, every other agent on the page is refused, so one agent cannot press another's confirm button. A host's own confirm dialog should still carry `data-agent-hidden`, so no agent can see it at all.

`data-agent-confirm` marks a control that needs a person. A step involves the control, its labels (wrapping and `for`), the form it belongs to (also through the `form` attribute), every field of that form when the press submits or resets it, each choice the step picks, and each choice or radio the step clears, hidden ones included, with their labels. A mark on any of these, or around them, counts. Without an `allow` callback, that step fails and tells the agent to ask the person.

`data-agent-hidden` leaves a region out entirely. On a single choice, it leaves out that choice. A choice hidden by the `hidden` attribute or by css is left out the same way. This holds for choices that exist only while a list is open: they are checked once it opens, and a hidden one is never listed or picked. A mark on a control also covers the list it opens.

`data-agent-secret` hides the value and all state of the marked control and everything inside it: value, checked, selected, open, and its choices all read `[redacted]`, and its actions do not change with its state. Its name stays visible, and comes only from a label element, `aria-label`, or `aria-labelledby`; placeholder, title, alt and the control's own text are never used. To hide the name too, use `data-agent-hidden`. Other text inside a secret mark is not read. A secret control's list is covered too, wherever it is rendered: its choices are never listed, even while a person has it open. The agent can still type into a secret field or pick a secret choice it already knows. Password, card, and one-time-code fields count as secret without a mark.

A mark covers the element and everything inside it. Labels, values, changes and error sentences are built when the result is returned, with the marks as they are then: a value that became secret reads `[redacted]` on both sides of a change, and a control that is gone or hidden is reported by its ref only.

A page can tell when the agent is acting. While an act step runs, `document.documentElement` has `data-agent-acting="true"`. Every event the agent fires carries `event.agentAct = { ref, action }`.

What it cannot do:

It reads the main page only. Controls inside iframes and shadow roots are not listed, so the agent cannot reach them. Snapshot and query add an entry of kind `unread` that counts what was skipped, so the agent knows. A custom element may hold a closed shadow root, so each one is counted as possibly unread.

These limits are accepted. A closed shadow root on an ordinary element, or one made before this file loads, cannot be detected at all. Frames from other sites cannot be read. The file trusts the page it runs in: page scripts can always change anything, including the marks.

A page whose own scripts add, remove or move marks, or swap controls, in the middle of an event is handled only as far as the checks above go: marks read again before each part of a change, and the control found again after it. Beyond that it is out of scope.

Editable text regions (`contenteditable`) are not typed into. Plain ones are counted as unread. One with a textbox role is listed with its text and no actions.

The tests here drive real Chrome. The controlled-input test imitates React with a hand-built value tracker. The dropdown tests use hand-built dropdowns. An automated check against real React is not done yet; one run by hand against a set of real React parts (a select, a combobox, and menus) passed.

To see what the file saves an agent, run `node scripts/agent-page-measure.js`. It loads the settings fixture in headless Chrome and does one fixed task three ways: through this file, through the accessibility tree, and through the raw page. It prints how many calls each way takes and how many characters come back to the agent, and checks that all three end in the same page state. The plan is fixed, so it measures reading and steps, not a real model's time or cost, and no screenshots are involved. Pass a URL and `--task forms` to run the same kind of task on a React page, or `--json` for numbers a script can read.

For agents that speak tools, `agentTools` lists three tools (`page_snapshot`, `page_act`, `page_query`) with JSON schemas. `registerTools(agent, { allow })` registers them on `document.modelContext` when the page offers it, and does nothing otherwise.

The mark names and the snapshot, act, and query shape come from Vercel's UI SDK agent bridge. The code here is our own.
