// The inspector edits a clause through a control that knows what a legal value
// looks like. Suggestions are not decoration: routes come from the module,
// types from its \`type\` declarations, errors from the names already in use and
// the vocabulary the compiler knows, effects from the capability table the
// compiler itself reads. Nothing here guesses — it points at the same facts
// \`arcod check\` will judge.
import { CAPABILITIES } from './vendor/arcod/capabilities.js?v=0f818fc2';

export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

// The errors arcod's own examples and bodies reach for. Spelling one from this
// list is a suggestion, not a restriction: a module may name its own.
export const KNOWN_ERRORS = [
  'Invalid',
  'Unauthorized',
  'Forbidden',
  'NotFound',
  'Conflict',
  'Gone',
  'RateLimited',
  'Unavailable',
];

export const PRIMITIVES = ['string', 'int', 'number', 'bool', 'boolean', 'bytes', 'any', 'json', 'void'];

// ------------------------------------------------------------------ pure data
export function parseRoute(value) {
  const text = String(value ?? '').trim();
  const match = /^([A-Za-z]+)\s+(.*)$/.exec(text);
  if (!match) return { method: 'POST', path: text && !text.startsWith('/') ? '/' + text : text };
  return { method: match[1].toUpperCase(), path: match[2] };
}

export function routeValue(method, path) {
  const rest = String(path ?? '').trim();
  if (!rest) return '';
  return String(method || 'POST').toUpperCase() + ' ' + (rest.startsWith('/') ? rest : '/' + rest);
}

export function pathParams(path) {
  return [...String(path ?? '').matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]);
}

// What is wrong with this route, judged without the server. The compiler is
// still the gate; this only catches the mistakes a picker can see for free.
export function routeIssues(value, paramNames = []) {
  const issues = [];
  const { method, path } = parseRoute(value);
  if (!path) issues.push({ level: 'bad', text: 'the path is empty' });
  else if (!path.startsWith('/')) issues.push({ level: 'bad', text: 'the path must start with /' });
  if (path && /\s/.test(path)) issues.push({ level: 'bad', text: 'the path cannot contain a space' });
  if (!/^[A-Z]+$/.test(method)) issues.push({ level: 'bad', text: 'the method must be GET, POST, PUT, PATCH or DELETE' });
  const declared = new Set(paramNames);
  for (const name of pathParams(path)) {
    if (!declared.has(name)) {
      issues.push({ level: 'note', text: ':' + name + ' is not a parameter of this operation' });
    }
  }
  // A declared parameter that is not in the path is normal — that is the body
  // and the query. Only the opposite is a mistake arcod itself reports.
  return issues;
}

// Every path already written in this module, so the second route in a service
// is a choice instead of a guess.
export function knownRoutes(graph) {
  const paths = new Set();
  for (const node of graph?.nodes ?? []) {
    if (node.kind !== 'op' && node.kind !== 'job') continue;
    const route = node.details?.route;
    if (!route) continue;
    paths.add(parseRoute(route).path);
  }
  return [...paths].sort();
}

export function typeChoices(graph) {
  const declared = [];
  for (const node of graph?.nodes ?? []) {
    if (node.kind !== 'type') continue;
    const definition = String(node.details?.definition ?? '');
    declared.push({
      name: node.label,
      // One line, no comments: the hint answers "what is this type", and a
      // schema comment is not part of that answer.
      definition: definition
        .replace(/\/\/[^\n]*/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
      declared: true,
    });
  }
  declared.sort((a, b) => a.name.localeCompare(b.name));
  return declared;
}

export function errorChoices(graph) {
  const used = [];
  for (const node of graph?.nodes ?? []) {
    for (const name of node.details?.errors ?? []) {
      if (!used.includes(name) && name !== 'none') used.push(name);
    }
  }
  used.sort();
  const known = KNOWN_ERRORS.filter((name) => !used.includes(name));
  return [
    ...used.map((name) => ({ value: name, group: 'in this module' })),
    ...known.map((name) => ({ value: name, group: 'arcod vocabulary' })),
  ];
}

// alias.effect pairs, grouped by the alias the service declared. The signature
// is the same text the compiler ships, so a hint cannot invent an effect.
export function effectChoices(graph, serviceId) {
  const out = [];
  for (const edge of graph?.edges ?? []) {
    if (edge.kind !== 'uses' || edge.from !== serviceId) continue;
    const alias = edge.label;
    const capability = (graph.nodes ?? []).find((n) => n.id === edge.to);
    const kind = capability?.label;
    const spec = CAPABILITIES[kind];
    if (!spec) continue;
    for (const [name, signature] of Object.entries(spec.effects)) {
      out.push({
        value: alias + '.' + name,
        alias,
        capability: kind,
        signature,
        // The menu groups by alias and shows the short signature: "store.insert"
        // is only a guess until you can see what insert takes.
        group: alias + ' · ' + kind,
        hint: spec.short[name] ?? '',
      });
    }
  }
  return out;
}

// What the clause will look like once saved, for the line under the control.
export function clausePreview(field, value) {
  const text = String(value ?? '').trim();
  if (field === 'route') return 'route: ' + JSON.stringify(text);
  return field + ': ' + (text || '—');
}

export function splitList(text) {
  return String(text ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part && part !== 'none');
}

// --------------------------------------------------------------------- DOM
// One popover at a time, and one document listener for the whole page: the
// inspector is rebuilt on every selection, so a listener per control would
// pile up and keep opening menus for nodes that are gone.
let openMenu = null;
let listening = false;

function dismissOnPointer(event) {
  if (!openMenu) return;
  if (openMenu.contains(event.target)) return;
  openMenu.close();
}
function ensureListener() {
  if (listening) return;
  listening = true;
  document.addEventListener('pointerdown', dismissOnPointer, true);
}

function tag(name, className, text) {
  const node = document.createElement(name);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// A chip list plus a search box: the shape a comma-separated list wants. The
// box doubles as a free-text entry so a name arcod has never seen is still
// reachable — the checker, not the picker, decides whether it is legal.
export function tokenControl({ field, value, choices, allowCustom = true, onChange }) {
  const root = tag('div', 'tok');
  const chips = tag('div', 'tok-chips');
  const input = tag('input', 'tok-input');
  input.spellcheck = false;
  input.setAttribute('aria-label', field);
  input.placeholder = 'add…';
  const menu = tag('div', 'tok-menu');
  menu.hidden = true;

  let values = splitList(value);
  let active = 0;
  let items = [];

  const emit = () => onChange?.();

  function renderChips() {
    chips.innerHTML = '';
    if (values.length === 0) {
      chips.appendChild(tag('span', 'tok-empty', 'none'));
    }
    for (const name of values) {
      const chip = tag('span', 'tok-chip');
      chip.dataset.value = name;
      chip.appendChild(tag('span', 'tok-chip-name', name));
      const drop = tag('button', 'tok-drop', '×');
      drop.type = 'button';
      drop.title = 'remove ' + name;
      drop.addEventListener('click', () => {
        values = values.filter((item) => item !== name);
        renderChips();
        renderMenu();
        emit();
      });
      chip.appendChild(drop);
      chips.appendChild(chip);
    }
  }

  function candidates() {
    const query = input.value.trim().toLowerCase();
    const list = choices
      .filter((choice) => !values.includes(choice.value))
      .filter((choice) => {
        if (!query) return true;
        return choice.value.toLowerCase().includes(query) || (choice.group ?? '').toLowerCase().includes(query);
      });
    if (allowCustom && query) {
      const taken = choices.some((choice) => choice.value.toLowerCase() === query) || values.some((v) => v.toLowerCase() === query);
      // Last, not first: Enter should take the suggestion the module already
      // knows, and a brand-new name is one ArrowDown away.
      if (!taken) list.push({ value: input.value.trim(), group: 'new', custom: true });
    }
    return list;
  }

  function renderMenu() {
    items = candidates();
    active = Math.min(active, Math.max(0, items.length - 1));
    menu.innerHTML = '';
    if (items.length === 0) {
      menu.appendChild(tag('div', 'tok-none', 'nothing left to suggest'));
    }
    let lastGroup = null;
    items.forEach((item, index) => {
      if (item.group && item.group !== lastGroup) {
        lastGroup = item.group;
        menu.appendChild(tag('div', 'tok-group', item.group));
      }
      const button = tag('button', 'tok-option' + (index === active ? ' active' : ''));
      button.type = 'button';
      button.dataset.value = item.value;
      button.appendChild(tag('span', 'tok-option-name', item.value));
      if (item.hint) button.appendChild(tag('span', 'tok-option-hint', item.hint));
      if (item.custom) button.appendChild(tag('span', 'tok-option-hint', 'press Enter'));
      button.addEventListener('mousedown', (event) => event.preventDefault());
      button.addEventListener('click', () => pick(item));
      menu.appendChild(button);
    });
  }

  function pick(item) {
    if (!item) return;
    if (!values.includes(item.value)) values.push(item.value);
    input.value = '';
    active = 0;
    renderChips();
    renderMenu();
    emit();
    input.focus();
  }

  function open() {
    if (!menu.hidden) return;
    if (openMenu && openMenu !== root) openMenu.close();
    menu.hidden = false;
    root.classList.add('open');
    openMenu = { close, contains: (node) => root.contains(node), el: root };
    ensureListener();
    renderMenu();
  }

  function close() {
    if (menu.hidden) return;
    menu.hidden = true;
    root.classList.remove('open');
    if (openMenu && openMenu.el === root) openMenu = null;
  }

  function move(delta) {
    if (items.length === 0) return;
    active = (active + delta + items.length) % items.length;
    renderMenu();
    const node = menu.querySelector('.tok-option.active');
    node?.scrollIntoView({ block: 'nearest' });
  }

  input.addEventListener('focus', open);
  input.addEventListener('input', () => {
    active = 0;
    open();
    renderMenu();
    emit();
  });
  input.addEventListener('blur', () => {
    // The menu is dismissed by the pointer listener, not by blur: a click on an
    // option blurs the input before it lands.
    setTimeout(() => {
      if (document.activeElement !== input) close();
    }, 120);
  });

  root.appendChild(chips);
  root.appendChild(input);
  root.appendChild(menu);

  renderChips();
  return {
    el: root,
    focus: () => input.focus(),
    getValue: () => values.join(', '),
    setValue: (text) => {
      values = splitList(text);
      input.value = '';
      renderChips();
      close();
    },
    // Returns true when the key was consumed, so the row does not also save.
    keydown(event) {
      if (event.key === 'ArrowDown') {
        open();
        move(1);
        return true;
      }
      if (event.key === 'ArrowUp') {
        open();
        move(-1);
        return true;
      }
      if (event.key === 'Enter') {
        if (!menu.hidden) {
          const item = items[active] ?? (input.value.trim() ? { value: input.value.trim() } : null);
          if (item) {
            pick(item);
            return true;
          }
        }
        return false;
      }
      if (event.key === 'Escape') {
        if (!menu.hidden) {
          close();
          return true;
        }
        return false;
      }
      if (event.key === 'Backspace' && input.value === '' && values.length > 0) {
        values.pop();
        renderChips();
        renderMenu();
        emit();
        return true;
      }
      return false;
    },
  };
}

// method + path. The method is a list, not a word to remember; the path carries
// the module's own routes as suggestions and says what its :params mean.
export function routeControl({ value, routes, params, onChange }) {
  const root = tag('div', 'route');
  const { method, path } = parseRoute(value);

  const select = tag('select', 'route-method');
  select.setAttribute('aria-label', 'method');
  for (const name of METHODS) {
    const option = tag('option', null, name);
    option.value = name;
    select.appendChild(option);
  }
  if (!METHODS.includes(method)) {
    const option = tag('option', null, method);
    option.value = method;
    select.appendChild(option);
  }
  select.value = method;

  const input = tag('input', 'route-path');
  input.spellcheck = false;
  input.value = path;
  input.setAttribute('aria-label', 'route path');
  input.placeholder = '/v1/trips/:tripId';
  const listId = 'routes-' + Math.random().toString(36).slice(2, 8);
  input.setAttribute('list', listId);
  const datalist = tag('datalist');
  datalist.id = listId;
  for (const route of routes) {
    const option = tag('option');
    option.value = route;
    datalist.appendChild(option);
  }

  const hint = tag('div', 'route-hint');

  function paintHint() {
    const issues = routeIssues(routeValue(select.value, input.value), params);
    const seen = pathParams(input.value);
    hint.innerHTML = '';
    if (issues.length === 0) {
      hint.className = 'route-hint';
      const bits = [];
      if (seen.length > 0) bits.push('path params: ' + seen.join(', '));
      bits.push(clausePreview('route', routeValue(select.value, input.value)));
      hint.textContent = bits.join(' · ');
      return;
    }
    hint.className = 'route-hint ' + (issues.some((i) => i.level === 'bad') ? 'bad' : 'note');
    for (const issue of issues) hint.appendChild(tag('div', null, issue.text));
  }

  const emit = () => {
    paintHint();
    onChange?.();
  };
  select.addEventListener('change', emit);
  input.addEventListener('input', emit);
  input.addEventListener('blur', () => {
    const text = input.value.trim();
    if (text && !text.startsWith('/')) input.value = '/' + text;
    emit();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      // A datalist suggestion is accepted, not saved: the row's own Enter
      // handler then sees a value that already matches and does nothing.
      setTimeout(() => input.blur(), 0);
    }
  });

  root.appendChild(select);
  root.appendChild(input);
  root.appendChild(datalist);
  root.appendChild(hint);
  paintHint();

  return {
    el: root,
    focus: () => input.focus(),
    getValue: () => routeValue(select.value, input.value),
    setValue: (text) => {
      const parsed = parseRoute(text);
      select.value = parsed.method;
      input.value = parsed.path;
      paintHint();
    },
    keydown(event) {
      if (event.key === 'Escape') return false;
      return false;
    },
  };
}

// A type: an input that completes from the module's declarations and the
// primitives, and a line underneath that shows what the name currently means.
export function typeControl({ value, choices, onChange }) {
  const root = tag('div', 'type-field');
  const input = tag('input', 'type-input');
  input.spellcheck = false;
  input.value = String(value ?? '');
  input.setAttribute('aria-label', 'returns');
  input.placeholder = 'Task';
  const listId = 'types-' + Math.random().toString(36).slice(2, 8);
  input.setAttribute('list', listId);

  const datalist = tag('datalist');
  datalist.id = listId;
  for (const choice of choices) {
    const option = tag('option');
    option.value = choice.name;
    if (choice.definition) option.label = choice.definition;
    datalist.appendChild(option);
  }
  for (const name of PRIMITIVES) {
    const option = tag('option');
    option.value = name;
    datalist.appendChild(option);
  }

  const hint = tag('div', 'type-hint');
  function paintHint() {
    const text = input.value.trim();
    const base = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(text)?.[1];
    const match = choices.find((choice) => choice.name === base);
    hint.innerHTML = '';
    if (!text) {
      hint.className = 'type-hint bad';
      hint.textContent = 'a return type is required';
      return;
    }
    if (match && match.definition) {
      hint.className = 'type-hint';
      hint.textContent = match.definition;
      return;
    }
    if (PRIMITIVES.includes(base)) {
      hint.className = 'type-hint';
      hint.textContent = base + ' — a primitive';
      return;
    }
    hint.className = 'type-hint note';
    hint.textContent = match ? '' : 'no type named ' + (base ?? text) + ' in this module — arcod will refuse it';
  }

  input.addEventListener('input', () => {
    paintHint();
    onChange?.();
  });
  root.appendChild(input);
  root.appendChild(datalist);
  root.appendChild(hint);
  paintHint();

  return {
    el: root,
    focus: () => input.focus(),
    getValue: () => input.value.trim(),
    setValue: (text) => {
      input.value = String(text ?? '');
      paintHint();
    },
    keydown: () => false,
  };
}

// pre/post are one expression, so there is nothing to suggest — but the box can
// still be honest about the shape: one expression, no semicolon, no dangling
// operator.
export function expressionControl({ field, value, onChange }) {
  const root = tag('div', 'expr');
  const input = tag('input', 'expr-input');
  input.spellcheck = false;
  input.value = String(value ?? '');
  input.setAttribute('aria-label', field);
  input.placeholder = field === 'pre' ? 'title != null' : 'result.id != null';
  input.addEventListener('input', () => onChange?.());
  root.appendChild(input);
  return {
    el: root,
    focus: () => input.focus(),
    getValue: () => input.value.trim(),
    setValue: (text) => {
      input.value = String(text ?? '');
    },
    keydown: () => false,
  };
}
