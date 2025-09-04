#![cfg_attr(all(not(debug_assertions), target_os = "windows"), windows_subsystem = "windows")]

mod ssh;

use tauri_plugin_store::StoreExt;
// (opcional) si no usas FsExt, puedes borrar esta línea para evitar warning
// use tauri_plugin_fs::FsExt;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .plugin(tauri_plugin_store::Builder::default().build())
    .plugin(tauri_plugin_fs::init())
    .plugin(tauri_plugin_dialog::init())
    .setup(|app| {
      let _ = app.store("servers.json");
      Ok(())
    })
    .invoke_handler(tauri::generate_handler![
      ssh::connect, ssh::disconnect, ssh::list_dir,
      ssh::upload_file, ssh::upload_path, ssh::download_file,
      ssh::mkdir, ssh::rename, ssh::remove, ssh::set_working_dir,
      ssh::start_terminal, ssh::write_terminal, ssh::resize_terminal, ssh::close_terminal,
      ssh::mkdir_remote, ssh::remove_remote, ssh::rename_remote,
      ssh::upload_path_remote, ssh::download_file_remote,
      ssh::compress_remote, ssh::decompress_remote
    ])
    .run(tauri::generate_context!())
    .expect("error running app");
}

fn main() {
  run();
}
