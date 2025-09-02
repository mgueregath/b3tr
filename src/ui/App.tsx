import React, { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { Store } from '@tauri-apps/plugin-store';
import { open } from '@tauri-apps/plugin-dialog';
import * as fs from '@tauri-apps/plugin-fs';
import { ServerProfile, SftpEntry, Auth } from '../types';
import Terminal from './Terminal';
import './styles.css';

// 👇 v2: CARGA ASÍ el store (no "new Store(...)")
const storePromise = Store.load('servers.json');

type Tab = { id: string; label: string; sessionId: string; cwd: string };
type TransferProgress = { id: string; kind: 'upload'|'download'; path: string; transferred: number; total?: number };

export default function App() {
  const [profiles, setProfiles] = useState<ServerProfile[]>([]);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const active = useMemo(() => tabs.find(t => t.id === activeTab) || null, [tabs, activeTab]);

  const [remote, setRemote] = useState<SftpEntry[]>([]);
  const [localDir, setLocalDir] = useState<string>('');
  const [local, setLocal] = useState<string[]>([]);
  const [progress, setProgress] = useState<Record<string, TransferProgress>>({});

  // Cargar perfiles del Store
  useEffect(() => {
    (async () => {
      try {
        const store = await storePromise;
        const all = (await store.get<ServerProfile[]>('profiles')) || [];
        setProfiles(all);
      } catch (e) {
        console.error('Store load error', e);
      }
    })();
  }, []);

  // Eventos de progreso
  useEffect(() => {
    let unlisten1: (() => void) | null = null;
    let unlisten2: (() => void) | null = null;
    (async () => {
      unlisten1 = await listen<any>('transfer:progress', (e) => {
        const p = e.payload as TransferProgress;
        setProgress(prev => ({ ...prev, [p.id]: p }));
      });
      unlisten2 = await listen<any>('transfer:done', (e) => {
        const p = e.payload as { id: string };
        setProgress(prev => { const { [p.id]: _, ...rest } = prev; return rest; });
        refresh();
      });
    })();
    return () => { unlisten1?.(); unlisten2?.(); };
  }, [activeTab]);

  async function addProfile() {
    const host = prompt('Host/IP');
    if (!host) return;
    const user = prompt('Usuario') || 'root';
    const port = Number(prompt('Puerto', '22') || '22');
    const password = prompt('Password (dejar vacío si usará llave)') || '';
    const label = prompt('Etiqueta visible', `${user}@${host}`) || `${user}@${host}`;

    let auth: Auth;
    if (password) auth = { kind: 'password', password };
    else {
      const key = await open({ filters: [{ name: 'Key', extensions: ['pem','ppk','key'] }] });
      if (!key) return;
      const passphrase = prompt('Passphrase (opcional)') || undefined;
      auth = { kind: 'key', privateKeyPath: Array.isArray(key) ? key[0] : key, passphrase };
    }

    const profile: ServerProfile = { id: crypto.randomUUID(), label, host, port, user, auth };
    const updated = [...profiles, profile];
    setProfiles(updated);
    const store = await storePromise;
    await store.set('profiles', updated);
    await store.save();
  }

  async function connect(p: ServerProfile) {
    const sessionId = await invoke<string>('connect', { cfg: p });
    const cwd = (await invoke<string>('set_working_dir', { sessionId, path: p.defaultPath || '.' })) as string;
    const tab: Tab = { id: crypto.randomUUID(), label: p.label, sessionId, cwd };
    setTabs(t => [...t, tab]);
    setActiveTab(tab.id);
    // refresco inicial del remoto
    setTimeout(() => { refresh(); }, 0);
  }

  async function listRemote(path: string): Promise<SftpEntry[]> {
    if (!active) return [];
    return await invoke('list_dir', { sessionId: active.sessionId, path }) as SftpEntry[];
  }

  async function upload(localPath: string, remoteDir: string) {
    if (!active) return;
    await invoke('upload_path', { sessionId: active.sessionId, localPath, remoteDir });
    refresh();
  }

  async function download(remotePath: string, localDir: string) {
    if (!active) return;
    await invoke('download_file', { sessionId: active.sessionId, remotePath, localDir });
  }

  async function refresh() {
    if (!active) return;
    try {
      const entries = await listRemote(active.cwd);
      setRemote(entries);
    } catch (e) {
      console.error('list_dir error', e);
      alert('No pude listar el directorio remoto. ¿SFTP habilitado en el servidor?');
    }
  }

  async function pickLocalDir() {
    const dir = await open({ directory: true, multiple: false });
    if (!dir) return;
    const path = Array.isArray(dir) ? dir[0] : dir;
    setLocalDir(path);
    await refreshLocal(path);
  }

  async function refreshLocal(dir: string) {
    const list = await fs.readDir(dir);
    setLocal(list.map(e => e.path));
  }

  // drag&drop interno
  function onDragStartLocal(path: string, ev: React.DragEvent) {
    ev.dataTransfer.setData('text/local-path', path);
  }
  function onDropOnRemote(ev: React.DragEvent) {
    ev.preventDefault();
    const localPath = ev.dataTransfer.getData('text/local-path');
    if (localPath && active) upload(localPath, active.cwd);
  }
  function onDragStartRemote(path: string, ev: React.DragEvent) {
    ev.dataTransfer.setData('text/remote-path', path);
  }
  async function onDropOnLocal(ev: React.DragEvent) {
    ev.preventDefault();
    const remotePath = ev.dataTransfer.getData('text/remote-path');
    if (remotePath && localDir && active) await download(remotePath, localDir);
    if (localDir) await refreshLocal(localDir);
  }

  // Botón para subir desde OS (carpetas y archivos)
  async function uploadFromOS() {
    if (!active) return;
    const paths = await open({ directory: true, multiple: true, canCreateDirectories: false });
    if (!paths) return;
    const list = Array.isArray(paths) ? paths : [paths];
    for (const p of list) {
      await invoke('upload_path', { sessionId: active.sessionId, localPath: p, remoteDir: active.cwd });
    }
    refresh();
  }

  useEffect(() => { if (active) refresh(); }, [activeTab]);

  return (
    <div className="app">
      <aside className="sidebar">
        <h3>Servidores</h3>
        <button onClick={addProfile}>+ Nuevo</button>
        <ul>
          {profiles.map(p => (
            <li key={p.id}><button onClick={() => connect(p)}>{p.label}</button></li>
          ))}
        </ul>
      </aside>

      <main className="main">
        <div className="tabs">
          {tabs.map(t => (
            <button key={t.id} className={t.id === activeTab ? 'active' : ''} onClick={() => setActiveTab(t.id)}>
              {t.label}
            </button>
          ))}
        </div>

        {active ? (
          <>
            <div className="panes">
              <section className="pane local" onDragOver={e => e.preventDefault()} onDrop={onDropOnLocal}>
                <header>
                  <span>Local</span>
                  <button onClick={pickLocalDir}>Elegir carpeta</button>
                  <span className="path">{localDir || '—'}</span>
                </header>
                <ul>
                  {local.map(p => (
                    <li key={p} draggable onDragStart={ev => onDragStartLocal(p, ev)}>{p}</li>
                  ))}
                </ul>
              </section>

              <section className="pane remote" onDragOver={e => e.preventDefault()} onDrop={onDropOnRemote}>
                <header>
                  <span>Remoto</span>
                  <span className="path">{active.cwd}</span>
                  <div className="actions">
                    <button onClick={refresh}>Refrescar</button>
                    <button onClick={uploadFromOS}>Subir desde OS…</button>
                  </div>
                </header>
                <ul>
                  {remote.map(e => (
                    <li key={e.path} draggable onDragStart={ev => onDragStartRemote(e.path, ev)}>
                      {e.isDir ? '📁' : '📄'} {e.name}
                    </li>
                  ))}
                </ul>
              </section>
            </div>

            <div className="progressbar">
              {Object.values(progress).map(p => (
                <div key={p.id} className="prog">
                  <div className="label">{p.kind} {p.path}</div>
                  <progress max={p.total ?? 0} value={p.total ? p.transferred : undefined}></progress>
                  <span>{p.transferred}{p.total ? ` / ${p.total} bytes` : ' bytes'}</span>
                </div>
              ))}
            </div>
            <input placeholder="test teclado" onChange={() => {}} style={{ marginTop: 8 }} />
            <Terminal sessionId={active.sessionId} />
          </>
        ) : (
          <div className="empty">Conecta a un servidor desde la izquierda.</div>
        )}
      </main>
    </div>
  );
}
