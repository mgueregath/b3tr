import React, { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { Store } from '@tauri-apps/plugin-store';
import { open } from '@tauri-apps/plugin-dialog';
import * as fs from '@tauri-apps/plugin-fs';
import { ServerProfile, SftpEntry, Auth } from '../types';
import Terminal from './Terminal';
import './styles.css';
import Modal from "./Modal";


// 👇 v2: CARGA ASÍ el store (no "new Store(...)")
const storePromise = Store.load('servers.json');

type Tab = { id: string; label: string; sessionId: string; cwd: string };
type TransferProgress = { id: string; kind: 'upload' | 'download'; path: string; transferred: number; total?: number };

export default function App() {
  const [profiles, setProfiles] = useState<ServerProfile[]>([]);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const active = useMemo(() => tabs.find(t => t.id === activeTab) || null, [tabs, activeTab]);

  const [remote, setRemote] = useState<SftpEntry[]>([]);
  const [localDir, setLocalDir] = useState<string>('');
  const [local, setLocal] = useState<string[]>([]);
  const [progress, setProgress] = useState<Record<string, TransferProgress>>({});

  const [showModal, setShowModal] = useState(false);
  const [form, setForm] = useState({ host: "", user: "root", port: "22", password: "", label: "" });
  const [modalMode, setModalMode] = useState<"new" | "edit">("new");
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<"ok" | "fail" | null>(null);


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

  function addProfile() {
    setForm({ host: "", user: "root", port: "22", password: "", label: "" });
    setModalMode("new");
    setEditingProfileId(null);
    setShowModal(true);
  }

  function editProfile(profile: ServerProfile) {
    setForm({
      host: profile.host,
      user: profile.user,
      port: String(profile.port),
      password: profile.auth.kind === "password" ? profile.auth.password : "",
      label: profile.label,
    });
    setModalMode("edit");
    setEditingProfileId(profile.id);
    setShowModal(true);
  }

  async function saveProfile() {
    const { host, user, port, password, label } = form;
    if (!host) return;

    let auth: Auth;
    if (password) {
      auth = { kind: "password", password };
    } else {
      const key = await open({ filters: [{ name: "Key", extensions: ["pem", "ppk", "key"] }] });
      if (!key) return;
      auth = { kind: "key", privateKeyPath: Array.isArray(key) ? key[0] : key };
    }

    if (modalMode === "new") {
      const profile: ServerProfile = {
        id: crypto.randomUUID(),
        label: label || `${user}@${host}`,
        host,
        port: Number(port),
        user,
        auth,
      };
      const updated = [...profiles, profile];
      setProfiles(updated);
      const store = await storePromise;
      await store.set("profiles", updated);
      await store.save();
    } else if (modalMode === "edit" && editingProfileId) {
      const updated = profiles.map(p =>
        p.id === editingProfileId ? { ...p, host, user, port: Number(port), auth, label } : p
      );
      setProfiles(updated);
      const store = await storePromise;
      await store.set("profiles", updated);
      await store.save();
    }

    setShowModal(false);
  }

  async function deleteProfile() {
    if (!editingProfileId) return;
    const updated = profiles.filter(p => p.id !== editingProfileId);
    setProfiles(updated);
    const store = await storePromise;
    await store.set("profiles", updated);
    await store.save();
    setShowModal(false); // cerramos modal de edición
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
  async function testConnection() {
    const { host, user, port, password, label } = form;
    if (!host) {
      setTestResult("fail");
      return;
    }

    let auth: Auth;
    if (password) auth = { kind: "password", password };
    else auth = { kind: "key", privateKeyPath: "" };

    const profile: ServerProfile = {
      id: "test",
      label: label || `${user}@${host}`,
      host,
      port: Number(port),
      user,
      auth,
    };

    setTesting(true);
    setTestResult(null);

    try {
      const sessionId = await invoke<string>("connect", { cfg: profile });
      await invoke("disconnect", { sessionId });

      alert("✅ Conexión exitosa");
    } catch (e) {
      console.error("Error al probar conexión:", e);
      alert("❌ No se pudo conectar");
    } finally {
      setTesting(false);
    }
  }

  async function closeTab(tabId: string) {
    const tab = tabs.find(t => t.id === tabId);
    if (!tab) return;

    try {
      await invoke("disconnect", { sessionId: tab.sessionId });
    } catch (e) {
      console.error("Error al cerrar sesión:", e);
    }

    const updated = tabs.filter(t => t.id !== tabId);
    setTabs(updated);

    if (activeTab === tabId) {
      setActiveTab(updated.length ? updated[0].id : null);
    }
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
    setLocal(list.map(e => e.name));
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
        <div className="profile-card">
          <div className="profile-info">
            <div className="profile-title">Nueva conexión</div>
          </div>
          <div className="profile-actions">
            <button onClick={addProfile} className='icon-btn'><i className="fa fa-plus"></i></button>
          </div>
        </div>
        <hr />

        {/* Modal para nuevo perfil */}
        <Modal isOpen={showModal} title={modalMode === "new" ? "Nuevo perfil" : "Editar perfil"} onClose={() => setShowModal(false)}>
          <div className="form-grid">
            <div className="form-row">
              <input
                type="text"
                placeholder="Etiqueta visible"
                value={form.label}
                onChange={(e) => setForm({ ...form, label: e.target.value })}
              />
            </div>

            <div className="form-row two-cols">
              <input
                type="text"
                placeholder="Host/IP"
                value={form.host}
                onChange={(e) => setForm({ ...form, host: e.target.value })}
              />
              <input
                type="number"
                placeholder="Puerto"
                value={form.port}
                onChange={(e) => setForm({ ...form, port: e.target.value })}
              />
            </div>

            <div className="form-row two-cols">
              <input
                type="text"
                placeholder="Usuario"
                value={form.user}
                onChange={(e) => setForm({ ...form, user: e.target.value })}
              />
              <input
                type="password"
                placeholder="Password (vacío si usará llave)"
                value={form.password}
                onChange={(e) => setForm({ ...form, password: e.target.value })}
              />
            </div>
          </div>

          <div className="modal-actions">
            {modalMode === "edit" && (
              <button onClick={() => setConfirmDelete(true)} className="danger">
                Eliminar
              </button>
            )}
            <div style={{ marginRight: "auto", display: "flex", alignItems: "center", gap: "8px" }}>
              <button
                onClick={testConnection}
                className="secondary"
                disabled={testing}
              >
                {testing ? <span className="spinner"></span> : "Probar conexión"}
              </button>
            </div>
            <button onClick={() => setShowModal(false)}>Cancelar</button>
            <button onClick={saveProfile}>
              {modalMode === "new" ? "Guardar" : "Actualizar"}
            </button>
          </div>
        </Modal>
        <Modal
          isOpen={confirmDelete}
          title="Confirmar eliminación"
          onClose={() => setConfirmDelete(false)}
        >
          <p>¿Estás seguro de que deseas eliminar este perfil?</p>
          <div className="modal-actions">
            <button onClick={() => setConfirmDelete(false)}>Cancelar</button>
            <button
              className="danger"
              onClick={() => {
                deleteProfile();
                setConfirmDelete(false);
              }}
            >
              Eliminar
            </button>
          </div>
        </Modal>

        <div className="profile-list">
          {profiles.map(p => (
            <div key={p.id} className="profile-card">
              <div className="profile-info">
                <div className="profile-title">{p.label || p.host}</div>
                <div className="profile-subtitle">{p.host}</div>
              </div>
              <div className="profile-actions">
                <button onClick={() => editProfile(p)} title="Editar" className="icon-btn"><i className="fa fa-pencil"></i></button>
                <button onClick={() => connect(p)} title="Conectar" className="icon-btn"><i className="fa fa-bolt"></i></button>
              </div>
            </div>
          ))}
        </div>

      </aside>

      <main className="main">
        {tabs.length ? <div className="tabs">
          {tabs.map(t => (
            <div
              key={t.id}
              className={`tab ${t.id === activeTab ? "active" : ""}`}
              onClick={() => setActiveTab(t.id)}
            >
              <span className="tab-label">{t.label}</span>
              <button
                className="tab-close"
                onClick={(e) => {
                  e.stopPropagation();
                  closeTab(t.id);
                }}
              >
                <i className="fa fa-times"></i>
              </button>
            </div>
          ))}
        </div> : ''}


        {active ? (
          <>
            <Terminal sessionId={active.sessionId} />
            {/* <div className="panes">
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
            </div> */}
          </>
        ) : (
          <div className="empty">Conecta a un servidor desde la izquierda.</div>
        )}
      </main>
    </div>
  );
}
