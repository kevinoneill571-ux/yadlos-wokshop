//! The native media picker supplies files by opaque handle. The preview serves byte ranges
//! over an ephemeral loopback port; exporting reads those same originals directly.

use crate::bandroom::workshop;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use std::time::Duration;
use tauri::{
    AppHandle, Manager, State, WebviewWindow,
    ipc::{InvokeBody, Request},
};
use tauri_plugin_dialog::DialogExt;

#[derive(Clone)]
struct Source {
    path: PathBuf,
    mime: &'static str,
}

#[derive(Default, Clone)]
pub struct MediaStore {
    sources: Arc<Mutex<HashMap<String, Source>>>,
    address: Arc<Mutex<Option<SocketAddr>>>,
    imports: Arc<Mutex<HashMap<PathBuf, String>>>,
    session_clips: Arc<Mutex<Option<Scratch>>>,
    exporting: Arc<AtomicBool>,
    overlay: Arc<Mutex<Option<OverlayExport>>>,
}

impl MediaStore {
    pub(crate) fn close_overlay(&self) {
        self.overlay.lock().unwrap().take();
    }

    pub(crate) fn close_session(&self) {
        self.close_overlay();
        self.session_clips.lock().unwrap().take();
    }

    pub(crate) fn clip_directory(&self) -> io::Result<PathBuf> {
        let mut clips = self.session_clips.lock().unwrap();
        if let Some(directory) = clips.as_ref() {
            return Ok(directory.0.clone());
        }
        let path = std::env::temp_dir().join(format!("yadlo-clips-{}", token()?));
        fs::create_dir(&path)?;
        *clips = Some(Scratch(path.clone()));
        Ok(path)
    }

    pub(crate) fn import_dig_clip(&self, staged: PathBuf, title: &str, app: &AppHandle) -> Result<Recording, String> {
        if !fs::symlink_metadata(&staged).is_ok_and(|metadata| metadata.is_file()) {
            return Err("This audio selection is no longer available.".into());
        }
        let mut title: String = title.chars().filter(|ch| !ch.is_control()).map(|ch| if matches!(ch, '/' | ':' | '\\') { '-' } else { ch }).take(220).collect();
        title.truncate(title.floor_char_boundary(220));
        let name = clip_name(title.trim_start_matches(['.', ' ']), "wav").unwrap_or_else(|_| "Crate Digger clip".into());
        let directory = self.clip_directory().map_err(|error| error.to_string())?.join(token().map_err(|error| error.to_string())?);
        let address = self.preview_address().map_err(|error| error.to_string())?;
        let helper = tools(app)?.join("WorkshopMerge");
        fs::create_dir(&directory).map_err(|error| error.to_string())?;
        let destination = directory.join(format!("{name}.wav"));
        let saved = fs::rename(staged, &destination).map_err(|error| error.to_string()).and_then(|_| register(destination, address, &helper, self)).and_then(|recording| {
            if recording.kind == "audio" {
                Ok(recording)
            } else {
                self.sources.lock().unwrap().remove(&recording.token);
                Err("The selection did not contain an audio clip.".into())
            }
        });
        if saved.is_err() {
            let _ = fs::remove_dir_all(directory);
        }
        saved
    }

    fn source(&self, key: &str) -> Option<Source> {
        self.sources.lock().unwrap().get(key).cloned()
    }

    fn preview_address(&self) -> io::Result<SocketAddr> {
        let mut address = self.address.lock().unwrap();
        if let Some(value) = *address {
            return Ok(value);
        }
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let value = listener.local_addr()?;
        let store = self.clone();
        std::thread::Builder::new().name("workshop-media".into()).spawn(move || {
            let active = Arc::new(AtomicUsize::new(0));
            for connection in listener.incoming().flatten() {
                if active.load(Ordering::Relaxed) >= 16 {
                    continue;
                }
                active.fetch_add(1, Ordering::Relaxed);
                let store = store.clone();
                let open = active.clone();
                if std::thread::Builder::new()
                    .name("media-range".into())
                    .spawn(move || {
                        let _ = serve(connection, &store);
                        open.fetch_sub(1, Ordering::Relaxed);
                    })
                    .is_err()
                {
                    active.fetch_sub(1, Ordering::Relaxed);
                }
            }
        })?;
        *address = Some(value);
        Ok(value)
    }
}

pub(crate) fn token() -> io::Result<String> {
    let mut bytes = [0u8; 16];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn media_type(extension: &str, kind: &str) -> &'static str {
    match extension.to_ascii_lowercase().as_str() {
        "mov" => "video/quicktime",
        "avi" => "video/x-msvideo",
        "mp4" => "video/mp4",
        "m4v" => "video/mp4",
        "mpg" | "mpeg" => "video/mpeg",
        "ts" | "mts" | "m2ts" => "video/mp2t",
        "mp3" => "audio/mpeg",
        "webm" if kind == "audio" => "audio/webm",
        "webm" => "video/webm",
        "wav" => "audio/wav",
        "m4a" | "aac" => "audio/mp4",
        "flac" => "audio/flac",
        "aif" | "aiff" | "aifc" => "audio/aiff",
        "caf" => "audio/x-caf",
        _ => "application/octet-stream",
    }
}

const HEADERS: &str = "Connection: close\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: Range\r\nAccess-Control-Expose-Headers: Content-Range, Accept-Ranges\r\n";

fn serve(mut stream: TcpStream, store: &MediaStore) -> io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    stream.set_write_timeout(Some(Duration::from_secs(15)))?;
    let mut reader = BufReader::new((&stream).take(16 * 1024));
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let mut request = line.split_ascii_whitespace();
    let method = request.next().unwrap_or("").to_owned();
    let key = request.next().unwrap_or("").trim_start_matches('/').to_owned();
    let mut range = None;
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 || line.trim().is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("range") {
                range = Some(value.trim().to_owned());
            }
        }
    }
    drop(reader);
    let Some(source) = store.source(&key) else {
        return write!(stream, "HTTP/1.1 404 Not Found\r\n{HEADERS}Content-Length: 0\r\n\r\n");
    };
    if method == "OPTIONS" {
        return write!(stream, "HTTP/1.1 204 No Content\r\n{HEADERS}\r\n");
    }
    if method != "GET" && method != "HEAD" {
        return write!(stream, "HTTP/1.1 405 Method Not Allowed\r\n{HEADERS}Content-Length: 0\r\n\r\n");
    }
    let Ok(mut file) = File::open(source.path) else {
        return write!(stream, "HTTP/1.1 404 Not Found\r\n{HEADERS}Content-Length: 0\r\n\r\n");
    };
    let length = file.metadata()?.len();
    let (offset, count) = if let Some(range) = range {
        let Some((start, end)) = parse_range(&range, length) else {
            return write!(stream, "HTTP/1.1 416 Range Not Satisfiable\r\n{HEADERS}Content-Range: bytes */{length}\r\nContent-Length: 0\r\n\r\n");
        };
        write!(stream, "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{length}\r\n")?;
        (start, end + 1 - start)
    } else {
        write!(stream, "HTTP/1.1 200 OK\r\n")?;
        (0, length)
    };
    write!(stream, "{HEADERS}Content-Type: {}\r\nAccept-Ranges: bytes\r\nContent-Length: {count}\r\n\r\n", source.mime)?;
    if method == "GET" {
        file.seek(SeekFrom::Start(offset))?;
        io::copy(&mut file.take(count), &mut stream)?;
    }
    Ok(())
}

fn parse_range(header: &str, total: u64) -> Option<(u64, u64)> {
    let last = total.checked_sub(1)?;
    let (start, end) = header.strip_prefix("bytes=")?.split_once('-')?;
    if start.is_empty() {
        let count: u64 = end.parse().ok()?;
        return (count > 0).then(|| (total.saturating_sub(count), last));
    }
    let start: u64 = start.parse().ok()?;
    let end = if end.is_empty() { last } else { last.min(end.parse().ok()?) };
    (start <= end).then_some((start, end))
}

#[derive(Deserialize)]
struct Probe {
    #[serde(rename = "type")]
    kind: String,
    duration: f64,
}

#[derive(Serialize)]
pub struct Recording {
    token: String,
    url: String,
    name: String,
    extension: String,
    kind: String,
    duration: f64,
    bytes: u64,
}

#[derive(Default, Serialize)]
pub struct Picked {
    recordings: Vec<Recording>,
    skipped: Vec<String>,
    already_imported: usize,
}

fn tools(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().resource_dir().map(|directory| directory.join("tools")).map_err(|e| e.to_string())
}

fn run(helper: &Path, build: impl FnOnce(&mut Command)) -> Result<Vec<u8>, String> {
    let mut command = Command::new(helper);
    build(&mut command);
    let result = command.output().map_err(|e| format!("Could not open the media tool: {e}"))?;
    if result.status.success() {
        Ok(result.stdout)
    } else {
        let detail = String::from_utf8_lossy(&result.stderr).trim().to_owned();
        Err(if detail.is_empty() { "The media tool could not process this file.".into() } else { detail })
    }
}

fn register(path: PathBuf, address: SocketAddr, helper: &Path, store: &MediaStore) -> Result<Recording, String> {
    let path = fs::canonicalize(path).map_err(|e| e.to_string())?;
    let metadata = fs::metadata(&path).map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("Choose a local audio or video file.".into());
    }
    let bytes = metadata.len();
    let probe = run(helper, |command| {
        command.arg("probe").arg(&path);
    })?;
    let metadata: Probe = serde_json::from_slice(&probe).map_err(|e| e.to_string())?;
    let extension = path.extension().unwrap_or_default().to_string_lossy().into_owned();
    let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let token = token().map_err(|e| e.to_string())?;
    store.sources.lock().unwrap().insert(token.clone(), Source { path, mime: media_type(&extension, &metadata.kind) });
    Ok(Recording { url: format!("http://localhost:{}/{token}", address.port()), token, name, extension, kind: metadata.kind, duration: metadata.duration, bytes })
}

#[tauri::command]
pub async fn bandroom_pick_effects_video(window: WebviewWindow, app: AppHandle, store: State<'_, MediaStore>) -> Result<Option<Recording>, String> {
    workshop(&window)?;
    let Some(path) = app.dialog().file().set_parent(&window).set_title("Choose Source Video").blocking_pick_file() else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|error| error.to_string())?;
    let store = store.inner().clone();
    let helper = tools(&app)?.join("WorkshopMerge");
    tauri::async_runtime::spawn_blocking(move || {
        let address = store.preview_address().map_err(|error| error.to_string())?;
        let recording = register(path, address, &helper, &store)?;
        if recording.kind != "video" {
            store.sources.lock().unwrap().remove(&recording.token);
            return Err("Choose a file that contains a video track.".into());
        }
        Ok(Some(recording))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn bandroom_pick_recordings(window: WebviewWindow, app: AppHandle, store: State<'_, MediaStore>) -> Result<Picked, String> {
    workshop(&window)?;
    let Some(paths) = app.dialog().file().set_parent(&window).set_title("Import Audio or Video File").blocking_pick_files() else {
        return Ok(Picked::default());
    };
    let paths = paths.into_iter().map(|path| path.into_path().map_err(|error| error.to_string())).collect::<Result<Vec<_>, _>>()?;
    let store = store.inner().clone();
    let helper = tools(&app)?.join("WorkshopMerge");
    tauri::async_runtime::spawn_blocking(move || import_recordings(paths, &helper, &store)).await.map_err(|error| error.to_string())?
}

fn import_recordings(paths: Vec<PathBuf>, helper: &Path, store: &MediaStore) -> Result<Picked, String> {
    let mut picked = Picked::default();
    if paths.is_empty() {
        return Ok(picked);
    }
    let mut imports = store.imports.lock().unwrap();
    let address = store.preview_address().map_err(|error| error.to_string())?;
    for path in paths {
        let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
        let path = match fs::canonicalize(path) {
            Ok(path) => path,
            Err(error) => {
                picked.skipped.push(format!("{name}: {error}"));
                continue;
            }
        };
        if imports.contains_key(&path) {
            picked.already_imported += 1;
            continue;
        }
        match register(path.clone(), address, helper, store) {
            Ok(recording) => {
                imports.insert(path, recording.token.clone());
                picked.recordings.push(recording);
            }
            Err(error) => picked.skipped.push(format!("{name}: {error}")),
        }
    }
    Ok(picked)
}

fn test_media_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_config_dir().map(|dir| dir.join("workshop-test-media.json")).map_err(|error| error.to_string())
}

fn read_test_media(path: &Path) -> Result<Vec<PathBuf>, String> {
    match fs::read(path) {
        Ok(bytes) => {
            let files = serde_json::from_slice::<Vec<PathBuf>>(&bytes).map_err(|error| format!("Could not read the saved test files: {error}"))?;
            let directory = path.parent().ok_or("Could not locate the saved test files.")?;
            Ok(files.into_iter().map(|file| directory.join(file)).collect())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(format!("Could not open the saved test files: {error}")),
    }
}

#[tauri::command]
pub async fn bandroom_restore_recordings(window: WebviewWindow, app: AppHandle, store: State<'_, MediaStore>) -> Result<Picked, String> {
    workshop(&window)?;
    let manifest = test_media_path(&app)?;
    let helper = tools(&app)?.join("WorkshopMerge");
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || import_recordings(read_test_media(&manifest)?, &helper, &store))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn bandroom_remove_recording(token: String, window: WebviewWindow, app: AppHandle, store: State<'_, MediaStore>) -> Result<(), String> {
    workshop(&window)?;
    if let Some(source) = store.source(&token) {
        let mut imports = store.imports.lock().unwrap();
        if imports.get(&source.path) == Some(&token) {
            let manifest = test_media_path(&app)?;
            let mut remembered = read_test_media(&manifest)?;
            let count = remembered.len();
            remembered.retain(|path| *path != source.path && fs::canonicalize(path).ok().as_ref() != Some(&source.path));
            if remembered.len() < count {
                let pending = PendingOutput::new(manifest)?;
                let update = pending.scratch.0.join("test-media.json");
                fs::write(&update, serde_json::to_vec_pretty(&remembered).map_err(|error| error.to_string())?).map_err(|error| error.to_string())?;
                pending.save(&update)?;
            }
            // Allow re-imports while keeping the old handle valid for in-flight work.
            imports.remove(&source.path);
        }
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct Clip {
    token: String,
    start: f64,
    end: f64,
}

#[derive(Serialize)]
struct ExportClip {
    path: PathBuf,
    start: f64,
    end: f64,
    sample: bool,
}

impl Clip {
    fn resolve(self, store: &MediaStore, tools: &Path, kind: &str) -> Result<ExportClip, String> {
        if !self.start.is_finite() || !self.end.is_finite() || self.start < 0.0 || self.end <= self.start || self.end >= 1_000_000_000.0 {
            return Err(format!("The selected {kind} range is invalid."));
        }
        let sample = match (self.token.as_str(), kind) {
            ("sample-video", "video") => Some("sample-video.mp4"),
            ("sample-board", "audio") => Some("sample-board.wav"),
            _ => None,
        };
        let path = if let Some(file) = sample { tools.join(file) } else { store.source(&self.token).ok_or_else(|| format!("Open the original {kind} file in the library first."))?.path };
        Ok(ExportClip { path, start: self.start, end: self.end, sample: sample.is_some() })
    }

    fn resolve_track(clips: Vec<Self>, store: &MediaStore, tools: &Path, kind: &str) -> Result<Vec<ExportClip>, String> {
        if clips.is_empty() {
            return Err(format!("Add at least one {kind} clip to Merge."));
        }
        clips.into_iter().map(|clip| clip.resolve(store, tools, kind)).collect()
    }
}

impl ExportClip {
    fn args(&self, command: &mut Command) {
        command.arg(&self.path).arg(self.start.to_string()).arg(self.end.to_string()).arg(if self.sample { "1" } else { "0" });
    }
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub enum ClipArtwork {
    Waveform { peaks: Vec<f32> },
    Filmstrip { frames: Vec<Option<String>> },
}

#[tauri::command]
pub async fn bandroom_clip_artwork(clip: Clip, kind: String, window: WebviewWindow, app: AppHandle, store: State<'_, MediaStore>) -> Result<ClipArtwork, String> {
    workshop(&window)?;
    let operation = match kind.as_str() {
        "audio" => "waveform",
        "video" => "filmstrip",
        _ => return Err("Choose an audio or video clip.".into()),
    };
    let tools = tools(&app)?;
    let clip = clip.resolve(&store, &tools, &kind)?;
    let helper = tools.join("WorkshopMerge");
    tauri::async_runtime::spawn_blocking(move || {
        let result = run(&helper, |command| {
            command.arg(operation);
            clip.args(command);
        })?;
        serde_json::from_slice(&result).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

struct ExportGuard(Arc<AtomicBool>);
impl Drop for ExportGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}
struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Serialize)]
struct AutoCutRequest {
    video: Vec<ExportClip>,
    direction: String,
    hints: Vec<f64>,
}

#[derive(Deserialize, Serialize)]
pub struct AutoCutShot {
    start: f64,
    angle: String,
}

#[tauri::command]
pub async fn bandroom_plan_auto_cut(
    video: Vec<Clip>, direction: String, hints: Vec<f64>, window: WebviewWindow, app: AppHandle, store: State<'_, MediaStore>,
) -> Result<Vec<AutoCutShot>, String> {
    workshop(&window)?;
    if video.len() != 3 || direction.trim().is_empty() || direction.chars().count() > 600 || hints.len() > 16 {
        return Err("Choose three cameras and enter an editing direction of up to 600 characters.".into());
    }
    let tools = tools(&app)?;
    let video = Clip::resolve_track(video, &store, &tools, "video")?;
    let root = store.clip_directory().map_err(|error| error.to_string())?;
    let helper = tools.join("WorkshopMerge");
    tauri::async_runtime::spawn_blocking(move || {
        let directory = root.join(format!("auto-cut-{}", token().map_err(|error| error.to_string())?));
        fs::create_dir(&directory).map_err(|error| error.to_string())?;
        let scratch = Scratch(directory);
        let manifest = scratch.0.join("request.json");
        let request = serde_json::to_vec(&AutoCutRequest { video, direction, hints }).map_err(|error| error.to_string())?;
        fs::write(&manifest, request).map_err(|error| error.to_string())?;
        let result = run(&helper, |command| {
            command.arg("plan-auto-cut").arg(&manifest);
        })?;
        serde_json::from_slice(&result).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

fn fingerprint(path: &Path) -> io::Result<Option<(u64, u64, i64, i64, u64)>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(Some((meta.dev(), meta.ino(), meta.mtime(), meta.mtime_nsec(), meta.len()))),
        Ok(_) => Err(io::Error::new(io::ErrorKind::InvalidInput, "The save destination must be a regular file.")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

struct PendingOutput {
    destination: PathBuf,
    before: Option<(u64, u64, i64, i64, u64)>,
    scratch: Scratch,
}
impl PendingOutput {
    fn new(destination: PathBuf) -> Result<Self, String> {
        let before = fingerprint(&destination).map_err(|e| e.to_string())?;
        let directory = destination.parent().ok_or("Choose a folder for the export.")?.join(format!(".yadlo-export-{}", token().map_err(|e| e.to_string())?));
        fs::create_dir(&directory).map_err(|e| format!("Could not create the export file: {e}"))?;
        Ok(Self { destination, before, scratch: Scratch(directory) })
    }

    fn save(self, output: &Path) -> Result<String, String> {
        if !fs::metadata(output).is_ok_and(|metadata| metadata.len() > 0) {
            return Err("The encoder did not produce a media file.".into());
        }
        if fingerprint(&self.destination).map_err(|e| e.to_string())? != self.before {
            return Err("A file changed at the save location during export. Choose a new name.".into());
        }
        fs::rename(output, &self.destination).map_err(|e| format!("Could not save the finished file: {e}"))?;
        Ok(self.destination.to_string_lossy().into_owned())
    }
}

#[derive(Serialize)]
struct MergePlan<'a> {
    audio: &'a [ExportClip],
    video: &'a [ExportClip],
}

fn export(audio: &[ExportClip], video: &[ExportClip], destination: PathBuf, helper: &Path) -> Result<String, String> {
    if let Ok(original) = fs::canonicalize(&destination) {
        if video.iter().chain(audio).any(|clip| original == clip.path) {
            return Err("Choose a different name to preserve the original recordings.".into());
        }
    }
    let extension = destination.extension().ok_or("Missing video format.")?.to_owned();
    let pending = PendingOutput::new(destination)?;
    let output = pending.scratch.0.join(Path::new("merge").with_extension(extension));
    let manifest = pending.scratch.0.join("merge.json");
    let plan = serde_json::to_vec(&MergePlan { audio, video }).map_err(|error| error.to_string())?;
    fs::write(&manifest, plan).map_err(|error| error.to_string())?;
    run(helper, |command| {
        command.arg("merge-plan").arg(&manifest).arg(&output);
    })?;
    pending.save(&output)
}

#[derive(Serialize)]
pub struct SavedMerge {
    path: String,
    recording: Recording,
}

#[tauri::command]
pub async fn bandroom_merge(audio: Vec<Clip>, video: Vec<Clip>, format: String, window: WebviewWindow, app: AppHandle, store: State<'_, MediaStore>) -> Result<Option<SavedMerge>, String> {
    workshop(&window)?;
    if store.exporting.swap(true, Ordering::AcqRel) {
        return Err("A merge is already running.".into());
    }
    let guard = ExportGuard(store.exporting.clone());
    let tools = tools(&app)?;
    let audio = Clip::resolve_track(audio, &store, &tools, "audio")?;
    let video = Clip::resolve_track(video, &store, &tools, "video")?;
    let (label, extension) = match format.as_str() {
        "mp4" => ("MP4 video", "mp4"),
        "mov" => ("QuickTime video", "mov"),
        _ => return Err("Choose MP4 or MOV for the merged video.".into()),
    };
    let Some(destination) = choose_output(&app, &window, "Save merged video", label, extension, "Merged clip")? else {
        return Ok(None);
    };
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let address = store.preview_address().map_err(|e| e.to_string())?;
        let helper = tools.join("WorkshopMerge");
        let path = export(&audio, &video, destination.clone(), &helper)?;
        let recording = register(destination, address, &helper, &store).map_err(|error| format!("Saved {path}. The preview could not load: {error}"))?;
        Ok(Some(SavedMerge { path, recording }))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn bandroom_merge_for_effects(audio: Vec<Clip>, video: Vec<Clip>, window: WebviewWindow, app: AppHandle, store: State<'_, MediaStore>) -> Result<Recording, String> {
    workshop(&window)?;
    if store.exporting.swap(true, Ordering::AcqRel) {
        return Err("A merge is already running.".into());
    }
    let guard = ExportGuard(store.exporting.clone());
    let tools = tools(&app)?;
    let audio = Clip::resolve_track(audio, &store, &tools, "audio")?;
    let video = Clip::resolve_track(video, &store, &tools, "video")?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let address = store.preview_address().map_err(|e| e.to_string())?;
        let directory = store.clip_directory().map_err(|e| e.to_string())?;
        let destination = directory.join(format!("merge-{}.mp4", token().map_err(|e| e.to_string())?));
        let helper = tools.join("WorkshopMerge");
        export(&audio, &video, destination.clone(), &helper)?;
        let registered = register(destination.clone(), address, &helper, &store);
        if registered.is_err() {
            let _ = fs::remove_file(destination);
        }
        registered
    })
    .await
    .map_err(|error| error.to_string())?
}

struct OverlayExport {
    key: String,
    file: File,
    pending: PendingOutput,
    _guard: ExportGuard,
}

#[tauri::command]
pub async fn bandroom_overlay_begin(window: WebviewWindow, app: AppHandle, store: State<'_, MediaStore>) -> Result<Option<String>, String> {
    workshop(&window)?;
    if store.exporting.swap(true, Ordering::AcqRel) {
        return Err("An export is already running.".into());
    }
    let guard = ExportGuard(store.exporting.clone());
    let Some(path) = app.dialog().file().set_parent(&window).set_title("Save post-overlay video").add_filter("MP4 video", &["mp4"]).set_file_name("Post-overlay video.mp4").blocking_save_file() else {
        return Ok(None);
    };
    let destination = path.into_path().map_err(|e| e.to_string())?;
    if !destination.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("mp4")) {
        return Err("Save the video with an .mp4 extension.".into());
    }
    if let Ok(path) = fs::canonicalize(&destination) {
        if store.sources.lock().unwrap().values().any(|source| source.path == path) {
            return Err("Choose a different name to preserve the original recording.".into());
        }
    }
    let pending = PendingOutput::new(destination)?;
    let file = File::create(pending.scratch.0.join("capture.mp4")).map_err(|e| e.to_string())?;
    let key = token().map_err(|e| e.to_string())?;
    *store.overlay.lock().unwrap() = Some(OverlayExport { key: key.clone(), file, pending, _guard: guard });
    Ok(Some(key))
}

#[tauri::command]
pub async fn bandroom_overlay_append(window: WebviewWindow, request: Request<'_>, store: State<'_, MediaStore>) -> Result<(), String> {
    workshop(&window)?;
    let InvokeBody::Raw(packet) = request.body() else {
        return Err("Recording data must be binary.".into());
    };
    if !(33..=32 + 512 * 1024).contains(&packet.len()) {
        return Err("Invalid recording chunk size.".into());
    }
    let mut active = store.overlay.lock().unwrap();
    let export = active.as_mut().filter(|job| job.key.as_bytes() == &packet[..32]).ok_or("This export has ended.")?;
    export.file.write_all(&packet[32..]).map_err(|e| format!("Could not write the recording: {e}"))
}

#[tauri::command]
pub fn bandroom_overlay_cancel(key: String, window: WebviewWindow, store: State<MediaStore>) -> Result<(), String> {
    workshop(&window)?;
    let mut active = store.overlay.lock().unwrap();
    if active.as_ref().is_some_and(|job| job.key == key) {
        active.take();
    }
    Ok(())
}

#[tauri::command]
pub async fn bandroom_overlay_finish(key: String, duration: f64, with_audio: bool, window: WebviewWindow, app: AppHandle, store: State<'_, MediaStore>) -> Result<String, String> {
    workshop(&window)?;
    if !duration.is_finite() || duration <= 0.0 || duration >= 1_000_000_000.0 {
        return Err("Invalid export duration.".into());
    }
    let helper = tools(&app)?.join("WorkshopMerge");
    let export = {
        let mut active = store.overlay.lock().unwrap();
        if !active.as_ref().is_some_and(|job| job.key == key) {
            return Err("This export has ended.".into());
        }
        active.take().unwrap()
    };
    tauri::async_runtime::spawn_blocking(move || {
        let OverlayExport { file, pending, _guard, .. } = export;
        file.sync_all().map_err(|e| format!("Could not save the recording: {e}"))?;
        drop(file);
        let source = pending.scratch.0.join("capture.mp4");
        let result = pending.scratch.0.join("finished.mp4");
        run(&helper, |command| {
            command.arg("finalize").arg(&source).arg(duration.to_string()).arg(if with_audio { "audio" } else { "silent" }).arg(&result);
        })?;
        pending.save(&result)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn clip_name(name: &str, extension: &str) -> Result<String, String> {
    let name = name.trim();
    let path = Path::new(name);
    let name = if path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case(extension)) { path.file_stem().and_then(|stem| stem.to_str()).unwrap_or(name).trim() } else { name };
    if name.is_empty() || name.starts_with('.') || name.len() > 220 || name.chars().any(|ch| ch.is_control() || matches!(ch, '/' | ':' | '\\')) {
        return Err("Enter a clip name up to 220 bytes without slashes or colons, starting with a character other than a period.".into());
    }
    Ok(name.into())
}

fn clip_format(kind: &str, format: Option<&str>) -> Result<(&'static str, &'static str, &'static str), String> {
    match (kind, format) {
        ("audio", None | Some("m4a")) => Ok(("cut-audio", "m4a", "M4A audio")),
        ("audio", Some("wav")) => Ok(("cut-audio", "wav", "WAV audio")),
        ("video", None | Some("mp4")) => Ok(("cut-video", "mp4", "MP4 video")),
        ("video", Some("mov")) => Ok(("cut-video", "mov", "QuickTime video")),
        ("audio" | "video", Some(_)) => Err("Choose a supported format for this clip.".into()),
        _ => Err("Choose an audio or video recording.".into()),
    }
}

fn choose_output(app: &AppHandle, window: &WebviewWindow, title: &str, label: &str, extension: &str, name: &str) -> Result<Option<PathBuf>, String> {
    let Some(path) = app.dialog().file().set_parent(window).set_title(title).add_filter(label, &[extension]).set_file_name(format!("{name}.{extension}")).blocking_save_file() else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|error| error.to_string())?;
    if !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case(extension)) {
        return Err(format!("Save the clip with an .{extension} extension."));
    }
    Ok(Some(path))
}

fn write_clip(clip: &ExportClip, destination: PathBuf, helper: &Path, operation: &str, extension: &str) -> Result<String, String> {
    if fs::canonicalize(&destination).is_ok_and(|path| path == clip.path) {
        return Err("Choose a different filename to preserve the original recording.".into());
    }
    let pending = PendingOutput::new(destination)?;
    let output = pending.scratch.0.join(Path::new("clip").with_extension(extension));
    run(helper, |command| {
        command.arg(operation);
        clip.args(command);
        command.arg(&output);
    })?;
    pending.save(&output)
}

#[tauri::command]
pub async fn bandroom_cut_clip(clip: Clip, name: String, kind: String, window: WebviewWindow, app: AppHandle, store: State<'_, MediaStore>) -> Result<Recording, String> {
    workshop(&window)?;
    let (operation, extension, _) = clip_format(&kind, None)?;
    let name = clip_name(&name, extension)?;
    let directory = store.clip_directory().map_err(|error| error.to_string())?;
    let tools = tools(&app)?;
    let clip = clip.resolve(&store, &tools, &kind)?;
    let helper = tools.join("WorkshopMerge");
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let address = store.preview_address().map_err(|error| error.to_string())?;
        let id = token().map_err(|error| error.to_string())?;
        let folder = directory.join(&id);
        fs::create_dir(&folder).map_err(|error| error.to_string())?;
        let destination = folder.join(format!("{name}.{extension}"));
        let saved = write_clip(&clip, destination.clone(), &helper, operation, extension).and_then(|_| register(destination, address, &helper, &store));
        if saved.is_err() {
            let _ = fs::remove_dir_all(folder);
        }
        saved
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn bandroom_export_clip(
    clip: Clip,
    name: String,
    kind: String,
    format: Option<String>,
    window: WebviewWindow,
    app: AppHandle,
    store: State<'_, MediaStore>,
) -> Result<Option<String>, String> {
    workshop(&window)?;
    let (operation, extension, label) = clip_format(&kind, format.as_deref())?;
    let tools = tools(&app)?;
    let clip = clip.resolve(&store, &tools, &kind)?;
    let name = clip_name(&name, extension).unwrap_or_else(|_| "Clip".into());
    let Some(destination) = choose_output(&app, &window, "Export clip", label, extension, &name)? else {
        return Ok(None);
    };
    let helper = tools.join("WorkshopMerge");
    tauri::async_runtime::spawn_blocking(move || write_clip(&clip, destination, &helper, operation, extension).map(Some)).await.map_err(|error| error.to_string())?
}
