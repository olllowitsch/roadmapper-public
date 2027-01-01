import { agentArchiveName } from './agent-download.js';
import { escapeHtml, installationVersionMarkup } from './html.js';
import type { InstallationBuild } from './installation-build.js';
import { maxRoadmapNumber } from './roadmap-number.js';
import { promptBytes } from './prompt-limits.js';

type Severity = 'success' | 'warning' | 'error';
export type Status = { text: string; severity: Severity };

function statusValue(label: string, { text, severity }: Status): string {
  return `<dt>${label}</dt><dd><span class="status-icon" data-severity="${severity}" aria-hidden="true"></span>${text}</dd>`;
}

export function statusSummary({ severity }: Status): string {
  return { success: 'Installation ready', warning: 'Migrations pending', error: 'Installation unavailable' }[severity];
}

export function uiPage(name: string, version: string, database: Status, migrations: Status, build?: InstallationBuild): string {
  const title = escapeHtml(name);
  const severity = migrations.severity;
  const buildDetails = [build?.commit, build?.tree && 'Tree ' + build.tree, build?.builtAt, build?.installedCheckpoint].filter(Boolean).join('\n');
  const archive = agentArchiveName(version);
  const effortOptions = `<option value="">CLI default</option>
                          <option>none</option><option>minimal</option><option>low</option><option>medium</option>
                          <option>high</option><option>xhigh</option><option>max</option><option>ultra</option>`;

  return `<!doctype html>
<html lang="en" class="dapp-document">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <link rel="stylesheet" href="/assets/brosoft-ui/app-shell.css">
  <link rel="stylesheet" href="/assets/brosoft-ui/layout.css">
  <link rel="stylesheet" href="/assets/brosoft-ui/grid.css">
  <link rel="stylesheet" href="/assets/roadmapper.css">
  <script type="importmap">
    {"imports":{"@brosoft/ui/layout":"/assets/brosoft-ui/layout/index.js","@brosoft/ui/grid":"/assets/brosoft-ui/grid/index.js"}}
  </script>
  <script type="module" src="/assets/roadmapper.mjs"></script>
</head>
<body class="dapp-document__body">
  <div class="dapp-shell">
    <header class="dapp-header">
      <div class="instance-caption"><h1 id="instance-caption">${title}</h1>
        ${installationVersionMarkup(build)}</div>
      <label for="pages">Pages</label>
      <select id="pages">
        <option value="dashboard">Dashboard</option><option value="projects" selected>Projects</option>
        <option value="agents">Agents</option><option value="health">System Health</option>
      </select>
      <button id="health-header" type="button" aria-controls="system-panel"><span class="status-icon" data-severity="unknown" aria-hidden="true"></span>System Health Unknown</button>
      <button id="settings-open" type="button" aria-haspopup="dialog" aria-controls="settings-dialog">General Settings</button>
      <button id="project-settings-open" type="button" aria-haspopup="dialog" aria-controls="project-settings">Project Settings</button>
      <a href="/operator-sessions">Operator sessions</a>
      <form method="post" action="/logout"><button type="submit">Sign out</button></form>
    </header>
    <dialog id="settings-dialog" aria-labelledby="settings-heading">
      <h2 id="settings-heading">General Settings</h2>
      <div class="dialog-body">
      <form id="settings-form" class="field-rows">
        <label for="instance-name">Title</label>
        <input id="instance-name" type="text" value="${title}" maxlength="200" required autofocus>

        <label id="weekly-reserve-setting" hidden>
          Fixed weekly quota reserve (%)
          <input id="weekly-reserve-percent" type="number" min="0" max="100" step="1" required disabled>
        </label>
      <label for="quota-source">Codex quota source</label>
      <div id="codex-quota">
        <select id="quota-source" aria-label="Codex quota source"><option value="">Select quota source</option></select>
      </div>
      </form>
      <form id="mcp-settings-form" aria-labelledby="mcp-settings-heading">
        <h3 id="mcp-settings-heading">MCP</h3>
        <div id="mcp-mode-help">
          This mode applies only to MCP operator actions across all projects. It persists after sign-out and restart. Changing it clears pending requests and unused approvals.
          <ul>
            <li><strong>Confirm</strong> (default) requires one-time browser approval for each request. Requests and approvals have no timeout.</li>
            <li><strong>Permit</strong> lets an authorized assistant act on your explicit order with <code>confirm=true</code>, even while you are signed out.</li>
            <li><strong>Deny</strong> restricts these actions to the browser.</li>
          </ul>
        </div>
        <div class="project-actions">
          <label for="mcp-mode">MCP mode</label>
          <select id="mcp-mode" aria-describedby="mcp-mode-help" disabled>
            <option value="confirm">Confirm</option>
            <option value="permit">Permit</option>
            <option value="deny">Deny</option>
          </select>
          <button id="mcp-mode-save" disabled>Save MCP mode</button>
          <span id="mcp-mode-feedback" role="status"></span>
        </div>
        <div id="mcp-mode-error" role="alert" class="dialog-error"></div>
        <a id="mcp-operator-approvals" href="/operator-approvals" target="_blank" rel="noopener">Review, reject or revoke operator approvals (opens in a new tab)</a>
      </form>
      <section id="system-panel"><h3>System Status</h3>
              <dl id="central-status">
                ${statusValue('PostgreSQL', database)}
                ${statusValue('Schema migrations', migrations)}
                <dt>Web request</dt><dd id="health-web">Responded</dd>
                <dt>Last complete backup</dt><dd id="health-backup">Unknown</dd>
              </dl>
              <h4>System Health</h4>
              <label for="health-scope">Health scope</label>
              <select id="health-scope"><option value="global">All hosts</option><option value="project" disabled>Selected project</option></select>
              <p id="health-summary"><span class="status-icon" data-severity="unknown" aria-hidden="true"></span>Unknown</p>
              <p id="health-information" hidden></p>
              <p>CPU and RAM come from the agent’s visible Linux /proc. Storage is limited to the filesystem views at root, workspace root and spool.</p>
              <div id="health-table" class="host-grid" hidden></div>
              <section id="project-storage" hidden>
                <h3>Project storage</h3>
                <p id="project-stored-output"></p>
                <p>Workspace rows estimate allocated blocks and can overlap, including shared repositories. Spool is a shared host measurement. Filesystem capacity appears in the host table. These values have no combined total.</p>
                <ul id="project-storage-paths"></ul>
              </section>
            </section>
      </div>
      <div class="dialog-footer">
        <div id="settings-error" role="alert" class="dialog-error"></div>
        <button type="submit" form="settings-form">Save settings</button>
        <button id="settings-close" type="button">Cancel</button>
      </div>
    </dialog>
    <div id="settings-feedback" role="status"></div>
    <dialog id="project-settings" aria-labelledby="project-settings-heading">
      <div class="settings-title">
        <h2 id="project-settings-heading">Project Settings</h2>
        <button type="button" id="project-settings-close">Close</button>
      </div>
      <div id="project-tabs" role="tablist" aria-label="Project Settings">
            <button type="button" role="tab" id="backlog-tab" aria-controls="backlog-panel" aria-selected="false" tabindex="-1" value="backlog">Backlog</button>
            <button type="button" role="tab" id="context-tab" aria-controls="context-panel" aria-selected="false" tabindex="-1" value="context">Project Context</button>
            <button type="button" role="tab" id="workspaces-tab" aria-controls="workspaces-panel" aria-selected="false" tabindex="-1" value="workspaces">Workspaces</button>
            <button type="button" role="tab" id="agents-tab" aria-controls="agents-panel" aria-selected="false" tabindex="-1" value="agents">Agents</button>
            <button type="button" role="tab" id="projects-tab" aria-controls="projects-panel" aria-selected="false" tabindex="-1" value="projects">Project</button>
            <button type="button" role="tab" id="workflow-tab" aria-controls="workflow-panel" aria-selected="false" tabindex="-1" value="workflow">Workflow</button>
            <button type="button" role="tab" id="ai-tab" aria-controls="ai-panel" aria-selected="false" tabindex="-1" value="ai">AI Defaults</button>
      </div>
            <section id="context-panel" class="dapp-tab-panel panel-body" role="tabpanel" aria-labelledby="context-tab" tabindex="0" data-app-tab-panel="context" data-initial-content="true" hidden inert>
              <p id="context-empty">Select a project to view its context documents.</p>
              <div id="context-documents" hidden>
                <p id="context-mode" hidden></p>
                <label for="context-document">Context document</label>
                <select id="context-document"></select>
                <button type="button" id="context-new">New document</button>
                <form id="context-form" hidden>
                  <fieldset>
                    <label for="context-name">Document name</label>
                    <input type="text" id="context-name" autocomplete="off" required>
                    <label for="context-content">Markdown</label>
                    <textarea id="context-content" rows="14" spellcheck="false"></textarea>
                    <div class="project-actions"><button type="submit" id="context-save">Save document</button></div>
                  </fieldset>
                </form>
                <p id="context-conflict" hidden></p>
                <div id="context-message" aria-live="polite"></div>
                <button type="button" id="context-retry" hidden>Retry loading documents</button>
              </div>
            </section>
            <section id="backlog-panel" class="dapp-tab-panel panel-body" role="tabpanel" aria-labelledby="backlog-tab" tabindex="0" data-app-tab-panel="backlog" data-initial-content="true" hidden inert>

              <p id="backlog-mode">Select a project to view its backlog.</p>
              <div id="backlog-content" hidden>
                <div class="project-actions"><button type="button" id="backlog-new">New entry</button>
                  <button type="button" id="backlog-reload">Reload backlog</button></div>
                <div id="backlog-grid"></div>
                <form id="backlog-form" hidden>
                  <label id="backlog-history-label">Revision history <select id="backlog-history"></select></label>
                  <fieldset>
                    <label>Backlog ID <input name="id" placeholder="Automatic or BL-010" autocomplete="off"></label>
                    <label>Category <input name="category" required></label>
                    <label>Title <input name="title" required></label>
                    <label>Description <textarea name="description" rows="4"></textarea></label>
                    <label>Origin <textarea name="origin" rows="2"></textarea></label>
                    <label>Priority <select name="priority"><option value="low">Low</option><option value="normal" selected>Normal</option><option value="high">High</option></select></label>
                    <label>Status <select name="status"><option value="open">Open</option><option value="deferred">Deferred</option><option value="done">Done</option></select></label>
                    <label>Roadmap assignment <select name="assignment"></select></label>
                    <button type="submit">Save entry</button>
                  </fieldset>
                </form>
                <section id="backlog-transfer" hidden>
                  <h3>Transfer entries to a Concept checkpoint</h3>
                  <form>
                    <label>Backlog entries <select name="entries" multiple required></select></label>
                    <label>Target milestone <select name="milestone" required></select></label>
                    <label>Checkpoint number <input type="number" name="number" min="1" max="${maxRoadmapNumber}" step="1" required></label>
                    <label>Checkpoint title <input name="title" required></label>
                    <button type="submit">Create Concept from selected entries now</button>
                  </form>
                </section>
              </div>
              <p id="backlog-message" role="status"></p>
            </section>
            <section id="workspaces-panel" class="dapp-tab-panel panel-body" role="tabpanel" aria-labelledby="workspaces-tab" tabindex="0" data-app-tab-panel="workspaces" data-initial-content="true" hidden inert>
              <h2 id="workspace-heading">Select a project to view its workspaces.</h2>
              <p id="workspace-mode" hidden></p>
              <div id="workspace-controls" hidden>
                <label for="workspace-select">Workspace</label>
                <select id="workspace-select"></select>
                <div class="project-actions">
                  <button type="button" id="workspace-new">New workspace</button>
                  <button type="button" id="workspace-remove" hidden>Remove workspace</button>
                </div>
                <form id="workspace-form" hidden>
                  <fieldset>
                    <label for="workspace-name">Workspace name</label>
                    <input id="workspace-name" required>
                    <label for="workspace-agent">Agent</label>
                    <select id="workspace-agent" required></select>
                    <label for="workspace-directory">Working directory</label>
                    <input id="workspace-directory" required>
                    <label for="workspace-repository">Local repository path</label>
                    <input id="workspace-repository" aria-describedby="workspace-git-help">
                    <label for="workspace-branch">Local main branch</label>
                    <input id="workspace-branch">
                    <label for="workspace-primary">Primary workspace</label>
                    <input id="workspace-primary" type="checkbox">
                    <label for="workspace-code-profile">CODE execution profile</label>
                    <select id="workspace-code-profile">
                      <option value="restricted">Restricted</option>
                      <option value="isolated-tests">Isolated tests (automated stage unavailable)</option>
                      <option value="development">Development (private build and tests)</option>
                      <option value="development-db">Development with authorized test database</option>
                    </select>
                    <p>Milestone REVIEW and VALIDATE run with restricted permissions.</p>
                    <p id="workspace-administrative-status" role="status" hidden></p>
                    <p id="workspace-git-help">Use absolute, canonical paths on the assigned agent. The repository is optional and must be a Git checkout directly inside the working directory. Development also requires a primary workspace and a main branch. Administrative test operations require an opted-in host and explicit workspace authorization. Their supported operation is a temporary PostgreSQL database.</p>
                    <div class="project-actions">
                      <button type="submit" id="workspace-save">Save workspace</button>

                    </div>
                  </fieldset>
                </form>
              </div>
              <div id="workspace-message" aria-live="polite"></div>
              <button type="button" id="workspace-retry" hidden>Retry loading workspaces</button>
            </section>
            <section id="agents-panel" class="dapp-tab-panel panel-body" role="tabpanel" aria-labelledby="agents-tab" tabindex="0" data-app-tab-panel="agents" data-initial-content="true" hidden inert>
              <button type="button" id="agent-new">New agent</button>
              <form id="agent-form" hidden>
                <fieldset>
                  <label for="agent-name">Agent name</label>
                  <input id="agent-name" maxlength="200" required>
                  <label for="agent-hostname">Hostname</label>
                  <input id="agent-hostname" maxlength="253" spellcheck="false" autocapitalize="none" required>
                  <div class="project-actions">
                    <button type="submit">Create agent</button>
                  </div>
                </fieldset>
              </form>
              <p id="agent-create-message" aria-live="polite"></p>
              <dialog id="agent-provisioning" aria-labelledby="agent-provisioning-title">
                <h2 id="agent-provisioning-title">Install the agent</h2>
                <p>Save the token securely before closing this window. It is shown only once.</p>
                <dl>
                  <dt>Agent UUID</dt><dd><code id="agent-created-id"></code></dd>
                  <dt>Agent token</dt><dd><code id="agent-created-token"></code></dd>
                </dl>
                <p id="agent-replace" hidden>Replace the token securely on the host. Keep the UUID and spool directory. Restart the agent after checking running work.</p>
                <ol id="agent-install">
                  <li>Download the <a href="/downloads/${archive}">Linux amd64 agent archive</a> and its
                    <a href="/downloads/${archive}.sha256">SHA-256 checksum</a> to the target host over trusted HTTPS.</li>
                  <li>Verify the archive with <code>sha256sum --strict -c ${archive}.sha256</code> and extract it.</li>
                  <li>Run <code>./install-agent.sh</code> as root with the intended workspace names.
                    Enter this site's HTTPS origin, the UUID and the token on the private console.
                    Use <code>--ca-file</code> for a verified private CA or <code>--input-file</code> for a root-only input file.</li>
                  <li>Check for <strong>Online</strong> in Agents after the first heartbeat.</li>
                </ol>
                <p>If you lose the token, rotate it in Agents.</p>
                <form method="dialog"><button type="submit" autofocus>Done</button></form>
              </dialog>
              <p id="agents-message" aria-live="polite"></p>
              <div id="agents-table" class="host-grid" hidden></div>
            </section>
            <section id="projects-panel" class="dapp-tab-panel panel-body" role="tabpanel" aria-labelledby="projects-tab" tabindex="0" data-app-tab-panel="projects" data-initial-content="true" hidden inert>
            <button type="button" id="new-project" disabled>New project</button>
            <div id="project-archive">

              <label class="project-archive-label" for="archived-project">Select archived project</label>
              <select id="archived-project" disabled><option value="">Loading…</option></select>
            </div>
              <p id="project-empty">Select a project or create one.</p>
              <div id="project-message" aria-live="polite"></div>
              <button type="button" id="project-import-open">Import project…</button>
              <button type="button" id="project-retry" hidden>Retry loading projects</button>
              <form id="project-form" hidden>
                <p id="project-mode" hidden></p><p id="project-import-origin" hidden></p>
                <fieldset>
                  <label for="project-name">Name</label>
                  <textarea id="project-name" rows="1" autocomplete="off" required></textarea>
                  <label for="project-description">Description</label>
                  <textarea id="project-description" rows="4"></textarea>
                  <div class="project-actions">
                    <button type="submit" id="project-save">Save changes</button>
                    <button type="button" id="project-archive-action" hidden>Archive project</button>
                    <button type="button" id="project-restore" hidden>Restore project</button>
                    <button type="button" id="project-export" hidden>Export project…</button>
                    <a id="project-export-download" hidden>Download project package</a>
                  </div>
                </fieldset>
              </form>

              <form id="environment-form" class="field-rows" hidden>
                <p id="environment-roles"></p>
                <label for="environment-project">TestEnvironment (optional)</label>
                <select id="environment-project"></select>
                <div class="project-actions">
                  <button type="submit" id="environment-save" disabled>Save TestEnvironment</button>
                </div>
              </form>

              <section id="project-versions" hidden><h3>Product versions</h3>
              <button type="button" id="product-version-new">New product version</button>
              <form id="product-version-form" hidden>
                <label for="version-name">Version name</label>
                <input id="version-name" required>
                <button type="submit">Create product version now</button>
                <button type="button" id="product-version-cancel">Cancel</button>
              </form>
              <div id="product-version-message" aria-live="polite"></div>
              <section id="product-release" aria-label="Product release" hidden>
                <div id="product-release-status" aria-live="polite"></div>
                <div id="product-release-error" role="alert" class="dialog-error"></div>
                <button type="button" id="product-release-action" hidden></button>
                <section id="product-release-notes" data-detail="Release notes" hidden>
                  <pre></pre>
                </section>
              </section>
              </section>
              <dialog id="project-import-dialog" aria-labelledby="project-import-heading">
                <h3 id="project-import-heading">Import project</h3>
                <form id="project-import-form">
                  <label for="project-import-file">M100.10 project package</label>
                  <input type="file" id="project-import-file" accept=".json,application/json" required>
                  <button type="button" id="project-import-preview">Check package</button>
                  <p id="project-import-source" hidden></p>
                  <fieldset id="project-import-mapping" hidden><legend>Target workspace assignments</legend></fieldset>
                  <p id="project-import-status" role="status"></p>
                  <div class="project-actions">
                    <button type="submit" id="project-import-confirm" hidden>Confirm import</button>
                    <button type="button" id="project-import-close">Close</button>
                  </div>
                </form>
              </dialog>
              <dialog id="project-export-dialog" aria-labelledby="project-export-heading">
                <h3 id="project-export-heading">Export project</h3>
                <p>Git history, job output and project text can contain sensitive data. Handle the package as you would the original project.</p>
                <form method="dialog" class="project-actions">
                  <button value="cancel" autofocus>Cancel</button>
                  <button value="export">Prepare export</button>
                </form>
              </dialog>
            </section>
      <section id="workflow-panel" class="panel-body" role="tabpanel" aria-labelledby="workflow-tab" hidden inert>
        <p id="workflow-empty">Select a project to configure its workflow.</p>
        <div id="workflow-settings" hidden>
        <p>Set Auto on the milestone’s Development tab. Acceptance always requires your decision.</p>
            <div id="workflow-error" role="alert"></div>
            <div id="workflow-feedback" role="status"></div>
            <section id="token-budget" data-detail="Token usage and targets" hidden>
              <p>Optional targets highlight reported usage for comparison. Jobs continue when a target is reached or token measurements are incomplete. Leave a field empty to clear its target.</p>
              <button type="button" id="usage-refresh">Refresh statistics</button>
              <button type="button" id="usage-export" disabled>Export JSON</button>
              <div id="usage-message" role="status"></div>
              <div id="usage-data"></div>
            </section>
            <div id="weekly-protection" hidden>
              <label for="weekly-source">Weekly quota protection</label>
              <select id="weekly-source" disabled></select>
              <div id="weekly-status" role="status"></div>
            </div>
            <button type="button" id="workflow-save-settings" disabled>Save quota source</button>
        </div>
      </section>
      <section id="ai-panel" class="panel-body" role="tabpanel" aria-labelledby="ai-tab" hidden inert>
        <div>
            <p id="defaults-message" role="status"></p>
                <button type="button" id="project-ai-open" hidden>Reload AI defaults</button>
                <form id="project-ai-form" hidden>
                  <fieldset>
                    <div class="ai-scroll">
                      <table id="ai-profiles" aria-label="Project defaults for all workspaces">
                        <thead><tr><th>Parameter</th><th scope="col">CODE</th><th scope="col">REVIEW</th></tr></thead>
                        <tbody>${[
                          ['Executor / provider','ai-route',''], ['Model','ai-model',''], ['Reasoning','ai-effort',effortOptions],
                        ].map(([label, key, options]) => `<tr><th scope="row">${label}</th>${['CODE','REVIEW'].map(role => {
                          const attributes = `aria-label="${role} ${label.toLowerCase()}" id="${role === 'CODE' ? 'project' : 'review'}-${key}"`;
                          return `<td><select ${attributes}>${options}</select></td>`;
                        }).join('')}</tr>`).join('')}</tbody>
                      </table>
                    </div>
                    <p>Each milestone job starts a new session.</p>
                    <p id="project-ai-source"></p>
                    <p id="review-ai-source"></p>
                    <button type="submit" formnovalidate>Save AI defaults</button>
                    <p id="project-ai-save-state" aria-live="polite"></p>

                    <section id="provider-policy" hidden></section>
                  </fieldset>
                </form>
        </div>
      </section>
    </dialog>
    <main class="dapp-workspace">
      <section id="dashboard" class="panel-body" aria-labelledby="dashboard-heading" hidden>
        <h2 id="dashboard-heading">Project dashboard</h2>
        <p id="dashboard-message" role="status"></p>
        <h3>Active projects</h3><div id="dashboard-projects"></div>
        <section id="dashboard-archive"><h3>Archived projects</h3><ul></ul></section>
      </section>
      <div class="dapp-workspace__content">
        <section id="installation" class="panel-body">
          <div class="project-controls" hidden>
            <label for="active-project">Active projects</label>
            <select id="active-project" disabled><option value="">Loading…</option></select>
            <div id="project-roles" hidden></div>
          </div>
          <div id="roadmap-progress">Personal acceptance ·
                <span id="progress-count" aria-live="polite"></span>
              </div>
          <nav id="roadmap-sidebar" aria-labelledby="roadmap-tree-label" hidden>
            <h2 id="roadmap-tree-label">Roadmap</h2>
            <div class="project-controls" id="version-controls">
              <label for="roadmap-version">Product version</label>
              <select id="roadmap-version"></select>
              <label for="roadmap-view">View</label>
              <select id="roadmap-view" disabled>
                <option value="all">All functions</option>
                <option value="changes">Changes only</option>
              </select>
            </div>
            <div id="roadmap-tree-message" aria-live="polite"></div>
            <button type="button" id="roadmap-retry" hidden>Retry loading roadmap</button>
            <ul id="roadmap-tree"></ul>
          </nav>
        </section>
        <section id="details">
          <div id="detail-content">
            <section id="roadmap-panel" class="panel-body" aria-label="Roadmap" tabindex="0">
              <div id="roadmap-message" aria-live="polite"></div>
              <div id="roadmap-content">
              <h2 id="roadmap-heading">Select a project to view its roadmap.</h2>
              <div id="roadmap-tools" class="project-actions" hidden>
                <button type="button" id="planning-review-open" disabled>Planning review…</button>
                <button type="button" id="milestone-new">New milestone</button>
              </div>
              <p id="roadmap-metadata"><span id="roadmap-revision-label"></span><span id="checkpoint-refresh-message" aria-live="polite"></span></p>
              <p id="roadmap-mode" hidden></p>
              <form id="roadmap-form" novalidate hidden>
                <div class="roadmap-tabs" role="tablist" aria-label="Roadmap item">
                  <button type="button" role="tab" id="development-tab" aria-controls="development-panel" aria-selected="false" tabindex="-1" hidden>Development</button>
                  <button type="button" role="tab" id="definition-tab" aria-controls="definition-panel" aria-selected="true">Details</button>
                  <button type="button" role="tab" id="jobs-tab" aria-controls="jobs-panel" aria-selected="false" tabindex="-1" hidden>Jobs</button>
                  <button type="button" role="tab" id="history-tab" aria-controls="history-panel" aria-selected="false" tabindex="-1" hidden>History</button>
                </div>
                <section id="development-panel" role="tabpanel" aria-labelledby="development-tab" tabindex="0" hidden></section>
                <fieldset id="definition-panel" role="tabpanel" aria-labelledby="definition-tab" tabindex="0">
                  <label for="roadmap-number">Number</label>
                  <input type="number" id="roadmap-number" required min="1" max="${maxRoadmapNumber}" step="1" aria-describedby="roadmap-number-hint">
                  <span id="roadmap-number-hint" role="status" hidden></span>
                  <label for="roadmap-title">Title</label>
                  <input type="text" id="roadmap-title" required>
                  <div id="milestone-fields">
                    <label for="milestone-description">Description</label>
                    <small id="milestone-description-hint">Describe the shared technical approach, architecture and constraints for all checkpoints. Specify required access when starting the milestone.</small>
                    <textarea id="milestone-description" rows="4" spellcheck="false" aria-describedby="milestone-description-hint"></textarea>
                  </div>
                  <div id="checkpoint-fields" hidden>
                  <label id="checkpoint-product-version-label" for="checkpoint-product-version" hidden>Target product version
                    <select id="checkpoint-product-version"></select>
                  </label></div>
                </fieldset>

                <section id="jobs-panel" role="tabpanel" aria-labelledby="jobs-tab" tabindex="0" hidden>
                  <div class="job-toolbar">
                    <button type="button" id="job-new" hidden>New HELPER…</button>
                    <span id="helper-message" aria-live="polite"></span>
                    <span id="helper-stream-error" class="dialog-error" role="alert"></span>
                  </div>
                  <dialog id="job-dialog" aria-label="New HELPER">
                    <h3>New HELPER</h3>
                    <fieldset id="helper-fields" hidden>
                      <legend id="job-form-legend">HELPER</legend>
                      <label for="helper-kind">Executor</label>
                      <select id="helper-kind">
                        <option value="shell">Shell</option><option value="codex">Codex</option>
                      </select>
                      <label for="helper-workspace">Workspace</label>
                      <select id="helper-workspace"></select>
                      <label for="helper-title">Job title</label>
                      <input type="text" id="helper-title" maxlength="200">
                      <div id="helper-codex-settings" hidden>
                        <label for="job-provider">Provider</label>
                        <select id="job-provider"><option value="">CLI default · unknown</option></select>
                        <label for="helper-model-input">Model</label>
                        <input type="text" id="helper-model-input" list="model-options" autocomplete="off" maxlength="128" placeholder="CLI default" spellcheck="false">
                        <datalist id="model-options"></datalist>
                        <button type="button" id="model-default">Use CLI default model</button>
                        <p id="model-note" role="status"></p>
                        <label for="helper-reasoning-input">Reasoning</label>
                        <select id="helper-reasoning-input">
                          ${effortOptions}
                        </select>
                        <label for="helper-context-input">Project context (optional)</label>
                        <select id="helper-context-input" multiple size="3" aria-describedby="helper-context-note"></select>
                        <p id="helper-context-note">Select only documents free of secrets or credentials.</p>
                      </div>
                      <label id="helper-prompt-label" for="helper-prompt">Shell script</label>
                      <textarea id="helper-prompt" rows="4" maxlength="${promptBytes}" spellcheck="false" aria-describedby="helper-prompt-size"></textarea>
                      <p id="helper-prompt-size" data-limit="${promptBytes}" aria-live="polite"></p>
                      <button type="button" id="job-preview" hidden>Preview assignment</button>
                      <pre id="job-preview-size" role="status" hidden></pre>
                      <textarea id="job-preview-text" hidden readonly rows="12" aria-label="Assignment and requested profile"></textarea>
                      <button type="button" id="helper-start" disabled>Start HELPER</button>
                    </fieldset>
                    <div id="helper-workspace-error" class="dialog-error" role="alert"></div>
                    <div id="helper-context-error" class="dialog-error" role="alert"></div>
                    <div id="job-start-error" class="dialog-error" role="alert"></div>
                    <button type="button" id="job-close">Close</button>
                  </dialog>
                  <div id="job-layout"></div>
                  <div id="job-grid" aria-label="Jobs"></div>
                  <div id="job-title-filter-error" class="dialog-error" role="alert"></div>
                  <section id="helper-result" aria-label="Job details" tabindex="-1" hidden>
                    <div class="job-toolbar">
                      <div role="tablist" aria-label="Job details" id="job-tabs">
                        <button type="button" role="tab" id="job-result-tab" aria-controls="helper-summary" aria-selected="true">Result</button>
                        <button type="button" role="tab" id="job-output-tab" aria-controls="job-output" aria-selected="false" tabindex="-1">Output</button>
                        <button type="button" role="tab" id="job-details-tab" aria-label="Job details" aria-controls="job-details" aria-selected="false" tabindex="-1">Details</button>

                      </div>
                      <span><button type="button" id="helper-cancel" hidden>Cancel HELPER</button></span>
                      <span id="helper-status"><span aria-hidden="true" hidden></span> <span></span></span>
                    </div>
                    <div id="helper-cancel-error" class="dialog-error" role="alert"></div>
                    <button type="button" id="helper-cancel-dismiss" hidden>Dismiss cancellation error</button>
                    <div id="helper-summary" class="job-output" role="tabpanel" aria-labelledby="job-result-tab" tabindex="0"></div>
                    <pre id="job-output" class="job-output" role="tabpanel" aria-labelledby="job-output-tab" tabindex="0" hidden></pre>
                    <div id="job-details" role="tabpanel" aria-labelledby="job-details-tab" tabindex="0" hidden>
                      <dl>
                        <dt>Job ID</dt><dd id="helper-job-id-line"><code id="helper-job-id"></code>
                          <button type="button" id="helper-copy-job-id">Copy job ID</button>
                          <span id="helper-copy-feedback" role="status"></span>
                        </dd>
                        <dt>Executor</dt><dd id="helper-executor"></dd>
                        <dt>Provider</dt><dd id="helper-provider"></dd>
                        <dt>Workspace</dt><dd id="helper-workspace-name"></dd>
                        <dt>Working directory</dt><dd id="helper-directory"></dd>
                        <dt data-codex-detail hidden>Execution profile</dt><dd id="helper-profile" data-codex-detail hidden></dd>
                        <dt id="helper-isolated-test-label" hidden>Isolated test stage</dt><dd id="helper-isolated-test" hidden></dd>
                        <dt data-codex-detail hidden>Prompt profile</dt><dd id="helper-ai" data-codex-detail hidden></dd>
                        <dt>Requested model</dt><dd id="helper-model"></dd>
                        <dt>Requested reasoning</dt><dd id="helper-reasoning"></dd>
                        <dt>Resolved model at start</dt><dd id="helper-resolved-model"></dd>
                        <dt>Resolved reasoning at start</dt><dd id="helper-resolved-reasoning"></dd>
                        <dt data-codex-detail hidden>Observed model by turn</dt><dd id="helper-observed-model" data-codex-detail hidden></dd>
                        <dt data-codex-detail hidden>Observed reasoning by turn</dt><dd id="helper-observed-reasoning" data-codex-detail hidden></dd>
                        <dt data-codex-detail hidden>Observation coverage</dt><dd id="helper-turn-evidence" data-codex-detail hidden></dd>
                        <dt>Executor version</dt><dd id="helper-cli-version"></dd>
                        <dt data-codex-detail hidden>Job tokens</dt><dd id="helper-tokens" data-codex-detail hidden></dd>
                        <dt data-session-context hidden>Session context</dt><dd id="helper-session-context" data-session-context hidden></dd>
                        <dt data-codex-detail hidden>Session ID</dt><dd id="helper-session" data-codex-detail hidden></dd>
                        <dt>Created</dt><dd id="helper-created"></dd>
                        <dt>Started</dt><dd id="helper-started"></dd>
                        <dt>Finished</dt><dd id="helper-finished"></dd>
                        <dt>Duration</dt><dd id="helper-duration"></dd>
                        <dt id="helper-codex-finished-label" hidden>Executor finished</dt><dd id="helper-codex-finished" hidden></dd>
                        <dt id="helper-test-authorized-label" hidden>Test authorized</dt><dd id="helper-test-authorized" hidden></dd>
                        <dt id="helper-test-finished-label" hidden>Test finished</dt><dd id="helper-test-finished" hidden></dd>
                        <dt id="code-resume-label" hidden>Source session</dt><dd id="code-resume-session" hidden></dd>
                        <dt id="helper-exit-label">Exit code</dt><dd id="helper-exit"></dd>
                      </dl>
                      <h3 id="helper-script-label">Script</h3>
                      <pre id="helper-script" class="job-output" aria-labelledby="helper-script-label" tabindex="0"></pre>
                      <section id="code-definition-panel" hidden>
                        <h3 id="code-definition-label">Checkpoint definition snapshot</h3>
                        <pre id="code-definition" class="job-output" aria-labelledby="code-definition-label" tabindex="0"></pre>
                      </section>
                      <section data-codex-detail hidden>
                        <h3 id="helper-context-label">Context snapshot</h3>
                        <pre id="helper-context" class="job-output" aria-labelledby="helper-context-label" tabindex="0"></pre>
                      </section>
                    </div>
                  </section>
                </section>
                <div id="history-panel" role="tabpanel" aria-labelledby="history-tab" tabindex="0" hidden>
                  <label for="history-revision">Definition</label>
                  <select id="history-revision"></select>
                  <button type="button" id="history-open">Open definition</button>
                  <div id="history-message" aria-live="polite"></div>
                  <details id="history-receipt"></details>
                </div>
                <div class="project-actions" id="roadmap-actions" aria-labelledby="actions-heading" role="group" hidden>
                  <h3 id="actions-heading">Aktionen</h3>
                  <button type="button" id="history-current" hidden>Back to view definition</button>
                  <button type="button" id="checkpoint-version-new" hidden></button>
                  <button type="button" id="roadmap-move" hidden>Move to project…</button>
                  <button type="submit" form="roadmap-form" id="roadmap-save">Save changes</button>
                  <button type="button" id="checkpoint-new" hidden>New checkpoint</button>
                </div>
              </form>
              <dialog id="planning-review-dialog" aria-labelledby="planning-review-heading">
                <h3 id="planning-review-heading">Roadmap planning review</h3>
                <form id="planning-review-form">
                  <label for="planning-review-scope">Scope</label>
                  <select id="planning-review-scope">
                    <option value="project">Project</option>
                    <option value="milestone">Milestone</option>
                    <option value="checkpoint">Checkpoint</option>
                  </select>
                  <label for="planning-review-target" hidden>Roadmap item</label>
                  <select id="planning-review-target" hidden></select>
                  <label><input id="planning-review-model" type="checkbox"> Include optional model review</label>
                  <fieldset id="planning-review-profile" hidden>
                    <legend>Planner profile for this run</legend>
                    <label for="planning-review-model-name">Model (blank uses agent default)</label>
                    <input id="planning-review-model-name" maxlength="128">
                    <label for="planning-review-effort">Reasoning</label>
                    <select id="planning-review-effort">
                      <option value="">Agent default</option>
                      <option>none</option><option>minimal</option><option>low</option><option>medium</option>
                      <option>high</option><option>xhigh</option><option>max</option><option>ultra</option>
                    </select>
                  </fieldset>
                  <button type="submit" id="planning-review-run">Run planning review</button>
                </form>
                <label for="planning-review-history">Recent reviews</label>
                <select id="planning-review-history"><option value="">Choose a review</option></select>
                <button type="button" id="planning-review-refresh" disabled>Refresh review</button>
                <button type="button" id="planning-review-rerun" disabled>Re-evaluate this scope</button>
                <button type="button" id="planning-review-close">Close</button>
                <p id="planning-review-message" role="status"></p>
                <div id="planning-review-result"></div>
              </dialog>
              <dialog id="roadmap-move-dialog" aria-labelledby="roadmap-move-heading">
                <form id="roadmap-move-form">
                  <h3 id="roadmap-move-heading">Move to project</h3>
                  <label for="roadmap-move-project">Destination project</label>
                  <select id="roadmap-move-project" required></select>
                  <label for="roadmap-move-version">Destination product version</label>
                  <select id="roadmap-move-version" required></select>
                  <label for="roadmap-move-milestone">Destination milestone</label>
                  <select id="roadmap-move-milestone"></select>
                  <div id="roadmap-move-preview" aria-live="polite"></div>
                  <div id="roadmap-move-error" role="alert" class="dialog-error"></div>
                  <div class="project-actions">
                    <button type="button" id="roadmap-move-cancel">Cancel</button>
                    <button type="submit" id="roadmap-move-confirm">Preview move</button>
                  </div>
                </form>
              </dialog>
              </div>
            </section>
          </div>
        </section>
      </div>
    </main>
    <footer class="dapp-statusbar" data-severity="${severity}">
      <time class="dapp-statusbar__time" data-dapp-status-time></time>
      <div class="dapp-statusbar__state" role="status">
        <span class="status-icon" data-severity="${severity}" data-dapp-status-icon aria-hidden="true"></span>
        <span class="dapp-statusbar__message" data-dapp-status-message>${statusSummary(migrations)}</span>
      </div>
      <span id="quota-value" tabindex="0">Codex week: unknown</span>
      <button type="button" id="build-id" aria-label="Copy build ID"${build?.buildId ? '' : ' hidden'}${buildDetails ? ` title="${escapeHtml(buildDetails)}"` : ''}>${escapeHtml(build?.buildId ?? '')}</button>
      <span id="build-feedback" role="status"></span>
    </footer>
  </div>
</body>
</html>
`;
}
