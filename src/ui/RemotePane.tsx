import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";

type FileEntry = {
  name: string;
  path: string;
  isDir: boolean;
};

type SessionEntry = {
  id: string;
  label: string;
};

export default function RemotePane({
  sessions, // Array de sesiones disponibles [{id, label}]
  activeSessionId, // ID de la sesión actualmente activa
  currentRemoteDir, // Directorio remoto activo
}: {
  sessions: SessionEntry[];
  activeSessionId: string | null;
  currentRemoteDir: string;
}) {
  const [files, setFiles] = useState<FileEntry[]>([]);

  // Escucha archivos arrastrados desde el sistema
  useEffect(() => {
    const unlisten = listen("tauri://file-drop", (event) => {
      const paths = event.payload as string[];
      paths.forEach(async (path) => {
        await handleDrop(path);
      });
    });

    refreshRemoteDir();

    return () => {
      unlisten.then((f) => f());
    };
  }, [activeSessionId, currentRemoteDir]);

  // Refrescar listado del directorio remoto
  const refreshRemoteDir = async () => {
    if (!activeSessionId) return;
    try {
      const entries: FileEntry[] = await invoke("list_dir", {
        sessionId: activeSessionId,
        path: currentRemoteDir,
      });
      setFiles(entries);
    } catch (err) {
      console.error("Error al listar directorio remoto:", err);
      setFiles([]);
    }
  };

  // Subir archivos/carpeta arrastrados
  const handleDrop = async (localPath: string) => {
    if (!activeSessionId) return;
    try {
      await invoke("upload_path_remote", {
        sessionId: activeSessionId,
        local_path: localPath,
        remote_dir: currentRemoteDir,
      });
      refreshRemoteDir();
    } catch (err) {
      console.error("Error subiendo archivo/carpeta:", err);
    }
  };

  // Subir archivos/carpeta seleccionados manualmente
  const pickFilesOrDirs = async () => {
    const selected = await open({ multiple: true, directory: true });
    if (!selected) return;

    if (Array.isArray(selected)) {
      for (const path of selected) await handleDrop(path);
    } else {
      await handleDrop(selected);
    }
  };

  // Eliminar archivo o carpeta remota
  const deleteEntry = async (file: FileEntry) => {
    if (!activeSessionId) return;
    try {
      await invoke("remove_remote", {
        sessionId: activeSessionId,
        remote_path: file.path,
        is_dir: file.isDir,
      });
      setFiles(files.filter((f) => f.path !== file.path));
    } catch (err) {
      console.error("Error eliminando archivo/carpeta:", err);
    }
  };

  // Comprimir carpeta remota
  const compressDir = async (dirPath: string, zipPath: string) => {
    if (!activeSessionId) return;
    try {
      await invoke("compress_remote", {
        sessionId: activeSessionId,
        remote_path: dirPath,
        zip_path: zipPath,
      });
      refreshRemoteDir();
    } catch (err) {
      console.error("Error comprimiendo carpeta:", err);
    }
  };

  // Descomprimir archivo zip remoto
  const decompressZip = async (zipPath: string, destDir: string) => {
    if (!activeSessionId) return;
    try {
      await invoke("decompress_remote", {
        sessionId: activeSessionId,
        zip_path: zipPath,
        dest_path: destDir,
      });
      refreshRemoteDir();
    } catch (err) {
      console.error("Error descomprimiendo zip:", err);
    }
  };

  // Descargar archivo remoto al sistema local
  const downloadFile = async (file: FileEntry, localDest: string) => {
    if (!activeSessionId) return;
    try {
      await invoke("download_file_remote", {
        sessionId: activeSessionId,
        remote_path: file.path,
        local_dir: localDest,
      });
    } catch (err) {
      console.error("Error descargando archivo:", err);
    }
  };

  return (
    <section
      className="pane remote"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => e.preventDefault()}
    >
      <header>
        <span>{currentRemoteDir}</span>
        <div className="actions">
          <button onClick={refreshRemoteDir}>Refrescar</button>
          <button onClick={pickFilesOrDirs}>Subir desde OS…</button>
        </div>
      </header>

      <ul>
        {files.map((f) => (
          <li key={f.path}>
            {f.name} {f.isDir ? "[Carpeta]" : "[Archivo]"}
            <button onClick={() => deleteEntry(f)}>Eliminar</button>
            {f.isDir && (
              <button onClick={() => compressDir(f.path, `${f.path}.zip`)}>
                Comprimir
              </button>
            )}
            {!f.isDir && f.name.endsWith(".zip") && (
              <button
                onClick={() =>
                  decompressZip(f.path, `${f.path}_descomprimido`)
                }
              >
                Descomprimir
              </button>
            )}
            <button onClick={() => downloadFile(f, "/ruta/local/destino")}>
              Descargar
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
