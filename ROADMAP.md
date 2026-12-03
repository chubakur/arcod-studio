# Roadmap

The canvas is not a second source of truth. Every item below keeps that property:

- the `.arc` text is the model; the canvas is a view of it;
- an edit is a splice of one range, the rest of the file is byte-identical;
- nothing reaches disk that `arcod check` has not accepted;
- when the exact range is not knowable, the control is read-only and says why.

Everything else — an undo stack, a diff view, a search box — is convenience on
top of those four rules, not a replacement for them.

**Definition of done** for every item: a unit test for the splice, an end-to-end
check in `scripts/verify-edit.mjs` against a real example, a line in the README
that says what is and is not editable, `node scripts/build-site.mjs`, and a look
at the live page — the build status is not evidence that the page works.

Status: `todo` · `doing` · `done`.

---

## E1 · `on error` expressions — `done`

`on error Invalid: title != null` is a pair: an error name and an expression. It
is the last clause shape the inspector cannot touch.

- each error gets its own field, keyed by the error name, editing `expr.loc`;
- two handlers for the same error exposes neither (same rule as two `pre:` lines);
- the panel names the error, so `Invalid` versus `Conflict` is not a guess.

## E2 · Change preview — `done`

Every mutation already returns `before` and `after`; nobody sees them.

- the note under a control reads `result != null → result != null && result.id`,
  truncated from the left when long;
- a rejected edit shows the same pair greyed out plus the checker's message;
- no new endpoint, no second copy of the file: this is the same transaction,
  described.

## E3 · Rename a service — `done`

Only operations can be renamed today; a service name is referenced from `call:`,
`uses:` and saga steps, so a rename is a multi-site edit in one file.

- the declaration plus every `call: Name.op`, `uses: alias: Name.cap` and saga
  step that names the service;
- refuses a name the module already uses, and refuses when a reference sits inside
  a comment (the splice would not be one range any more);
- exactly one line changes per reference; the checker gates the rest.

## E4 · Invariant and atomic bodies — `done`

Both are removable but not rewritable, which is half a feature.

- an invariant body is `expr.loc`, like `pre`/`post`;
- an `atomic` block is a list of steps: add, remove and rename one step, keeping
  the `;` separator and the line where it is;
- a body containing comments is read-only with an explanation (same rule as type
  definitions).

## E5 · Rename a type — `done`

- the declaration plus every `: Type`, `list<Type>`, `returns: Type` and field
  type in the module;
- refuses when the module already declares the name;
- comments are not rewritten — a rename that would have to touch a comment is
  refused with the line number.

## E6 · Add a type, add a workflow — `done`

The canvas can add operations, services and rules; model types and jobs still
come from the editor.

- `type X = { ... }` inserted after the last type of the module;
- a job is not offered: it needs a queue alias or a saga, and the form cannot
  invent which one. A workflow with a cron trigger is what a schedule attaches to
  in v0.1, so that is what the second form creates;
- both go through the same transaction as everything else: one insert, checked,
  reverted on failure.

## E7 · Undo — `done`

One step, not a history: the previous bytes of the last transaction.

- `POST /api/undo` restores the file as it was before the last accepted edit;
- the payload says what will be undone (`post: result != null`);
- a second undo after another edit does nothing — an undo stack that grows
  silently is a second source of truth;
- in the static build the same call rewinds the in-memory text.

## E8 · Find on the canvas — `done` (the other session)

- `/` focuses a filter box; typing filters by node name and service, keeping the
  layout stable (no relayout per keystroke);
- `Enter` selects the first match and centres it;
- `Esc` clears the filter and leaves the selection alone.

## E9 · Sample picker — `done`

One server over `arcod-samples`, a drop-down in the header, the same edit loop.

## E10 · Watch mode — `done`

- `--watch` re-reads the spec on change and pushes the new graph over the same
  server;
- an edit from the canvas does not trigger a second read that would fight it.

## E11 · Multi-file specs — `blocked on the compiler`

Not a canvas problem: the compiler reads one file. `use module other @0.1.0` is
parsed as a declared dependency, but `arcod ast` only ever compiles `main.arc`,
so a service written in `other.arc` is not in the AST at all. Verified:

```
$ arcod ast /tmp/multi --json     # main.arc uses module other; other.arc has a service
{ "kind": "module", "name": "main", ..., "uses": [{ "what": "module", "name": "other" }] }
$ arcod check /tmp/multi
ok — /tmp/multi/main.arc is clean
```

Until the loader exists there is nothing for the editor to splice, and inventing
a second file would be inventing the language. Revisit when `arcod` resolves a
module to another file.

## E12 · Start from nothing — `done`

E1–E11 all assume a spec exists. Every sample is somebody else's services, so the
only way to arrive at your own was to delete your way there — and a delete that
breaks an example is refused, correctly, which leaves the canvas with no exit at
all.

- `+ spec` (a server started with `--samples`) asks for a name and runs
  `arcod new <name>` in that directory: the template is the compiler's, not one
  invented by the canvas;
- the new spec opens in the same process, and appears in the picker that made it;
- an existing directory or a name that is a path is refused — `arcod new` will
  not overwrite, and neither will this.

## E13 · A delete that explains itself — `done`

Deleting an operation that an example calls is refused by `arcod check`
(`A081: example create_then_move: create is not an operation of TaskBoard`). The
refusal is right and the answer was unusable: a stack trace instead of a list.

- the callers are found in the tree — a call whose callee is that name — not
  parsed back out of a diagnostic message;
- the refusal comes before the file is touched, and names every example;
- `cascade: [names]` cuts the operation and exactly the examples the caller was
  told about, in one transaction, in one gate;
- a name the caller was not given is ignored: the list comes from the refusal,
  not from the request.

## E14 · Examples are part of the spec — `done`

They were the invisible half. A service's `examples { }` did not appear on the
canvas at all, and the only way to meet them was to delete an operation and be
refused for one of them — no list, no names, no way to make your own.

- an example is a node in its service's lane, wired to every operation it calls;
  the wire is its own quiet class, because a test relation is not deploy flow;
- a rename touches the name token; `then` is editable as one range **only** when
  the example asserts exactly one expression, and it is read from the `then`
  block — the compiler's expression `Loc` stops at the first primary
  (`page.items[0].id == task` comes back as `page`);
- `delete example` cuts the block and one blank line, so add-then-delete restores
  the file byte for byte;
- `+ add example` names it and optionally calls one operation, filling arguments
  only with values the tool can honestly invent (`""`, `0`, `false`, `null`).
  A record or a domain type is refused with the parameter's name: inventing a
  value there would be inventing the spec.

Verified: 126 unit tests, 124 e2e checks (add → edit → rename → delete leaves the
file byte for byte), the panel driven in a browser (add `ui_probe`, edit the
assertion, delete it, selection back on the service, 0 exceptions).

## E15 · A project in the tab, exported as a directory — `done`

The online build could edit a spec but never start one: `+ spec` is a server
feature (`arcod new` writes to disk), and Pages has no disk.

- `+ project` builds the scaffold in the tab from the vendored `specSource` —
  the compiler's template, not a copy — and runs the same check before the text
  becomes the page's spec;
- the two files next to `main.arc` are captured from the CLI at build time, and
  the build fails if the vendored template stops reproducing `arcod new`;
- `export zip` writes `<name>/main.arc` (as edited), `.gitignore` and
  `impl/README.md` with a store-only zip writer (`src/zip.mjs`, no deps).

Proof: the exported archive is byte-identical to `arcod new todo-list`, and
`arcod check` on the unzipped directory says `0 error(s)`. 132 unit tests.

---

## Out of scope, on purpose

- **A second graph format.** The canonical AST is the pivot; a separate graph
  schema would be a second model to keep in sync, and the first thing to drift.
- **Free-form drawing on the canvas.** Positions are computed; dragging a node
  is not an edit to the spec.
- **A form for the whole module.** Editing a spec field by field is a different
  product; the splice-one-range model is what keeps comments and layout alive.
- **Typing in the canvas.** The editor is in the panel, next to the source
  excerpt, so the text is always one glance away.
