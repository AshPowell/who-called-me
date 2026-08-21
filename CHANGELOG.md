# Changelog

## 0.8.2

- Find Vue component opening tags when the first attribute starts on the next line.

## 0.8.1

- Replace project-specific documentation examples with neutral component names.

## 0.8.0

- Remove the redundant Find Vue Component Usages at Cursor command.
- Keep one clear file-based usage command and the existing component definition navigation.

## 0.7.0

- Add a reverse usage index mapping Vue component and Blade view names to candidate files.
- Run detailed usage matching only against indexed candidate files instead of the full workspace.
- Warm the usage index quietly after activation by default.
- Reindex only files which are edited, created or renamed.
- Add a setting to disable background index warming.

## 0.6.0

- Add a bounded, on-demand memory cache for workspace file lists and decoded file contents.
- Cache comment-masked contents so later usage searches avoid repeating that work.
- Return repeated identical lookups immediately from the completed-result cache.
- Invalidate changed cache entries when files are edited, created, deleted or renamed.
- Add configurable cache enablement and memory limit settings.
- Add a Clear Workspace Cache command.

## 0.5.0

- Rename the extension to Who Called Me? – Vue & Blade Usages.
- Add Find Blade Template Usages to Blade Explorer, editor and editor-tab context menus.
- Derive dotted Laravel view names from configurable view roots.
- Find Blade layouts and partials used by directives, view helpers, facades, routes, modern and legacy mailables, and assertions.
- Find anonymous Blade components used through `<x-...>` and static dynamic-component tags.
- Add CodeLens usage counts to Blade templates.
- Add Cmd+Click and Ctrl+Click navigation from anonymous Blade component tags to their template files.
- Generalise the editor context command to Go to Component Definition for Vue and Blade components.
- Ignore Blade comments by default.

## 0.4.0

- Add native Cmd+Click and Ctrl+Click navigation from component tags to `.vue` source files.
- Add a Go to Vue Component Definition editor context-menu command.
- Resolve definitions through local import aliases, component registration aliases and `components.d.ts`.
- Fall back to filename, kebab-case, PascalCase, `index.vue` and explicit component-name conventions.
- Return all candidates through VS Code's normal definition picker when names are ambiguous.

## 0.3.0

- Find usages of a component tag selected at the cursor.
- Resolve default-import, named-import, async-import and registration aliases.
- Resolve generated global aliases from `components.d.ts`.
- Ignore commented-out usages by default while preserving exact locations.
- Show one result per file and line, with a configurable result limit.
- Add an editor-title action and a cached usage-count CodeLens.
- Continue showing results in Peek References without changing the Search view.

## 0.2.0

- Show results in Peek References without changing the workspace Search view.
- Scan workspace files through the VS Code file-system API.
- Add configurable file exclusions and maximum file size.

## 0.1.0

- Find Vue component template usages in PascalCase and kebab-case.
- Find optional script, registration and dynamic component references.
- Add commands to Explorer, editor and editor-tab context menus.
- Derive the component name from the parent directory for `index.vue` files.
