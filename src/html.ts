import type { InstallationBuild } from './installation-build.js';

export function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function installationBuildLabel(build?: InstallationBuild): string {
  return build?.label ?? 'Version unavailable';
}

export function installationVersionMarkup(build?: InstallationBuild): string {
  const tooltip = build?.builtAt ? ` title="Built ${escapeHtml(build.builtAt)}"` : '';
  return `<span id="installation-version"${tooltip}>${escapeHtml(installationBuildLabel(build))}</span>`;
}
