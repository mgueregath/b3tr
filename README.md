# Tauri SSH Manager (MVP)

Un clon minimalista estilo MobaXterm construido con **Tauri 2.0**, **Rust (ssh2)** y **React+Vite**.

## ✨ Funcionalidades

- Guardar servidores (usando `@tauri-apps/plugin-store`).
- Múltiples conexiones activas (cada pestaña mantiene su propia sesión).
- Explorador remoto **SFTP** (listar, crear carpeta, renombrar, borrar).
- Explorador local (permite arrastrar hacia remoto).
- Transferencia por **Drag & Drop** bidireccional (local → remoto y remoto → local dentro de la app).
- **Terminal SSH integrado** con `xterm.js` (PTY remoto via `ssh2`), eventos `term:data:{id}`.
- **Progreso de transferencias** con eventos `transfer:progress` y `transfer:done`.
- **Arrastrar carpetas** desde el OS: usa el botón **“Subir desde OS…”** (soporta archivos y directorios con subida recursiva).

## 🚀 Requisitos

- Node.js 18+ y un gestor (pnpm, npm o yarn).
- Rust + Cargo y toolchain para construir Tauri.
- En Windows: `Visual Studio Build Tools`.
- En Linux: dependencias como `libgtk-3-dev`, `libayatana-appindicator3-dev`, etc.  
  (ver documentación oficial de Tauri).

## ⚡ Configuración rápida

```bash
pnpm install # o npm i / yarn
pnpm tauri dev
```

Para generar un build:

```bash
pnpm tauri build
```

## 🔒 Notas de seguridad (Tauri 2)

- Se definen **capabilities** en `src-tauri/capabilities/main.json` que habilitan permisos de FS (HOME y DOWNLOAD) y tus comandos de app.
- Si aparece un error tipo `not allowed`, revisa la documentación de **Capacities/Permissions** y ajusta los permisos según tu plataforma.

## 📚 Referencias

- [Tauri 2 — Inicio](https://v2.tauri.app/start/)
- [Capabilities/Permissions](https://v2.tauri.app/security/capabilities/)  
- [Store plugin](https://v2.tauri.app/plugin/store/)  
- [FS plugin](https://v2.tauri.app/plugin/file-system/)  
- [ssh2 (SFTP)](https://docs.rs/ssh2/latest/ssh2/struct.Sftp.html)

## 🆕 Novedades

- Terminal SSH con entrada interactiva y eventos en tiempo real.
- Progreso detallado en transferencias (eventos de progreso y finalización).
- Soporte de subida recursiva de carpetas.
