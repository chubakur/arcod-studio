// The scaffold a project starts from, in the compiler's own words.
//
// main.arc is \`specSource\` from the vendored compiler, so the template is not
// copied into this repo and cannot drift from \`arcod new\`. The other two files
// are what the CLI writes next to it; \`scripts/build-site.mjs\` captures their
// bytes from the CLI at build time and fails the build if the template moved.

import { isValidName, specSource } from '../web/vendor/arcod/new.js?v=b4eee81c';

export function projectName(name) {
  const slug = String(name ?? '').trim().toLowerCase();
  if (!isValidName(slug)) {
    throw new Error('a project name starts with a letter and holds a-z, 0-9, - or _: todo-list');
  }
  return slug;
}

// The bundle an export contains, as paths inside the project directory. The
// current text is passed in: an export is the project as edited, not a fresh
// template.
export function projectFiles({ name, since, spec, gitignore, implReadme }) {
  const slug = projectName(name);
  return [
    { path: slug + '/main.arc', text: spec ?? specSource(slug, since) },
    { path: slug + '/.gitignore', text: gitignore },
    { path: slug + '/impl/README.md', text: implReadme },
  ];
}
