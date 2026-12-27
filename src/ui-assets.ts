import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const javascript = 'text/javascript; charset=utf-8';
const stylesheet = 'text/css; charset=utf-8';

export const uiAssets = new Map([
  ['/assets/json-display.mjs', { path: join(__dirname, 'json-display.mjs'), type: javascript }],
  ['/assets/provider-ui.mjs', { path: join(__dirname, 'provider-ui.mjs'), type: javascript }],
  ['/assets/quota-ui.mjs', { path: join(__dirname, 'quota-ui.mjs'), type: javascript }],
  ['/assets/feedback.mjs', { path: join(__dirname, 'feedback.mjs'), type: javascript }],
  ['/assets/ui-storage.mjs', { path: join(__dirname, 'ui-storage.mjs'), type: javascript }],
  ['/assets/roadmapper.mjs', { path: join(__dirname, 'ui.mjs'), type: javascript }],
  ['/assets/jobs-ui.mjs', { path: join(__dirname, 'jobs-ui.mjs'), type: javascript }],
  ['/assets/grid-aggregates.mjs', { path: join(__dirname, 'grid-aggregates.mjs'), type: javascript }],
  ['/assets/job-grid.mjs', { path: join(__dirname, 'job-grid.mjs'), type: javascript }],
  ['/assets/definition-markdown.mjs', { path: join(__dirname, 'definition-markdown.mjs'), type: javascript }],
  ['/assets/checkpoint-plan-ui.mjs', { path: join(__dirname, 'checkpoint-plan-ui.mjs'), type: javascript }],
  ['/assets/checkpoint-progress-ui.mjs', { path: join(__dirname, 'checkpoint-progress-ui.mjs'), type: javascript }],
  ['/assets/roadmap-planner-ui.mjs', { path: join(__dirname, 'roadmap-planner-ui.mjs'), type: javascript }],
  ['/assets/fixes-consolidation-ui.mjs', { path: join(__dirname, 'fixes-consolidation-ui.mjs'), type: javascript }],
  ['/assets/roadmap-ui.mjs', { path: join(__dirname, 'roadmap-ui.mjs'), type: javascript }],
  ['/assets/context-ui.mjs', { path: join(__dirname, 'context-ui.mjs'), type: javascript }],
  ['/assets/dashboard-ui.mjs', { path: join(__dirname, 'dashboard-ui.mjs'), type: javascript }],
  ['/assets/backlog-ui.mjs', { path: join(__dirname, 'backlog-ui.mjs'), type: javascript }],
  ['/assets/project-import-ui.mjs', { path: join(__dirname, 'project-import-ui.mjs'), type: javascript }],
  ['/assets/projects-ui.mjs', { path: join(__dirname, 'projects-ui.mjs'), type: javascript }],
  ['/assets/agents-ui.mjs', { path: join(__dirname, 'agents-ui.mjs'), type: javascript }],
  ['/assets/health-ui.mjs', { path: join(__dirname, 'health-ui.mjs'), type: javascript }],
  ['/assets/roadmapper.css', { path: join(__dirname, '..', 'public', 'roadmapper.css'), type: stylesheet }],
  ['/assets/brosoft-ui/layout.css', { path: require.resolve('@brosoft/ui/styles/layout'), type: stylesheet }],
  ['/assets/brosoft-ui/grid.css', { path: require.resolve('@brosoft/ui/styles/grid'), type: stylesheet }],
  ['/assets/brosoft-ui/app-shell.css', { path: require.resolve('@brosoft/ui/styles/app-shell'), type: stylesheet }],
]);

// Serve the pinned package's browser modules on exact paths, without exposing other files.
const packageDist = dirname(dirname(require.resolve('@brosoft/ui/layout')));
for (const directory of ['layout', 'grid', 'dom']) {
  for (const file of readdirSync(join(packageDist, directory))) {
    if (!file.endsWith('.js') || file === 'DataGridSql.js' || file === 'DataGridCursorProvider.js') continue;
    uiAssets.set(`/assets/brosoft-ui/${directory}/${file}`, {
      path: join(packageDist, directory, file),
      type: javascript,
    });
  }
}
