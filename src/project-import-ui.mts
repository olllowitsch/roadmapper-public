type State = { id: string; project_id: string; detail: string; state: 'preview'|'working'|'imported'|'failed' };
type Target = { key: string; agent_id: string; directory: string };
type Preview = State & {
  name: string; manifest: { source: { instance_name?:string; project_id:string; schema:number }; export_id:string };
  requirements: { key:string; source_path:string; names:string[]; git:boolean }[];
  previous_targets: Target[]; conflict:string|null;
};

export function mountProjectImport(imported: (id: string) => Promise<void>) {
  const button = document.querySelector<HTMLButtonElement>('#project-import-open')!;
  const dialog = document.querySelector<HTMLDialogElement>('#project-import-dialog')!;
  const form = document.querySelector<HTMLFormElement>('#project-import-form')!;
  const input = document.querySelector<HTMLInputElement>('#project-import-file')!;
  const check = document.querySelector<HTMLButtonElement>('#project-import-preview')!;
  const confirm = document.querySelector<HTMLButtonElement>('#project-import-confirm')!;
  const close = document.querySelector<HTMLButtonElement>('#project-import-close')!;
  const mapping = document.querySelector<HTMLFieldSetElement>('#project-import-mapping')!;
  const source = document.querySelector<HTMLElement>('#project-import-source')!;
  const status = document.querySelector<HTMLElement>('#project-import-status')!;
  let preview: Preview | undefined;
  let fields: { key:string; agent:HTMLSelectElement; directory:HTMLInputElement }[] = [];
  let busy = false;

  async function request<T>(path:string,init?:RequestInit):Promise<T> {
    const response = await fetch(path,init);
    if (response.status === 413) throw new Error('The project package exceeds the upload limit.');
    if (response.status === 401) throw new Error('The operator session expired. Sign in again.');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error ?? 'Project import is unavailable.');
    return data;
  }

  function progress(value:boolean) {
    busy = value;
    input.disabled = check.disabled = confirm.disabled = close.disabled = mapping.disabled = value;
  }

  function clearPreview() {
    preview = undefined;
    fields = [];
    source.hidden = confirm.hidden = mapping.hidden = true;
    mapping.querySelectorAll('div').forEach(element => element.remove());
  }

  button.addEventListener('click',() => {
    if (button.closest('[role=tabpanel]')?.querySelector('[data-dirty]') &&
        !window.confirm('Importing a project will replace the current selection and discard unsaved project changes. Continue?')) return;
    input.value = '';
    clearPreview();
    status.textContent = '';
    dialog.showModal();
  });
  input.addEventListener('change',clearPreview);
  close.addEventListener('click',() => dialog.close());
  dialog.addEventListener('cancel',event => { if (busy) event.preventDefault(); });
  check.addEventListener('click',async () => {
    if (busy || !input.reportValidity() || !input.files?.[0]) return;
    clearPreview();
    progress(true);
    status.textContent = 'Checking project package…';
    try {
      const file = input.files[0];
      preview = await request<Preview>('/api/projects/import',{ method:'POST',headers:{ 'Content-Type':'application/json' },body:file });
      const { name,manifest,requirements,previous_targets,conflict,state } = preview;
      source.hidden = false;
      source.textContent = `${name} · ${manifest.source.instance_name ?? 'Source instance'} · ${manifest.source.project_id} · Export ${manifest.export_id}`;
      status.textContent = conflict ?? (state === 'imported' ? 'This project package has already been imported.' :
        previous_targets.length ? 'Resume the pending import with its original assignments.' : 'Assign free target directories before confirming.');
      if (state === 'imported' || conflict) return;
      const agents = (await request<{ id:string; name:string; enabled:boolean }[]>('/api/agents')).filter(agent => agent.enabled);
      for (const entry of requirements) {
        const line = document.createElement('div');
        const label = document.createElement('p');
        label.textContent = [entry.names.join(', '),entry.source_path].filter(Boolean).join(' · ');
        const index = fields.length;
        const agent = document.createElement('select');
        agent.id = 'project-import-agent-' + index;
        agent.required = true;
        agent.append(new Option('Select target agent',''), ...agents.map(item => new Option(item.name,item.id)));
        const agentLabel = document.createElement('label');
        agentLabel.htmlFor = agent.id;
        agentLabel.textContent = 'Target agent';
        const directory = document.createElement('input');
        directory.id = 'project-import-directory-' + index;
        directory.required = true;
        directory.maxLength = 1024;
        const directoryLabel = document.createElement('label');
        directoryLabel.htmlFor = directory.id;
        directoryLabel.textContent = 'New target workspace directory';
        const previous = previous_targets.find(item => item.key === entry.key);
        if (previous) { agent.value = previous.agent_id; directory.value = previous.directory; }
        fields.push({ key:entry.key,agent,directory });
        line.append(label,agentLabel,agent,directoryLabel,directory);
        mapping.append(line);
      }
      mapping.hidden = !fields.length;
      confirm.hidden = false;
    } catch (error) {
      status.textContent = (error as Error).message;
    } finally { progress(false); }
  });

  form.addEventListener('submit',async event => {
    event.preventDefault();
    if (busy || !preview || confirm.hidden) return;
    const targets = fields.map(({ key,agent,directory }) => ({ key,agent_id:agent.value,directory:directory.value }));
    const path = '/api/projects/import/' + preview.id;
    progress(true);
    try {
      let result = await request<State>(path,{ method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ confirm:true,targets }) });
      while (result.state === 'working') {
        status.textContent = result.detail;
        await new Promise(resolve => setTimeout(resolve,1000));
        result = await request<State>(path);
      }
      status.textContent = result.detail;
      if (result.state === 'imported') {
        confirm.hidden = true;
        await imported(result.project_id);
      }
    } catch (error) {
      status.textContent = (error as Error).message;
    } finally { progress(false); }
  });
}
