# arcod studio

A canvas for [arcod](https://github.com/chubakur/arcod) specs. Open an `.arc`
module and see the services, operations, jobs, sagas, workflows, capabilities,
providers and their edges — with the source of every node one click away.

**The text stays the source of truth.** This tool never owns a document model:
it runs `arcod ast`, projects the AST into nodes and edges, and lays it out.
Edit the spec in VS Code, rerun, and the canvas is correct again. That is the
whole point — a viewer on top of a compiler, not a compiler on top of a viewer.

## Online: the compiler in the tab

**https://chubakur.github.io/arcod-studio/** — the same studio, no server.

GitHub Pages cannot run a process, so the page runs the compiler itself: the
parser and the checker are vendored as ES modules, and every edit goes through
the same transaction — splice, `arcod check`, keep or revert. A rejected edit
shows the same diagnostic it would show locally:

```
arcod check rejected the change — A081: example create_then_move:
create is not an operation of TaskBoard
```

What changes without a server:

| | server (`--serve`) | Pages |
| --- | --- | --- |
| source of truth | the `.arc` file on disk | the text in the tab |
| saving | write, check, revert | download the `.arc` |
| impl files | checked | not visible, so W018 is not reported |
| samples | any path | the six bundled specs |

### Sharing a link

`share` copies a URL that **contains the spec**: the text is deflated and
base64url-encoded into the fragment (`#s=1z...`). The fragment is never sent to
the server, so a whole module can live there, and a refresh restores what you
were looking at — the address bar follows every accepted edit.

A ~4 kB spec becomes a ~1.5 kB link; the studio warns once a link passes 12 000
characters, because chat clients cut those.

Rebuild the site with:

```bash
node scripts/vendor-arcod.mjs   # dist of ../arcod -> web/vendor/arcod (once per compiler change)
node scripts/build-site.mjs     # -> docs/
```

The vendored compiler is 36 modules and ~900 kB of source, which is a fair trade
for not shipping a second implementation of the language. The browser shims for
`fs`, `crypto`, `path` and friends are in `scripts/shims/`: `sha256` is real
(checked against `node:crypto`), everything else throws when a caller actually
needs the operating system instead of quietly returning nothing.

## Run

```bash
node bin/arcod-graph.mjs ../arcod/examples/quiz --serve
# -> http://127.0.0.1:8177/
```

The compiler is found at `../arcod/bin/arcod.mjs`, through `ARCOD_BIN`, or on
`PATH`. Other outputs:

```bash
node bin/arcod-graph.mjs ../arcod/examples/nightly --svg nightly.svg   # static picture
node bin/arcod-graph.mjs ../arcod/examples/nightly --out graph.json    # data for another tool
node bin/arcod-graph.mjs ../arcod/examples/nightly --env prod          # one environment only
```

In the viewer: drag to pan, wheel to zoom, `f` to fit, `/` to filter, `r` for
the reference layer, hover to focus a node's own wires, click the legend to hide
a kind, `Esc` to clear. Selecting a node shows its clauses, its
edges and the `.arc` fragment it came from.

## Two layers: flow and references

A real module is mostly references. In `060-trip-orchestrator` the graph has 95
edges and 83 of them are `uses`, `effect`, `bind` or `type` — who reaches a
capability, which provider serves it, which type an operation returns. Drawn at
the same weight as `calls` and `seq`, they turn the picture into spaghetti.

So they are two layers:

- **flow** (default): services, operations, jobs, sagas, steps and the edges that
  mean "who runs when" — `calls`, `seq`, `needs`, `runs`, `compensate`,
  `ui-uses`. 43 nodes and 12 edges for that module.
- **references** (`Refs` button, `r`, or `?refs=all`): adds capabilities,
  providers, types and their edges in their own columns. 66 nodes and 95 edges.

It is a rebuild, like the env selector, not a client-side hide: the rail columns
are part of the layout, so hiding them narrows the picture instead of leaving a
gap where a provider used to be. The header says what is hidden —
`43/66 nodes · 12 edges · refs hidden`.

If a module has **no** flow edges at all — `examples/tasks` is services and
operations, nothing calls anything — the layer turns itself on. An honest empty
canvas is still an empty canvas.

## Density: fewer things, or the same things legible

The reference layer is not the whole problem. `014-video-platform` has 50 edges
and none of them is flow: 21 `effect`, 17 `type`, 8 `bind`, 4 `uses`. It is all
correct, and drawn at full weight it is unreadable. Five things keep it legible:

- **Ink by class.** Flow edges are 1.6 px at 0.85 opacity; a `uses`/`bind` wire
  is 1 px at ~0.45; `effect` 0.9 px at 0.32; a `type` reference 0.8 px at 0.2 and
  no arrowhead at all — a 3 px marker on a dotted line is a smudge, not a
  direction. The story is what is dark.
- **Hover is focus.** Pointing at a node keeps that node, its neighbours and its
  wires at full weight and drops everything else to a wash (`.muted`); the
  selection holds that focus when the pointer leaves, so you can walk to the
  inspector without losing the thread. Pointing at a wire lights just it.
- **Spread arrivals.** Twenty wires meeting one box in a single point is a
  stain. They now arrive spread over the target's edge — the fan becomes a comb
  you can count, and each wire stays traceable back to its operation.
- **An alias is printed once.** `store` appears on the service's use edge, not
  again on every provider binding in the same corridor.
- **The legend hides columns.** Clicking `type` (or `provider`, or
  `capability`) takes that kind out of the layout — a rebuild, so the lanes
  close up. It travels in the URL as `?hide=type,provider`; the header says what
  is hidden and the legend item is struck through. Hiding `type` in
  `video-platform` removes 9 boxes and 17 wires, and the picture stops looking
  like a staircase. With the layer off, clicking a rail kind asks for the layer
  rather than hiding a column nobody can see.

## Editing

An operation's `name`, `route`, `returns`, `errors` and `effects` are editable
in the inspector — through controls that know what the clause is, not a blank
box that leaves you guessing at the syntax:

- `route` is a **method list** and a path. The path completes from every route
  already in the module, and the line underneath says what will be written
  (`route: "POST /v1/tasks"`) plus what the compiler will say about it — a
  `:tripId` the operation does not take is the same complaint `check` makes.
- `returns` completes from the module's own `type` declarations and the
  primitives, and shows the chosen definition as a one-line reminder.
- `errors` and `effects` are **chips**, not a comma-separated string: the errors
  already used in the module come first, then arcod's vocabulary (`Invalid`,
  `Conflict`, `RateLimited`…); effects are grouped by the alias the service
  declared and carry the signature from the capability table the compiler reads,
  so `store.update` shows what it takes before you pick it. A name arcod has
  never seen is still one Enter away — `check` is the judge, the picker is not.
- `pre` and `post` are the exception: an expression has nothing to suggest, so
  they stay a text box — but it is checked as you type, in the same words the
  compiler would use (`a clause is one expression`), and the row says what line
  it will write.
- a clause that is missing can be **added**, and one that exists can be
  **removed**: the row stays behind after the delete, saying so, so the removal
  is not a one-way door. Adding inserts the line at the author's indent before
  the closing brace; removing deletes exactly that line.

Saving is a transaction, not a rewrite:

1. the edit replaces **one clause range** in the file — located by the `Loc` the
   compiler reported, so comments, indentation and every untouched line survive;
2. `arcod check` judges the result;
3. if it complains, the previous bytes go back and the error is shown on the row
   that caused it — nothing that does not compile reaches disk.

Editing needs `--serve` (it is a `POST /api/edit`); the one-shot `--svg`/`--out`
modes stay read-only. Verification: `node scripts/verify-edit.mjs` runs the whole
loop against a temp copy of a real example and asserts that exactly one line
changed, and that a rejected edit left the file untouched.

Operations can also be added and removed. Adding inserts a block inside the
service's `contract { }` — the block is found by brace matching (skipping
strings and comments), and the indent is copied from a neighbouring operation,
not guessed. Removing deletes exactly the lines the operation occupied plus the
blank line next to them, so add-then-delete restores the file byte for byte.

The gate is the same for all three: adding an operation, deleting one an example
still calls, or writing a clause the compiler rejects all end the same way — the
old bytes are back, and the diagnostic is shown in the row that caused it.
Try `arcod check` on a deleted-but-referenced operation: `A081: example
create_then_move: create is not an operation of TaskBoard`, file untouched.

An **example** is a declaration on the canvas too — a node in the service's lane,
wired to every operation it calls. That wire is a test relation, not deploy flow,
so it is drawn dotted and quieter than a real call. The panel edits what is one
range and says so when a range is not one thing:

- `then` is editable when the example asserts exactly one expression. With two
  statements, "the assertion" is not a single range, so the row is read-only and
  says why instead of quietly dropping the other line. The range comes from the
  `then { }` block, not from the compiler's expression `Loc` — measured, a
  binary expression's loc stops at its first primary (`page.items[0].id == task`
  comes back as `page`).
- the name renames like any other declaration: the token, nothing else.
- `delete example` cuts the block and the blank line around it, so add-then-delete
  restores the file byte for byte.
- `+ add example` on the service panel names it and optionally calls one of the
  service's operations. Arguments are filled from the parameter types it can
  honestly invent (`string`, `int`, `bool`, anything optional as `null`); for a
  record or a domain type it refuses and says so — inventing a value would be
  inventing the spec. An empty example (`when { }` with `then { true }`) is
  always available and always compiles.

Renaming an operation rewrites the declaration **and every reference to it** in
one transaction: saga and workflow steps (`call: mark`, `compensate: mark`) and
the service's own examples (`let m = mark(...)`). References are collected as
ranges on the original text and applied from the end backwards, so a longer or
shorter name cannot shift an offset under the next edit. A rename onto a taken
name is refused before the file is touched.

A **type** renames with the tree, not with a regex: every reference the compiler
tagged as a `named` node — field types, parameters, returns, nested generics —
carries its own range, so the edits are collected from the AST and a comment that
mentions the type keeps its words. Rule paths are the one exception (`unique
Task.title` keeps the string, not a node), so the path is found on the rule's own
line; if it cannot be found the rename is refused rather than half-done. The
declaration plus every reference go in one transaction — `Task` → `Ticket` moved
four references in the tasks example, the rule included.

A **service** renames the same way, but the splice is wider: `call: Reports.prepare`
names it from another service, so the declaration and every qualified reference
go together and the note says how many. Two refusals worth knowing: a name the
module already uses for a type, error or enum (`Task` as both a service and a
type would make `Task.title` mean two things), and a reference inside a
comment — rewriting a comment is a lie about the spec, not a rename.

`+ type` and `+ workflow` in the header declare the two things a spec keeps
outside its services. A type is inserted after the last type — below the module
block, above the services that use it, because a type appended at the end of the
file would read as an afterthought and land under the environments. A workflow
is appended after the last workflow with a cron trigger, which is the only
schedule the grammar accepts in v0.1 (`schedule:` on an operation is refused by
the compiler). Both go through the same transaction as everything else, and a
type nothing uses yet says so instead of pretending: it is not drawn, because the
canvas draws types that connect.

`+ service` in the header appends a whole service — with one `ping` operation so
it compiles — after the last service, not at the end of the file: environments
belong below the services.

A **type** is edited by its own range: the compiler gives the definition after
`type X =` a `Loc`, so the inspector replaces exactly that and nothing else —
records, generics and unions included. One exception, on purpose: if the
definition has comments inside it, the field is shown read-only and says why. A
whole-range replace would swallow them, and a silently lost comment is worse
than a field you cannot change here.

A **rule** is one line inside `rules { }`, so adding one is an insert before the
block's closing brace at the indent of the rule above — the same shape as adding
an operation. The checker has an opinion (`A054: unique Task.nope does not name a
field of a record type`), and a rule it rejects is reverted like everything else.

Removing one is the mirror: the rule's own line goes, including its newline, so
adding a rule and removing it again restores the file byte for byte. Two clicks
to confirm, like deleting an operation, because a rule is a decision about the
data model and not a typo. The line is found by identity — keyword plus name —
rather than by whole-line equality, which is what lets an `invariant` be removed:
the canvas shows it as `read.at_most_once` while the file says `invariant
read.at_most_once: once(read, by: id, else: Gone)`. A comment above the rule stays
where the author left it: prose is not ours to delete. If the line cannot be
identified unambiguously, the removal is refused rather than guessed at; adding
appends at the end of the block, so the order of rules may change after a
remove-then-add cycle.

`pre:` and `post:` are the one clause whose value is an expression, not a name
list, and the compiler gives that expression its own `Loc`. So the inspector
replaces exactly the expression: a trailing comment after it stays, a multi-line
expression is replaced whole, and the indentation is untouched. Two guards worth
knowing: a value that ends in a dangling operator is refused (`result != ` would
swallow the next clause line into the expression), and an operation with two
`pre:` lines exposes neither — "the pre clause" stops being one range.

An `on error X: expr` line is a pair — an error and an expression — so each
handler is its own row, named after its error: editing `Invalid` must not quietly
rewrite `Conflict`. The splice is the expression, like `post:`; two handlers for
the same error expose neither. A handler is never removed by clearing its
expression (a clause with nothing after `:` does not parse): delete the line in
your editor.

Every accepted transaction reports what it replaced — `result != null → result !=
null && result.id != null` — because a splice you cannot see is a splice you have
to trust. It is the same transaction, described, not a second copy of the file.

An **invariant** body and an **atomic** step list are editable too, and here the
compiler's ranges are not to be trusted: a *call* expression carries a range that
stops at the callee, so `once(read, by: id, else: Gone)` would look like `once`.
The body is therefore read off the line — keyword, name, then what follows the
colon up to the end of the line, minus a trailing comment — and replaced there.
That also keeps the named arguments: the AST rendering `once(read, id, Gone)`
would quietly drop `by:` and `else:` on the way back into the file. An atomic
block that spans lines is refused: with no reliable end there is nothing honest
to splice.
A half-editable inspector that quietly drops a clause is worse than a viewer.

## Starting from nothing

A spec is a directory with a `main.arc`. With `--samples` the header also offers
`+ spec`, which runs `arcod new <name>` in that directory and opens the result:
the template is the compiler's, so a spec created here is a spec the tool made.
Without a server there is no directory to write to — use `arcod new` yourself and
open the file.

Deleting an operation that an example calls is refused, and the refusal names the
examples instead of quoting a diagnostic. `delete … and the examples too` cuts
both in one transaction: the whole cut passes `arcod check` or nothing changes.

## A project in the tab

The online build has no disk, so `arcod new` cannot run there. `+ project`
builds the same project anyway: `main.arc` comes from the vendored compiler's
own `specSource` — not a copy of the template in this repo, so it cannot drift —
and `.gitignore` and `impl/README.md` are the bytes `arcod new` wrote, captured
from the CLI at build time (`scripts/build-site.mjs` runs it once, and fails the
build if the template moved).

`export zip` downloads the project as edited: `<name>/main.arc` is the text in
the tab, next to the two scaffold files. Unzip it and `arcod check` passes; the
archive is byte-identical to what `arcod new <name>` leaves — verified in the
tests and against a real `arcod new` run.

The zip is store-only (no compression): a few kilobytes of text, and a format
that `unzip -t` reads, with no dependency in the page. `download .arc` is still
there for the single file.

## A directory of specs

`--samples <dir>` turns the header's `spec` picker on: every subdirectory with a
`main.arc` becomes an option, and choosing one re-reads the AST in the same
process — same edit loop, same gate, another directory. A path that is not a
sample is refused (`../etc` never leaves the root), and the undo step is dropped
on a switch, because it belonged to the other file.

```bash
node bin/arcod-graph.mjs ~/projects/arcod-samples/060-trip-orchestrator \
  --serve 8177 --samples ~/projects/arcod-samples
```

## Watch mode

`--watch` with `--serve` re-reads the spec when the file changes on disk: a save
in your editor is the same event as an edit in the canvas. The page polls the
version in the payload (two seconds, only when the server says it is watching)
and redraws on a real change, so the two ways of editing do not fight. A
half-written file is not an error — the next save is complete, and the watcher
says so in the log and moves on.

## Undo

One step, not a history: the header button restores the bytes from before the
last accepted transaction and says what it undid (`undid post: result != null &&
result.id != null`). It is armed by a successful edit and disarmed immediately
afterwards; a second undo is refused rather than guessed at, and an undo into a
file that no longer checks is refused as well. A growing stack would be a second
source of truth, which is exactly what this tool exists to avoid.

## What is on the canvas

| Node           | Comes from                                      |
| -------------- | ----------------------------------------------- |
| service        | `service X : http { ... }`                     |
| op             | `op` in the contract                           |
| job            | `job` in the contract                          |
| saga, step     | `saga` block, its steps and compensations       |
| workflow, step | `workflow` block and its `needs` graph      |
| example        | `example` in the service's `examples { }`      |
| capability     | `uses alias: kv` inside a service              |
| provider       | `bind alias -> redis(...)` in an environment   |
| ui             | `ui` block and the ops it uses                 |
| type           | declared types referenced by op params/results  |

Edges are `uses`, `bind`, `effect`, `runs`, `seq`, `calls`, `compensate`,
`needs`, `ui-uses`, `example` and `type`. Flow edges are drawn solid and stronger, reference
edges thin and dotted, and the `Refs` layer decides which of the two you see;
within a layer each class has its own weight (see *Density* above). Back edges — a compensation, a step
calling an earlier op — are routed under the boxes on purpose: in arcod an edge
is a dependency, not a data flow, so a backwards arrow must look backwards.

## Environments

A module declares `dev`, `prod`, maybe `test`, and every one of them binds the
same capabilities to its own providers. All three at once is correct data and a
useless picture, so the header has an env selector: picking `prod` asks the
server for `/graph.json?env=prod`, which reprojects and relayouts the AST with
only that environment's providers. It is a rebuild, not a hide — a hidden node
must not leave a hole where a provider used to be. `?env=prod` in the URL makes
the view shareable; `--env prod` does the same for the one-shot export.

## Layout: swimlanes, not a force graph

Lanes are services and workflows, columns are kinds:

```
ui | service | ops/jobs | saga | steps || capabilities | infrastructure | types
```

Left to right is the deploy direction: a service owns its operations, an
operation reaches a capability, a capability is bound to a provider. Ranking by
kind instead of dependency distance is what makes a cycle harmless — a
compensation edge points left because it is supposed to.

A lane column longer than eight nodes wraps into sub-columns (fourteen
operations should make a wide lane, not a two-metre one). Rail nodes are ordered
by the average position of the lanes they serve, so a capability used at the top
does not send an edge across the whole picture.

## What the canvas deliberately does not do

Invariants, `pre`/`post` clauses and `atomic` blocks live in the inspector, not
on the canvas. They are the part of a spec that does not survive being drawn as a
picture, and pretending otherwise produces a pretty graph that fails
`arcod check`.

## The online build

`https://chubakur.github.io/arcod-studio/` is the same studio with the compiler
**inside the page**: `scripts/build-site.mjs` copies `web/` and `src/` into
`docs/`, vendors the arcod parser and checker, and inlines one spec so the first
paint needs no request. There is no server, so `web/static-backend.mjs` answers
the same calls in the tab — parse, splice, check, keep or revert — and a "save"
is a download. `open` loads an `.arc` from your disk, `share` puts the whole
spec in the link.

Pages serves `main:/docs`, so a change reaches the site when `docs/` is rebuilt
and pushed: `node scripts/build-site.mjs && git add docs && git commit`.

## Checks

```bash
node --test test/*.test.mjs      # projection, diagnostics, layout, splices
node scripts/verify-edit.mjs     # the whole edit loop against a real example
node scripts/verify-samples.mjs  # every arcod demo + every arcod-samples spec
```

## Next

[ROADMAP.md](ROADMAP.md) is the order of work: `on error` expressions, a change
preview under every control, renaming a service or a type, invariant and `atomic`
bodies, creating types and jobs, one-step undo, find on the canvas.
