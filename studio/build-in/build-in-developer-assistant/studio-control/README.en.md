# Studio Control

Studio Control is the `studio-control` Workflow entry inside the steamharness assistant aggregate. Both entries share the steamharness assistant projectId, dependencies, installation and version; `main` remains the default Conversation entry. The steamharness assistant discovers and calls its control operations on demand through `steamharness mcp <assistant-project-dir> --entry studio-control`.

Open the steamharness assistant project root in Studio to run the `studio-control` entry and select an internal operation without starting a model conversation. Studio recognizes the steamharness assistant projectId and entry ID and provides a control connection for the run. Direct runs default to the aggregate root and registered workspace scope; closing the last run tab revokes the connection. This directory is not an independent project or installation.

| Entrypoint | Capability |
| --- | --- |
| `search_store_projects` / `get_store_project` | Browse by `query`, `type`, and `page`; use the Store `entryId` to inspect a listing, releases, and installations in scope |
| `get_store_status` | Check profile and code reviews for a source `projectDir`, or updates for an installation |
| `download_store_project` | Import an `entryId` into a new folder, optionally specifying a `version` and existing `parentDir` |
| `update_store_project` | Update the installation selected by `entryId` and `projectDir` after confirmation |
| `publish_store_project` | Apply, save a draft, submit a profile, or upload code for review |
| `get_configurations` | Query or fully export fields, profiles, values, selection and revision for an explicit local or Server project |
| `manage_configurations` | Manage profiles and custom fields, set or clear values, or atomically import; revision checks apply and read-only mode rejects writes |
| `open_configurations` | Open the selected project's configuration panel |
| `studio_state` | Read the run's permission policy, path access, workspace, editor, themes, views and `projectCreation` (default parent and starter templates). |
| `create_local_project` | Create a source project with a listed starter `templateId` and a single folder `name`. Returns `projectDir` and `projectId`. Defaults to `~/Documents/steamharness-projects` unless an authorized absolute `parentDirectory` is supplied. Does not overwrite, import or run projects. |
| `get_entries` | Read registered entries, types and code roots |
| `import_local_project` | Add a local source project to the current library using `projectDir` and `projectId` from `get_entries`. Does not run the project. Unavailable in read-only mode. |
| `open_file` | Open a permitted file at an optional one-based line and column |
| `get_diagnostics` | Read VS Code errors and warnings within the permission scope or for one file |
| `set_theme` | Select an installed theme by the name returned by the state tool |
| `open_terminal` | Open a terminal in a permitted directory without sending or executing commands |
| `show_view` | Show Explorer, Search, Source Control, Terminal or steamharness assistant |

Store writes require sign-in and are unavailable in read-only mode. Before publishing, call `get_store_status`. Pass `publish_store_project` a JSON string `input` containing `projectDir` and an `action`:

1. `apply` writes the Store entry ID to the source manifest. Skip this step for a bound project.
2. `saveProfile` saves `title`, `description`, and the boolean `usesSystemAI`. Include the latest `revisionId` if a profile exists.
3. `submitProfile` takes the draft's `revisionId`. `submitCode` takes the manifest's `version`. Submit both in the same turn without waiting for either approval. Retry only the part that needs changes.
4. When `get_store_status` returns `readyToList: true`, direct the user to `consoleUrl` to select **Confirm listing**. The tool cannot list a project. `listed` may describe an older live version.

Configuration operations work with the panel closed. Pass a JSON `input` with `storage: "local"` plus `projectDir` and `entryId`, or `storage: "server"` plus `projectId`, `entryId` and `target`. Query first, then pass the returned `revision` and explicit profile `id` for value/profile changes. Import generates new IDs and preserves selection. Exports include all sensitive values. See [Project configurations](../../../../docs/en/concepts/project-configuration.mdx).

The optional `projectDir` parameter of `get_entries` selects an aggregate project allowed by the current permission policy, defaulting to the running project or steamharness assistant working directory. It returns `projectId`, `projectDir`, `defaultEntry` and `entries`. Each entry includes its ID, type, name, code root, entry file and configuration definition. Entries belong to one aggregate project. The current Permission policy still controls file access.

Diagnostics match files by their canonical paths while retaining entries registered through the original path or a symlink. File opening rechecks workspace, trust and session availability after loading the document, preventing editor display after revocation.

`set_theme` explicitly selects a theme in manual mode, turning off automatic system color-scheme and high-contrast detection. It updates an existing workspace override or otherwise the user's settings. Successful results include `theme` and `mode: "manual"`. Automatic system detection can be restored in VS Code settings.

Studio creates an authenticated loopback endpoint for each steamharness assistant session and injects `STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL` and `STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN`. The steamharness assistant forwards the run's Permission through the MCP child environment `STEAMHARNESS_STUDIO_CONTROL_PERMISSION_POLICY`, outside model tool arguments. `auto` permits any local directory accessible to the process. `workspace` and `read-only` keep the registered workspace boundaries, checking symlinks against their real paths. `studio_state` returns `permissionPolicy` and `pathAccess` (`all` or `workspace`). Removing a root, revoking workspace trust or closing the session invalidates control. Editor actions follow tool permissions and Build/Plan approval rules; state, diagnostic and entry-registry reads are automatically approved.

Legacy Desktop Dock, launch-at-login, updates and cloud-app publication are not offered. Calling from a regular CLI or an MCP server without a host connection fails explicitly. A Studio Node extension host is required; the browser-only extension has no local control service.

Run `pnpm typecheck`, `pnpm test`, `pnpm coverage` and `pnpm build` from the parent steamharness assistant project. Tests use isolated host mocks and real stdio MCP to verify the embedded entry, authentication, cancellation and all three permission policies. Studio daily checks run in the background.
