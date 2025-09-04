use anyhow::{anyhow, Result};
use crossbeam_channel::{select, unbounded, Receiver, Sender};
use dashmap::DashMap;
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use ssh2::{Session, Sftp};
use std::time::Duration;
use std::{
    io::{Read, Write},
    net::TcpStream,
    path::Path,
    sync::Arc,
};
use tauri::Emitter;
use uuid::Uuid;

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Auth {
    Password {
        password: String,
    },
    Key {
        private_key_path: String,
        passphrase: Option<String>,
    },
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ServerProfile {
    pub id: String,
    pub label: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: Auth,
    pub default_path: Option<String>,
}

struct SshConn {
    session: Session,
    sftp: Sftp,
    cwd: String,
}

impl SshConn {
    fn cd(&mut self, path: &str) -> Result<String> {
        let p = if path == "." {
            self.cwd.clone()
        } else {
            if path.starts_with('/') {
                path.to_string()
            } else {
                format!("{}/{}", self.cwd, path)
            }
        };
        let _ = self.sftp.stat(Path::new(&p))?;
        self.cwd = p.clone();
        Ok(p)
    }
}

#[derive(Default)]
struct AppState {
    sessions: DashMap<String, Arc<std::sync::Mutex<SshConn>>>,
    terms: DashMap<String, Sender<TermMsg>>,
}

#[derive(Debug, Clone)]
enum TermMsg {
    Data(String),
    Resize(u32, u32),
    Close,
}

static STATE: Lazy<AppState> = Lazy::new(|| AppState::default());

#[derive(Debug, Serialize)]
pub struct SftpEntry {
    name: String,
    path: String,
    is_dir: bool,
    size: Option<u64>,
    modified: Option<i64>,
    permissions: Option<u32>,
}

fn connect_inner(cfg: ServerProfile) -> Result<(String, Arc<std::sync::Mutex<SshConn>>)> {
    let tcp = TcpStream::connect((cfg.host.as_str(), cfg.port))?;
    tcp.set_read_timeout(Some(Duration::from_secs(20))).ok();
    let mut sess = Session::new()?;
    sess.set_tcp_stream(tcp);
    sess.handshake()?;
    match cfg.auth {
        Auth::Password { password } => {
            sess.userauth_password(&cfg.user, &password)?;
        }
        Auth::Key {
            private_key_path,
            passphrase,
        } => {
            let pass = passphrase.as_deref();
            sess.userauth_pubkey_file(&cfg.user, None, Path::new(&private_key_path), pass)?;
        }
    }
    if !sess.authenticated() {
        return Err(anyhow!("Autenticación fallida"));
    }
    let sftp = sess.sftp()?;
    let cwd = sftp.realpath(Path::new("."))?.to_string_lossy().to_string();
    let conn = SshConn {
        session: sess,
        sftp,
        cwd,
    };
    let id = Uuid::new_v4().to_string();
    let arc = Arc::new(std::sync::Mutex::new(conn));
    STATE.sessions.insert(id.clone(), arc.clone());
    Ok((id, arc))
}

#[tauri::command]
pub async fn connect(cfg: ServerProfile) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || connect_inner(cfg).map(|(id, _)| id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn disconnect(session_id: String) -> Result<(), String> {
    STATE.sessions.remove(&session_id);
    Ok(())
}

#[tauri::command]
pub async fn set_working_dir(session_id: String, path: String) -> Result<String, String> {
    let arc = STATE
        .sessions
        .get(&session_id)
        .ok_or("Sesión no encontrada")?
        .clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut lock = arc.lock().unwrap();
        lock.cd(&path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_dir(session_id: String, path: Option<String>) -> Result<Vec<SftpEntry>, String> {
    let arc = STATE
        .sessions
        .get(&session_id)
        .ok_or("Sesión no encontrada")?
        .clone();

    tauri::async_runtime::spawn_blocking(move || {
        let mut lock = arc.lock().unwrap();
        let p = path
            .as_deref()
            .map(|p| lock.cd(p).unwrap_or(lock.cwd.clone()))
            .unwrap_or(lock.cwd.clone());

        let mut out = Vec::new();

        for (pathbuf, filestat) in lock
            .sftp
            .readdir(Path::new(&p))
            .map_err(|e| e.to_string())?
        {
            let name = pathbuf.file_name().unwrap().to_string_lossy().to_string();
            let path = pathbuf.to_string_lossy().to_string();
            let is_dir = filestat.is_dir(); // <-- usar el FileStat devuelto por readdir

            out.push(SftpEntry {
                name,
                path,
                is_dir,
                size: filestat.size,
                modified: filestat.mtime.map(|t| t as i64),
                permissions: filestat.perm,
            });
        }

        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}


fn emit_progress(
    app: &tauri::AppHandle,
    id: &str,
    kind: &str,
    path: &str,
    transferred: u64,
    total: Option<u64>,
) {
    let _ = app.emit(
        "transfer:progress",
        serde_json::json!({
          "id": id, "kind": kind, "path": path, "transferred": transferred, "total": total
        }),
    );
}
fn emit_done(app: &tauri::AppHandle, id: &str) {
    let _ = app.emit("transfer:done", serde_json::json!({ "id": id }));
}

#[tauri::command]
pub async fn upload_file(
    app: tauri::AppHandle,
    session_id: String,
    local_path: String,
    remote_path: String,
) -> Result<(), String> {
    let arc = STATE
        .sessions
        .get(&session_id)
        .ok_or("Sesión no encontrada")?
        .clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let lock = arc.lock().unwrap();
        let meta = std::fs::metadata(&local_path)?;
        if meta.is_dir() {
            return Err(anyhow!("Usa upload_path para carpetas"));
        }
        let filename = Path::new(&local_path)
            .file_name()
            .ok_or(anyhow!("Nombre inválido"))?
            .to_string_lossy()
            .to_string();
        let dest = if remote_path.ends_with('/') {
            format!("{}{}", remote_path, filename)
        } else {
            format!("{}/{}", remote_path, filename)
        };
        let mut remote = lock.sftp.create(Path::new(&dest))?;
        let mut f = std::fs::File::open(&local_path)?;
        let total = meta.len();
        let mut buf = [0u8; 64 * 1024];
        let mut sent = 0u64;
        let id = Uuid::new_v4().to_string();
        loop {
            let n = std::io::Read::read(&mut f, &mut buf)?;
            if n == 0 {
                break;
            }
            std::io::Write::write_all(&mut remote, &buf[..n])?;
            sent += n as u64;
            emit_progress(&app, &id, "upload", &local_path, sent, Some(total));
        }
        emit_done(&app, &id);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

fn upload_path_recursive(
    lock: &mut std::sync::MutexGuard<SshConn>,
    app: &tauri::AppHandle,
    local: &Path,
    remote_dir: &str,
) -> Result<()> {
    let meta = std::fs::metadata(local)?;
    if meta.is_file() {
        let filename = local
            .file_name()
            .ok_or(anyhow!("Nombre inválido"))?
            .to_string_lossy()
            .to_string();
        let dest = format!("{}/{}", remote_dir.trim_end_matches('/'), filename);
        let mut remote = lock.sftp.create(Path::new(&dest))?;
        let mut f = std::fs::File::open(local)?;
        let total = meta.len();
        let mut buf = [0u8; 64 * 1024];
        let mut sent = 0u64;
        let id = Uuid::new_v4().to_string();
        loop {
            let n = std::io::Read::read(&mut f, &mut buf)?;
            if n == 0 {
                break;
            }
            std::io::Write::write_all(&mut remote, &buf[..n])?;
            sent += n as u64;
            emit_progress(
                app,
                &id,
                "upload",
                &local.to_string_lossy(),
                sent,
                Some(total),
            );
        }
        emit_done(app, &id);
    } else if meta.is_dir() {
        let name = local
            .file_name()
            .ok_or(anyhow!("Nombre de carpeta inválido"))?
            .to_string_lossy()
            .to_string();
        let target_dir = format!("{}/{}", remote_dir.trim_end_matches('/'), name);
        let _ = lock.sftp.mkdir(Path::new(&target_dir), 0o755);
        for entry in std::fs::read_dir(local)? {
            let entry = entry?;
            upload_path_recursive(lock, app, &entry.path(), &target_dir)?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn upload_path(
    app: tauri::AppHandle,
    session_id: String,
    local_path: String,
    remote_dir: String,
) -> Result<(), String> {
    let arc = STATE
        .sessions
        .get(&session_id)
        .ok_or("Sesión no encontrada")?
        .clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let mut lock = arc.lock().unwrap();
        upload_path_recursive(&mut lock, &app, Path::new(&local_path), &remote_dir)?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn download_file(
    app: tauri::AppHandle,
    session_id: String,
    remote_path: String,
    local_dir: String,
) -> Result<(), String> {
    let arc = STATE
        .sessions
        .get(&session_id)
        .ok_or("Sesión no encontrada")?
        .clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let lock = arc.lock().unwrap();
        let fname = Path::new(&remote_path)
            .file_name()
            .ok_or(anyhow!("Nombre inválido"))?
            .to_string_lossy()
            .to_string();
        let dest_path = Path::new(&local_dir).join(fname);
        let mut remote = lock.sftp.open(Path::new(&remote_path))?;
        let id = Uuid::new_v4().to_string();
        let total = lock
            .sftp
            .stat(Path::new(&remote_path))
            .ok()
            .and_then(|s| s.size);
        let mut buf = [0u8; 64 * 1024];
        let mut out = std::fs::File::create(&dest_path)?;
        let mut recvd = 0u64;
        loop {
            let n = remote.read(&mut buf)?;
            if n == 0 {
                break;
            }
            out.write_all(&buf[..n])?;
            recvd += n as u64;
            emit_progress(&app, &id, "download", &remote_path, recvd, total);
        }
        emit_done(&app, &id);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn mkdir(session_id: String, remote_path: String) -> Result<(), String> {
    let arc = STATE
        .sessions
        .get(&session_id)
        .ok_or("Sesión no encontrada")?
        .clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let lock = arc.lock().unwrap();
        lock.sftp.mkdir(Path::new(&remote_path), 0o755)?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn rename(session_id: String, from: String, to: String) -> Result<(), String> {
    let arc = STATE
        .sessions
        .get(&session_id)
        .ok_or("Sesión no encontrada")?
        .clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let lock = arc.lock().unwrap();
        lock.sftp.rename(Path::new(&from), Path::new(&to), None)?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remove(
    session_id: String,
    remote_path: String,
    is_dir: Option<bool>,
) -> Result<(), String> {
    let arc = STATE
        .sessions
        .get(&session_id)
        .ok_or("Sesión no encontrada")?
        .clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let lock = arc.lock().unwrap();
        if is_dir.unwrap_or(false) {
            lock.sftp.rmdir(Path::new(&remote_path))?;
        } else {
            lock.sftp.unlink(Path::new(&remote_path))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

// ================= Terminal =================

#[tauri::command]
pub async fn start_terminal(
    window: tauri::Window,
    session_id: String,
    cols: u32,
    rows: u32,
) -> Result<String, String> {
    let arc = STATE
        .sessions
        .get(&session_id)
        .ok_or("Sesión no encontrada")?
        .clone();

    tauri::async_runtime::spawn_blocking(move || -> Result<String> {
    let lock = arc.lock().unwrap();

    // canal + pty + shell
    let mut channel = lock.session.channel_session()?;
    channel.request_pty("xterm", None, Some((cols, rows, 0, 0)))?;
    channel.shell()?;
    lock.session.set_blocking(false);

    let term_id = Uuid::new_v4().to_string();
    let term_id_thread = term_id.clone();
    let window_clone = window.clone();

    // cola de control/entrada
    let (tx, rx): (Sender<TermMsg>, Receiver<TermMsg>) = unbounded();
    STATE.terms.insert(term_id.clone(), tx.clone());

    std::thread::spawn(move || {
      let mut buf = [0u8; 8192];

      loop {
        // 1) leer remoto
        match channel.read(&mut buf) {
          Ok(0) => { let _ = window_clone.emit(&format!("term:closed:{}", term_id_thread), ""); break; }
          Ok(n) => {
            let s = String::from_utf8_lossy(&buf[..n]).to_string();
            let _ = window_clone.emit(&format!("term:data:{}", term_id_thread), s);
          }
          Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => { /* no data */ }
          Err(_) => { let _ = window_clone.emit(&format!("term:closed:{}", term_id_thread), ""); break; }
        }

        // 2) procesar mensajes entrantes
        select! {
          recv(rx) -> msg => {
            match msg {
              Ok(TermMsg::Data(d)) => {
                let bytes = if d == "\r" { b"\n".as_ref() } else { d.as_bytes() };
                if let Err(_) = channel.write_all(bytes) { let _ = window_clone.emit(&format!("term:closed:{}", term_id_thread), ""); break; }
                let _ = channel.flush();
              }
              Ok(TermMsg::Resize(c, r)) => {
                let _ = channel.request_pty_size(c, r, None, None);
              }
              Ok(TermMsg::Close) | Err(_) => {
                let _ = window_clone.emit(&format!("term:closed:{}", term_id_thread), "");
                break;
              }
            }
          }
          default(std::time::Duration::from_millis(10)) => {
            std::thread::sleep(std::time::Duration::from_millis(5));
          }
        }
      }
    });

    Ok(term_id)
  })
  .await.map_err(|e| e.to_string())?
  .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn write_terminal(term_id: String, data: String) -> Result<(), String> {
    #[cfg(debug_assertions)]
    eprintln!("[write_terminal] id={} data={:?}", term_id, data);

    if let Some(tx) = STATE.terms.get(&term_id).map(|e| e.clone()) {
        tx.send(TermMsg::Data(data)).map_err(|e| e.to_string())
    } else {
        Err("Terminal no encontrada".into())
    }
}

#[tauri::command]
pub async fn resize_terminal(term_id: String, cols: u32, rows: u32) -> Result<(), String> {
    if let Some(tx) = STATE.terms.get(&term_id).map(|e| e.clone()) {
        tx.send(TermMsg::Resize(cols, rows))
            .map_err(|e| e.to_string())
    } else {
        Err("Terminal no encontrada".into())
    }
}

#[tauri::command]
pub async fn close_terminal(term_id: String) -> Result<(), String> {
    if let Some(tx) = STATE.terms.get(&term_id) {
        let _ = tx.send(TermMsg::Close);
    }
    STATE.terms.remove(&term_id);
    Ok(())
}

// ====================== Directorios y archivos remotos ======================

#[tauri::command]
pub async fn mkdir_remote(session_id: String, remote_path: String) -> Result<(), String> {
    let arc = STATE
        .sessions
        .get(&session_id)
        .ok_or("Sesión no encontrada")?
        .clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let lock = arc.lock().unwrap();
        lock.sftp.mkdir(Path::new(&remote_path), 0o755)?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remove_remote(
    session_id: String,
    remote_path: String,
    is_dir: Option<bool>,
) -> Result<(), String> {
    let arc = STATE
        .sessions
        .get(&session_id)
        .ok_or("Sesión no encontrada")?
        .clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let lock = arc.lock().unwrap();
        if is_dir.unwrap_or(false) {
            lock.sftp.rmdir(Path::new(&remote_path))?;
        } else {
            lock.sftp.unlink(Path::new(&remote_path))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn rename_remote(session_id: String, from: String, to: String) -> Result<(), String> {
    let arc = STATE
        .sessions
        .get(&session_id)
        .ok_or("Sesión no encontrada")?
        .clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let lock = arc.lock().unwrap();
        lock.sftp.rename(Path::new(&from), Path::new(&to), None)?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

// ====================== Compresión y descompresión ======================

#[tauri::command]
pub async fn compress_remote(
    session_id: String,
    remote_path: String,
    zip_path: String,
) -> Result<(), String> {
    let arc = STATE
        .sessions
        .get(&session_id)
        .ok_or("Sesión no encontrada")?
        .clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let lock = arc.lock().unwrap();
        let mut channel = lock.session.channel_session()?;
        channel.exec(&format!("zip -r '{}' '{}'", zip_path, remote_path))?;
        channel.wait_close()?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn decompress_remote(
    session_id: String,
    zip_path: String,
    dest_path: String,
) -> Result<(), String> {
    let arc = STATE
        .sessions
        .get(&session_id)
        .ok_or("Sesión no encontrada")?
        .clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let lock = arc.lock().unwrap();
        let mut channel = lock.session.channel_session()?;
        channel.exec(&format!("unzip -o '{}' -d '{}'", zip_path, dest_path))?;
        channel.wait_close()?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

// ====================== Subida y descarga recursiva ======================

fn upload_remote_recursive(
    lock: &mut std::sync::MutexGuard<SshConn>,
    app: &tauri::AppHandle,
    local: &Path,
    remote_dir: &str,
) -> Result<()> {
    let meta = std::fs::metadata(local)?;
    if meta.is_file() {
        let filename = local
            .file_name()
            .ok_or(anyhow!("Nombre inválido"))?
            .to_string_lossy()
            .to_string();
        let dest = format!("{}/{}", remote_dir.trim_end_matches('/'), filename);
        let mut remote = lock.sftp.create(Path::new(&dest))?;
        let mut f = std::fs::File::open(local)?;
        let total = meta.len();
        let mut buf = [0u8; 64 * 1024];
        let mut sent = 0u64;
        let id = Uuid::new_v4().to_string();
        loop {
            let n = std::io::Read::read(&mut f, &mut buf)?;
            if n == 0 {
                break;
            }
            std::io::Write::write_all(&mut remote, &buf[..n])?;
            sent += n as u64;
            emit_progress(
                app,
                &id,
                "upload",
                &local.to_string_lossy(),
                sent,
                Some(total),
            );
        }
        emit_done(app, &id);
    } else if meta.is_dir() {
        let name = local
            .file_name()
            .ok_or(anyhow!("Nombre de carpeta inválido"))?
            .to_string_lossy()
            .to_string();
        let target_dir = format!("{}/{}", remote_dir.trim_end_matches('/'), name);
        let _ = lock.sftp.mkdir(Path::new(&target_dir), 0o755);
        for entry in std::fs::read_dir(local)? {
            let entry = entry?;
            upload_remote_recursive(lock, app, &entry.path(), &target_dir)?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn upload_path_remote(
    app: tauri::AppHandle,
    session_id: String,
    local_path: String,
    remote_dir: String,
) -> Result<(), String> {
    let arc = STATE
        .sessions
        .get(&session_id)
        .ok_or("Sesión no encontrada")?
        .clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let mut lock = arc.lock().unwrap();
        upload_remote_recursive(&mut lock, &app, Path::new(&local_path), &remote_dir)?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn download_file_remote(
    app: tauri::AppHandle,
    session_id: String,
    remote_path: String,
    local_dir: String,
) -> Result<(), String> {
    let arc = STATE
        .sessions
        .get(&session_id)
        .ok_or("Sesión no encontrada")?
        .clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let lock = arc.lock().unwrap();
        let fname = Path::new(&remote_path)
            .file_name()
            .ok_or(anyhow!("Nombre inválido"))?
            .to_string_lossy()
            .to_string();
        let dest_path = Path::new(&local_dir).join(fname);
        let mut remote = lock.sftp.open(Path::new(&remote_path))?;
        let id = Uuid::new_v4().to_string();
        let total = lock
            .sftp
            .stat(Path::new(&remote_path))
            .ok()
            .and_then(|s| s.size);
        let mut buf = [0u8; 64 * 1024];
        let mut out = std::fs::File::create(&dest_path)?;
        let mut recvd = 0u64;
        loop {
            let n = remote.read(&mut buf)?;
            if n == 0 {
                break;
            }
            out.write_all(&buf[..n])?;
            recvd += n as u64;
            emit_progress(&app, &id, "download", &remote_path, recvd, total);
        }
        emit_done(&app, &id);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}
