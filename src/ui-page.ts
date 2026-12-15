import { agentArchiveName } from './agent-download.js';
import { escapeHtml, installationVersionMarkup } from './html.js';
import type { InstallationBuild } from './installation-build.js';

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
  const archive = agentArchiveName(version);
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
      <button id="health-header" type="button" aria-controls="system-panel"><span class="status-icon" data-severity="unknown" aria-hidden="true"></span>System Health Unknown</button>
      <button id="settings-open" type="button" aria-haspopup="dialog" aria-controls="settings-dialog">Settings</button>
      <a href="/operator-sessions">Operator sessions</a>
      <form method="post" action="/logout"><button type="submit">Sign out</button></form>
    </header>
    <dialog id="settings-dialog" aria-labelledby="settings-heading">
      <h2 id="settings-heading">Settings</h2>
      <form id="settings-form">
        <label for="instance-name">Instance name</label>
        <input id="instance-name" type="text" value="${title}" maxlength="200" required autofocus>
        <div id="settings-error" role="alert" class="dialog-error"></div>
        <div class="project-actions">
          <button type="submit">Save settings</button>
          <button id="settings-close" type="button">Cancel</button>
        </div>
      </form>
    </dialog>
    <main class="dapp-workspace">
      <div class="dapp-workspace__content">
        <section id="installation" class="panel-body">
          <div class="project-controls" hidden>
            <label for="active-project">Active projects</label>
            <select id="active-project" disabled><option value="">Loading…</option></select>
            <button type="button" id="new-project" disabled>New project</button>
            <details id="project-archive">
              <summary>Archived projects</summary>
              <label class="project-archive-label" for="archived-project">Select archived project</label>
              <select id="archived-project" disabled><option value="">Loading…</option></select>
            </details>
          </div>
          <nav id="roadmap-sidebar" aria-labelledby="roadmap-tree-label" hidden>
            <h2 id="roadmap-tree-label">Roadmap</h2>
            <div class="project-controls" id="version-controls">
              <label for="roadmap-version">Product version</label>
              <select id="roadmap-version"></select>
              <div id="roadmap-progress" aria-live="polite"></div>
              <button type="button" id="product-version-new">New product version</button>
              <form id="product-version-form" hidden>
                <label for="version-name">Version name</label>
                <input id="version-name" required>
                <button type="submit">Create product version</button>
                <button type="button" id="product-version-cancel">Cancel</button>
              </form>
              <div id="product-version-message" aria-live="polite"></div>
              <section id="product-release" aria-label="Product release" hidden>
                <div id="product-release-status" aria-live="polite"></div>
                <div id="product-release-error" role="alert" class="dialog-error"></div>
                <button type="button" id="product-release-action" hidden></button>
                <details id="product-release-notes" hidden>
                  <summary>Release notes</summary>
                  <pre></pre>
                </details>
              </section>
            </div>
            <button type="button" id="milestone-new">New milestone</button>
            <div id="roadmap-tree-message" aria-live="polite"></div>
            <button type="button" id="roadmap-retry" hidden>Retry loading roadmap</button>
            <ul id="roadmap-tree"></ul>
          </nav>
        </section>
        <section id="details">
          <div id="detail-tabs" role="tablist" aria-label="Details" hidden>
            <button type="button" role="tab" id="system-tab" aria-controls="system-panel" aria-selected="true" value="system">System status</button>
            <button type="button" role="tab" id="sample-tab" aria-controls="sample-panel" aria-selected="false" tabindex="-1" value="sample">Sample grid</button>
            <button type="button" role="tab" id="projects-tab" aria-controls="projects-panel" aria-selected="false" tabindex="-1" value="projects">Projects</button>
            <button type="button" role="tab" id="context-tab" aria-controls="context-panel" aria-selected="false" tabindex="-1" value="context">Project context</button>
            <button type="button" role="tab" id="roadmap-tab" aria-controls="roadmap-panel" aria-selected="false" tabindex="-1" value="roadmap">Roadmap</button>
            <button type="button" role="tab" id="workspaces-tab" aria-controls="workspaces-panel" aria-selected="false" tabindex="-1" value="workspaces">Workspaces</button>
            <button type="button" role="tab" id="agents-tab" aria-controls="agents-panel" aria-selected="false" tabindex="-1" value="agents">Agents</button>
          </div>
          <div id="detail-content" class="dapp-tab-host">
            <section id="system-panel" class="dapp-tab-panel panel-body" role="tabpanel" aria-labelledby="system-tab" tabindex="0" data-app-tab-panel="system" data-initial-content="true">
              <dl id="central-status">
                ${statusValue('PostgreSQL', database)}
                ${statusValue('Schema migrations', migrations)}
                <dt>Web request</dt><dd id="health-web">Responded</dd>
                <dt>Last complete backup</dt><dd id="health-backup">Unknown</dd>
              </dl>
              <h2>System Health</h2>
              <label for="health-scope">Health scope</label>
              <select id="health-scope"><option value="global">All hosts</option><option value="project" disabled>Selected project</option></select>
              <p id="health-summary"><span class="status-icon" data-severity="unknown" aria-hidden="true"></span>Unknown</p>
              <p id="health-information" hidden></p>
              <p>CPU and RAM come from the agent’s visible Linux /proc. Storage is limited to the filesystem views at root, workspace root and spool.</p>
              <table id="health-table" hidden>
                <thead><tr><th>Host</th><th>Agent version</th><th>Last contact</th><th>Health</th><th>Measurement</th><th>CPU</th><th>RAM</th><th>Storage</th><th>Codex readiness</th></tr></thead>
                <tbody></tbody>
              </table>
              <section id="project-storage" hidden>
                <h3>Project storage</h3>
                <p id="project-stored-output"></p>
                <p>Workspace rows estimate allocated blocks and can overlap, including shared repositories. Spool is a shared host measurement. Filesystem capacity appears in the host table. These values have no combined total.</p>
                <ul id="project-storage-paths"></ul>
              </section>
            </section>
            <section id="sample-panel" class="dapp-tab-panel panel-body" role="tabpanel" aria-labelledby="sample-tab" tabindex="0" data-app-tab-panel="sample" hidden inert></section>
            <section id="projects-panel" class="dapp-tab-panel panel-body" role="tabpanel" aria-labelledby="projects-tab" tabindex="0" data-app-tab-panel="projects" data-initial-content="true" hidden inert>
              <h2 id="project-heading">Projects</h2>
              <p id="project-empty">Select a project or create one.</p>
              <div id="project-message" aria-live="polite"></div>
              <button type="button" id="project-retry" hidden>Retry loading projects</button>
              <form id="project-form" hidden>
                <p id="project-mode" hidden></p>
                <fieldset>
                  <label for="project-name">Name</label>
                  <textarea id="project-name" rows="1" autocomplete="off" required></textarea>
                  <label for="project-description">Description</label>
                  <textarea id="project-description" rows="4"></textarea>
                  <div class="project-actions">
                    <button type="submit" id="project-save">Save changes</button>
                    <button type="button" id="project-archive-action" hidden>Archive project</button>
                    <button type="button" id="project-restore" hidden>Restore project</button>
                  </div>
                </fieldset>
              </form>
            </section>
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
            <section id="roadmap-panel" class="dapp-tab-panel panel-body" role="tabpanel" aria-labelledby="roadmap-tab" tabindex="0" data-app-tab-panel="roadmap" data-initial-content="true" hidden inert>
              <h2 id="roadmap-heading">Select a project to view its roadmap.</h2>
              <p id="roadmap-metadata"><span id="roadmap-revision-label"></span><span id="checkpoint-refresh-message" aria-live="polite"></span></p>
              <p id="roadmap-mode" hidden></p>
              <form id="roadmap-form" novalidate hidden>
                <div class="roadmap-tabs" role="tablist" aria-label="Roadmap item">
                  <button type="button" role="tab" id="definition-tab" aria-controls="definition-panel" aria-selected="true">Details</button>
                  <button type="button" role="tab" id="jobs-tab" aria-controls="jobs-panel" aria-selected="false" tabindex="-1" hidden>Jobs</button>
                  <button type="button" role="tab" id="review-tab" aria-controls="review-panel" aria-selected="false" tabindex="-1" hidden>Review</button>
                  <button type="button" role="tab" id="history-tab" aria-controls="history-panel" aria-selected="false" tabindex="-1" hidden>History</button>
                </div>
                <fieldset id="definition-panel" role="tabpanel" aria-labelledby="definition-tab" tabindex="0">
                  <label for="roadmap-number">Number (steps of ten)</label>
                  <input type="number" id="roadmap-number" required min="10" max="2147483640" step="10">
                  <label for="roadmap-title">Title</label>
                  <input type="text" id="roadmap-title" required>
                  <div id="milestone-fields">
                    <label for="milestone-description">Description</label>
                    <textarea id="milestone-description" rows="4" spellcheck="false"></textarea>
                  </div>
                  <div id="checkpoint-fields" hidden>
                  <label id="checkpoint-product-version-label" for="checkpoint-product-version" hidden>Target product version
                    <select id="checkpoint-product-version"></select>
                  </label></div>
                  <section id="checkpoint-acceptance" hidden>
                    <div id="acceptance-status" aria-live="polite"></div>
                    <div id="acceptance-error" role="alert" class="dialog-error"></div>
                    <div id="acceptance-test" hidden>
                      <h3>Practical test</h3>
                      <p id="acceptance-instructions"></p>
                      <label for="acceptance-note">Acceptance note (optional)</label>
                      <textarea id="acceptance-note" rows="2"></textarea>
                    </div>
                    <div class="project-actions">
                      <button type="button" id="checkpoint-prepare-acceptance" hidden>Check candidate</button>
                      <button type="button" id="checkpoint-accept" hidden>Accept</button>
                      <button type="button" id="checkpoint-retry-acceptance" hidden>Resume acceptance</button>
                    </div>
                  </section>
                </fieldset>

                <section id="jobs-panel" role="tabpanel" aria-labelledby="jobs-tab" tabindex="0" hidden>
                  <fieldset id="helper-fields" hidden>
                    <legend id="job-form-legend">HELPER</legend>
                    <div id="job-create-type" hidden>
                      <label for="job-create-kind">Create job</label>
                      <select id="job-create-kind"><option>HELPER</option><option>CODE</option><option>REVIEW</option></select>
                    </div>
                    <label for="helper-kind">Executor</label>
                    <select id="helper-kind">
                      <option value="shell">Shell</option><option value="codex">Codex</option>
                    </select>
                    <label for="helper-workspace">Workspace</label>
                    <select id="helper-workspace"></select>
                    <label for="helper-title">Job title</label>
                    <input type="text" id="helper-title" maxlength="200">
                    <div id="helper-codex-settings" hidden>
                      <label for="helper-model-input">Model</label>
                      <input type="text" id="helper-model-input" maxlength="128" placeholder="CLI default" spellcheck="false">
                      <label for="helper-reasoning-input">Reasoning</label>
                      <select id="helper-reasoning-input">
                        <option value="">CLI default</option>
                        <option>none</option><option>minimal</option><option>low</option><option>medium</option>
                        <option>high</option><option>xhigh</option><option>max</option><option>ultra</option>
                      </select>
                      <label for="helper-context-input">Project context (optional)</label>
                      <select id="helper-context-input" multiple size="3" aria-describedby="helper-context-note"></select>
                      <p id="helper-context-note">Select only documents free of secrets or credentials.</p>
                    </div>
                    <div id="code-session-settings" hidden>
                      <label for="code-session-choice">CODE session</label>
                      <select id="code-session-choice">
                        <option value="">Latest eligible session</option>
                        <option value="new">New session</option>
                      </select>
                    </div>
                    <label id="helper-prompt-label" for="helper-prompt">Shell script</label>
                    <textarea id="helper-prompt" rows="4" maxlength="8192" spellcheck="false"></textarea>
                    <button type="button" id="helper-start" disabled>Start HELPER</button>
                  </fieldset>
                  <div id="job-grid" aria-label="Jobs"></div>
                  <div id="job-title-filter-error" class="dialog-error" role="alert"></div>
                  <p id="helper-message" aria-live="polite"></p>
                  <div id="helper-workspace-error" class="dialog-error" role="alert"></div>
                  <div id="helper-context-error" class="dialog-error" role="alert"></div>
                  <div id="helper-stream-error" class="dialog-error" role="alert"></div>
                  <section id="helper-result" aria-label="Job details" tabindex="-1" hidden>
                    <div id="helper-cancel-error" class="dialog-error" role="alert"></div>
                    <button type="button" id="helper-cancel-dismiss" hidden>Dismiss cancellation error</button>
                    <dl>
                      <dt>Status</dt><dd id="helper-status-line"><span id="helper-status"></span> <button type="button" id="helper-cancel" hidden>Cancel HELPER</button></dd>
                      <dt>Job ID</dt><dd id="helper-job-id-line"><code id="helper-job-id"></code>
                        <button type="button" id="helper-copy-job-id">Copy job ID</button>
                        <span id="helper-copy-feedback" role="status"></span>
                      </dd>
                      <dt>Executor</dt><dd id="helper-executor"></dd>
                      <dt>Workspace</dt><dd id="helper-workspace-name"></dd>
                      <dt>Working directory</dt><dd id="helper-directory"></dd>
                      <dt data-codex-detail hidden>Execution profile</dt><dd id="helper-profile" data-codex-detail hidden></dd>
                      <dt id="helper-isolated-test-label" hidden>Isolated test stage</dt><dd id="helper-isolated-test" hidden></dd>
                      <dt data-codex-detail hidden>Model</dt><dd id="helper-model" data-codex-detail hidden></dd>
                      <dt data-codex-detail hidden>Reasoning</dt><dd id="helper-reasoning" data-codex-detail hidden></dd>
                      <dt data-codex-detail hidden>Session ID</dt><dd id="helper-session" data-codex-detail hidden></dd>
                      <dt>Created</dt><dd id="helper-created"></dd>
                      <dt>Started</dt><dd id="helper-started"></dd>
                      <dt>Finished</dt><dd id="helper-finished"></dd>
                      <dt>Duration</dt><dd id="helper-duration"></dd>
                      <dt id="helper-codex-finished-label" hidden>Codex finished</dt><dd id="helper-codex-finished" hidden></dd>
                      <dt id="helper-test-authorized-label" hidden>Test authorized</dt><dd id="helper-test-authorized" hidden></dd>
                      <dt id="helper-test-finished-label" hidden>Test finished</dt><dd id="helper-test-finished" hidden></dd>
                      <dt id="code-resume-label" hidden>Source session</dt><dd id="code-resume-session" hidden></dd>
                      <dt id="helper-exit-label">Exit code</dt><dd id="helper-exit"></dd>
                    </dl>
                    <h3 id="helper-script-label">Script</h3>
                    <pre id="helper-script" class="job-output" aria-labelledby="helper-script-label" tabindex="0"></pre>
                    <section class="job-output-slot">
                      <h3 id="helper-summary-label">Result</h3>
                      <pre id="helper-summary" class="job-output" aria-labelledby="helper-summary-label" tabindex="0"></pre>
                    </section>
                    <section class="job-output-slot">
                      <h3 id="helper-stdout-label">stdout</h3>
                      <pre id="helper-stdout" class="job-output" aria-labelledby="helper-stdout-label" tabindex="0"></pre>
                    </section>
                    <section class="job-output-slot">
                      <h3 id="helper-stderr-label">stderr</h3>
                      <pre id="helper-stderr" class="job-output" aria-labelledby="helper-stderr-label" tabindex="0"></pre>
                    </section>
                    <section id="code-definition-panel" hidden>
                      <h3 id="code-definition-label">Checkpoint definition snapshot</h3>
                      <pre id="code-definition" class="job-output" aria-labelledby="code-definition-label" tabindex="0"></pre>
                    </section>
                    <section data-codex-detail hidden>
                      <h3 id="helper-context-label">Context snapshot</h3>
                      <pre id="helper-context" class="job-output" aria-labelledby="helper-context-label" tabindex="0"></pre>
                    </section>
                  </section>
                </section>
                <fieldset id="review-panel" role="tabpanel" aria-labelledby="review-tab" tabindex="0" hidden></fieldset>
                <div id="history-panel" role="tabpanel" aria-labelledby="history-tab" tabindex="0" hidden>
                  <label for="history-revision">Definition</label>
                  <select id="history-revision"></select>
                  <button type="button" id="history-open">Open definition</button>
                  <div id="history-message" aria-live="polite"></div>
                </div>
                <div class="project-actions" id="roadmap-actions">
                  <button type="button" id="history-current" hidden>Back to view definition</button>
                  <button type="button" id="checkpoint-version-new" hidden></button>
                  <button type="button" id="checkpoint-release" hidden>Release for development</button>
                  <button type="button" id="checkpoint-discard" hidden>Discard revision…</button>
                  <button type="button" id="checkpoint-set-aside" hidden>Set aside to Planned…</button>
                  <button type="button" id="checkpoint-resume" hidden>Confirm Git recheck…</button>
                  <button type="submit" id="roadmap-save">Save changes</button>
                  <button type="button" id="checkpoint-new" hidden>New checkpoint</button>
                </div>
              </form>
              <dialog id="revision-restart-dialog" aria-labelledby="revision-restart-heading">
                <form id="revision-restart-form">
                  <h3 id="revision-restart-heading"></h3>
                  <p>The existing worktree and branch will be removed, including committed and uncommitted changes. The definition and job history will remain available.</p>
                  <label for="revision-discard-reason">Discard reason (optional)</label>
                  <textarea id="revision-discard-reason" rows="2"></textarea>
                  <fieldset id="revision-new-definition"><legend>New definition</legend></fieldset>
                  <div id="revision-restart-message" role="alert" class="dialog-error"></div>
                  <div class="project-actions">
                    <button type="button" id="revision-restart-cancel">Cancel</button>
                    <button type="submit" id="revision-restart-confirm">Discard and start new revision</button>
                  </div>
                </form>
              </dialog>
              <div id="roadmap-message" aria-live="polite"></div>
              <div id="checkpoint-git-status" aria-live="polite" hidden></div>
            </section>
            <section id="workspaces-panel" class="dapp-tab-panel panel-body" role="tabpanel" aria-labelledby="workspaces-tab" tabindex="0" data-app-tab-panel="workspaces" data-initial-content="true" hidden inert>
              <h2 id="workspace-heading">Select a project to view its workspaces.</h2>
              <p id="workspace-mode" hidden></p>
              <div id="workspace-controls" hidden>
                <label for="workspace-select">Workspace</label>
                <select id="workspace-select"></select>
                <button type="button" id="workspace-new">New workspace</button>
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
                    <label><input id="workspace-primary" type="checkbox"> Primary workspace</label>
                    <label for="workspace-code-profile">CODE execution profile</label>
                    <select id="workspace-code-profile">
                      <option value="restricted">Restricted</option>
                      <option value="isolated-tests">Isolated tests (automated stage unavailable)</option>
                      <option value="development">Development (private build and tests)</option>
                    </select>
                    <label for="workspace-review-profile">REVIEW execution profile</label>
                    <select id="workspace-review-profile">
                      <option value="restricted">Restricted</option>
                      <option value="isolated-tests">Isolated tests (automated stage unavailable)</option>
                    </select>
                    <p id="workspace-git-help">Use absolute, canonical paths on the assigned agent. The repository is optional and must be a Git checkout directly inside the working directory. Development also requires a primary workspace and a main branch.</p>
                    <div class="project-actions">
                      <button type="submit" id="workspace-save">Save workspace</button>
                      <button type="button" id="workspace-remove">Remove workspace</button>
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
                    <button type="button" id="agent-cancel">Cancel</button>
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
                <ol>
                  <li>Download the <a href="/downloads/${archive}">Linux amd64 agent archive</a> and its
                    <a href="/downloads/${archive}.sha256">SHA-256 checksum</a> to the target host over trusted HTTPS.</li>
                  <li>Verify the archive with <code>sha256sum --strict -c ${archive}.sha256</code> and extract it.</li>
                  <li>Run <code>./install-agent.sh</code> as root with the intended workspace names.
                    Enter this site's HTTPS origin, the UUID and the token on the private console.
                    Use <code>--ca-file</code> for a verified private CA or <code>--input-file</code> for a root-only input file.</li>
                  <li>Check for <strong>Online</strong> in Agents after the first heartbeat.</li>
                </ol>
                <p>If you lose the token, rotate it with <code>dist/provision-agent.js</code> on the server.</p>
                <form method="dialog"><button type="submit" autofocus>Done</button></form>
              </dialog>
              <p id="agents-message" aria-live="polite"></p>
              <table id="agents-table" hidden>
                <thead><tr><th>Name</th><th>Host</th><th>Version</th><th>Connection</th><th>Last contact</th></tr></thead>
                <tbody></tbody>
              </table>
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
    </footer>
  </div>
</body>
</html>
`;
}
