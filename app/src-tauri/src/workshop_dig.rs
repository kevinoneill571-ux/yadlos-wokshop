//! Session lifecycle for the embedded Crate Digger loopback host.

use crate::{bandroom::workshop, workshop_media::MediaStore};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Url, WebviewWindow};
use tauri_plugin_opener::OpenerExt;

#[derive(Default)]
pub struct DigHost(Mutex<Option<Running>>);

struct Running {
    child: Child,
    directory: PathBuf,
    url: String,
}

impl Drop for Running {
    fn drop(&mut self) {
        // EOF tells the helper to clean up its stem jobs before shutting down.
        drop(self.child.stdin.take());
        let deadline = Instant::now() + Duration::from_millis(600);
        while let Ok(None) = self.child.try_wait() {
            if Instant::now() >= deadline {
                let _ = self.child.kill();
                let _ = self.child.wait();
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl DigHost {
    pub(crate) fn close(&self) {
        self.0.lock().unwrap().take();
    }

    fn open(&self, app: &AppHandle, store: &MediaStore) -> Result<String, String> {
        let mut active = self.0.lock().unwrap();
        if let Some(running) = active.as_mut() {
            if matches!(running.child.try_wait(), Ok(None)) {
                return Ok(running.url.clone());
            }
        }
        active.take();

        let resources = app.path().resource_dir().map_err(|error| error.to_string())?;
        let script = resources.join("crate-digger/host.cjs");
        if !script.is_file() {
            return Err("Crate Digger files are missing from this Workshop build.".into());
        }
        let key = crate::workshop_media::token().map_err(|error| error.to_string())?;
        let directory = store.clip_directory().map_err(|error| error.to_string())?.join(format!("dig-{key}"));
        fs::create_dir(&directory).map_err(|error| error.to_string())?;
        let ready = directory.join("ready");

        let mut command = runtime(app)?;
        let child = command
            .arg(script)
            .arg(&directory)
            .arg(&key)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| format!("Could not start Crate Digger: {error}"))?;
        let mut running = Running { child, directory, url: String::new() };
        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            if let Ok(port) = fs::read_to_string(&ready) {
                if let Ok(port) = port.trim().parse::<u16>() {
                    running.url = format!("http://localhost:{port}/{key}/");
                    let url = running.url.clone();
                    *active = Some(running);
                    return Ok(url);
                }
            }
            if !matches!(running.child.try_wait(), Ok(None)) {
                return Err("Crate Digger stopped while opening.".into());
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        Err("Crate Digger took too long to open.".into())
    }

    fn staged_clip(&self, id: &str) -> Result<PathBuf, String> {
        if id.len() != 32 || !id.bytes().all(|ch| ch.is_ascii_hexdigit()) {
            return Err("The clip transfer was invalid.".into());
        }
        let active = self.0.lock().unwrap();
        let running = active.as_ref().ok_or("Open Dig to create an audio clip.")?;
        Ok(running.directory.join(format!("{id}.wav")))
    }
}

fn runtime(app: &AppHandle) -> Result<Command, String> {
    let global = PathBuf::from("/Applications/Crate-Digger.app");
    let local = app.path().home_dir().ok().map(|home| home.join("Applications/Crate-Digger.app"));
    for bundle in std::iter::once(global).chain(local) {
        let executable = bundle.join("Contents/MacOS/Electron");
        if executable.is_file() {
            let mut command = Command::new(executable);
            command.env("ELECTRON_RUN_AS_NODE", "1");
            return Ok(command);
        }
    }
    ["/opt/homebrew/bin/node", "/usr/local/bin/node"]
        .iter()
        .map(Path::new)
        .find(|file| file.is_file())
        .map(Command::new)
        .ok_or_else(|| "Dig uses the runtime in the Crate-Digger Mac app. Install it in Applications and retry.".into())
}

#[tauri::command]
pub async fn bandroom_dig_open(window: WebviewWindow, app: AppHandle) -> Result<String, String> {
    workshop(&window)?;
    tauri::async_runtime::spawn_blocking(move || app.state::<DigHost>().open(&app, app.state::<MediaStore>().inner())).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn bandroom_dig_clip(id: String, title: String, window: WebviewWindow, app: AppHandle) -> Result<crate::workshop_media::Recording, String> {
    workshop(&window)?;
    let staged = app.state::<DigHost>().staged_clip(&id)?;
    tauri::async_runtime::spawn_blocking(move || app.state::<MediaStore>().import_dig_clip(staged, &title, &app)).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn bandroom_dig_open_link(url: String, window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    workshop(&window)?;
    let parsed = Url::parse(&url).map_err(|error| error.to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() || !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Choose a valid web link.".into());
    }
    app.opener().open_url(parsed.as_str(), None::<&str>).map_err(|error| error.to_string())
}
