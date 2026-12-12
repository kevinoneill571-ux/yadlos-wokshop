//! The workshop window uses the same renderer and preset controls as Visual Flow.
//! Audio and frames are carried in Tauri's local binary IPC.

use crate::{App, bench};
use std::sync::mpsc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri::ipc::{InvokeBody, Request, Response};

pub const LABEL: &str = "band-room";
pub const NAME: &str = "Yadlo's Workshop";
pub const AUDIO_LEASE: Duration = Duration::from_millis(350);
const SAMPLE_COUNT: usize = engine::audio::FFT_SIZE;

pub struct ClipAudio {
    pub received: Instant,
    pub rate: f32,
    pub samples: [f32; SAMPLE_COUNT],
}

impl ClipAudio {
    fn parse(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() != 4 + SAMPLE_COUNT * 4 {
            return Err("Expected one clip audio window".into());
        }
        let rate = u32::from_le_bytes(bytes[..4].try_into().unwrap());
        if !(8_000..=192_000).contains(&rate) {
            return Err("Unsupported clip sample rate".into());
        }
        let mut samples = [0.0; SAMPLE_COUNT];
        for (sample, payload) in samples.iter_mut().zip(bytes[4..].chunks_exact(4)) {
            let value = f32::from_le_bytes(payload.try_into().unwrap());
            *sample = if value.is_finite() { value.clamp(-1.0, 1.0) } else { 0.0 };
        }
        Ok(Self { received: Instant::now(), rate: rate as f32, samples })
    }
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("band-room.html".into())).title(NAME).inner_size(1170.0, 900.0).min_inner_size(480.0, 540.0).center().build()?.set_focus()
}

pub(crate) fn workshop(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == LABEL { Ok(()) } else { Err("This command belongs to the workshop window".into()) }
}

#[tauri::command]
pub fn bandroom_open_controls(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    workshop(&window)?;
    let controls = app.get_webview_window("main").ok_or("Visual Flow controls are unavailable")?;
    controls.show().map_err(|error| error.to_string())?;
    controls.unminimize().map_err(|error| error.to_string())?;
    controls.set_focus().map_err(|error| error.to_string())
}

#[tauri::command]
pub fn bandroom_audio_mode(active: bool, window: WebviewWindow, app: State<App>) -> Result<(), String> {
    workshop(&window)?;
    app.commands()?.send(bench::Cmd::WorkshopAudioMode(active)).map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn bandroom_audio(window: WebviewWindow, request: Request<'_>, app: State<'_, App>) -> Result<(), String> {
    workshop(&window)?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Clip audio requires a binary packet".into());
    };
    let packet = ClipAudio::parse(bytes)?;
    let (tx, rx) = mpsc::channel();
    app.commands()?.send(bench::Cmd::WorkshopAudio(Box::new(packet), tx)).map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(Duration::from_millis(500)).map_err(|error| error.to_string())).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn bandroom_frame(window: WebviewWindow, app: State<'_, App>) -> Result<Response, String> {
    workshop(&window)?;
    let (tx, rx) = mpsc::channel();
    app.commands()?.send(bench::Cmd::WorkshopSnapshot(tx)).map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let picture = rx.recv_timeout(Duration::from_millis(900)).map_err(|error| error.to_string())?;
        let mut bytes = Vec::new();
        if let Some((width, height, rgba)) = picture {
            bytes.reserve(8 + rgba.len());
            bytes.extend_from_slice(&width.to_le_bytes());
            bytes.extend_from_slice(&height.to_le_bytes());
            bytes.extend_from_slice(&rgba);
        }
        Ok(Response::new(bytes))
    })
    .await
    .map_err(|error| error.to_string())?
}
