//! visual[flow]: the player in a webview, the bench drawn natively under it, and
//! in live mode the output full screen on a display of its own. Built with the
//! `lab` feature, the page is the editor too ([`editor`]).

mod access;
mod actions;
mod audio;
mod bandroom;
mod bench;
#[cfg(feature = "dev-bridge")]
mod bridge;
mod camera;
mod catalog;
mod crash;
#[cfg(target_os = "macos")]
mod dev;
#[cfg(feature = "lab")]
mod editor;
mod fx;
mod leaving;
mod library;
mod link;
mod listen;
mod menu;
mod output;
mod pack;
mod playlists;
mod preview;
mod quality;
mod query;
mod resume;
mod settings;
mod tap;
mod testsound;
mod tune;
mod updater;
mod userlib;
mod workshop_dig;
mod workshop_media;

/// The page's commands: the player's, then `lab`'s (the editor's, from
/// [`editor`]) as given.
macro_rules! commands {
    ($($lab:ident),* $(,)?) => {
        tauri::generate_handler![
            bandroom::bandroom_open_controls,
            bandroom::bandroom_audio_mode,
            bandroom::bandroom_audio,
            bandroom::bandroom_frame,
            workshop_media::bandroom_pick_recordings,
            workshop_media::bandroom_restore_recordings,
            workshop_media::bandroom_remove_recording,
            workshop_media::bandroom_pick_effects_video,
            workshop_dig::bandroom_dig_open,
            workshop_dig::bandroom_dig_clip,
            workshop_dig::bandroom_dig_open_link,
            workshop_media::bandroom_clip_artwork,
            workshop_media::bandroom_plan_auto_cut,
            workshop_media::bandroom_merge,
            workshop_media::bandroom_merge_for_effects,
            workshop_media::bandroom_cut_clip,
            workshop_media::bandroom_export_clip,
            workshop_media::bandroom_overlay_begin,
            workshop_media::bandroom_overlay_append,
            workshop_media::bandroom_overlay_cancel,
            workshop_media::bandroom_overlay_finish,
            camera::camera_begin,
            camera::camera_submit,
            camera::camera_end,
            library::presets,
            library::open,
            catalog::library_index,
            userlib::library_data,
            userlib::library_set,
            preview::place_bench,
            preview::stats,
            preview::hover_preview,
            preview::hover_frame,
            listen::inputs,
            listen::audio_sources,
            listen::listen_to,
            listen::listening,
            listen::levels,
            audio::audio_status,
            audio::choose_audio_lane,
            actions::act,
            actions::fx_state,
            actions::playlists,
            actions::playlist_create,
            actions::playlist_rename,
            actions::playlist_delete,
            actions::playlist_add,
            actions::playlist_remove,
            actions::playlist_move_item,
            actions::playlist_move,
            actions::playlist_settings,
            actions::playlist_set_query,
            actions::smart_playlist_save,
            actions::playlist_export,
            actions::save_file,
            actions::playlist_import,
            actions::deck_items,
            actions::recently_played,
            resume::resume_state,
            resume::presets_failed,
            quality::quality_get,
            quality::quality_set,
            access::reduced_motion,
            access::reduced_motion_set,
            access::flash_warning_understood,
            access::flash_warning_understand,
            crash::crash_reports,
            crash::crash_report_open,
            crash::crash_reports_enabled,
            crash::crash_reports_enable,
            output::start_preset,
            output::live_start,
            output::displays,
            output::output_open,
            output::output_close,
            output::output_status,
            output::output_leaving,
            output::output_render,
            output::output_set_render,
            link::link_state,
            link::link_enable,
            link::link_set_one,
            link::link_nudge,
            link::link_reset_one,
            link::link_sync,
            pack::pack_status,
            pack::pack_download,
            pack::pack_add,
            settings::first_run,
            settings::first_run_done,
            settings::settings_problems,
            updater::update_check,
            updater::update_install,
            updater::update_channel,
            updater::update_channel_set,
            testsound::test_sound,
            $(editor::$lab,)*
        ]
    };
}

use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::mpsc::Sender;
use std::sync::Mutex;
use tauri::Manager;

struct App {
    bench: Mutex<Option<bench::Thread>>,
    ring: listen::Ring,
    listening: Mutex<Option<listen::Listening>>,
    audio: audio::Runtime,
    library: PathBuf,
    /// The open preset's seed, kept so an edit reruns it with the same randomness.
    seed: AtomicU64,
}

impl App {
    /// The bench's command channel, once it has started.
    fn commands(&self) -> Result<Sender<bench::Cmd>, String> {
        self.bench.lock().unwrap().as_ref().map(|b| b.commands.clone()).ok_or_else(|| "the bench has not started".into())
    }

    /// Tell the bench `cmd`, if it is there to hear it.
    fn send(&self, cmd: bench::Cmd) {
        if let Ok(commands) = self.commands() {
            let _ = commands.send(cmd);
        }
    }

    /// Send the bench the command `make` builds around a reply channel, and wait
    /// for the reply. The bench's lock is let go before waiting.
    fn ask<T>(&self, make: impl FnOnce(Sender<T>) -> bench::Cmd) -> Result<T, String> {
        let commands = self.commands()?;
        let (tx, rx) = std::sync::mpsc::channel();
        commands.send(make(tx)).map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())
    }
}

fn main() {
    // First, so a crash anywhere after is caught (#102).
    crash::install();
    let library = engine::preset::pack_dir();
    let deck = actions::Deck::new(playlists::Store::open(playlists::default_file(), library.clone()));
    #[cfg(target_os = "macos")]
    let headless = dev::headless();
    let builder = tauri::Builder::default().plugin(tauri_plugin_opener::init()).plugin(tauri_plugin_dialog::init());
    // Headless (`VISUALS_HEADLESS`): never take focus from the app in front.
    #[cfg(target_os = "macos")]
    let builder = builder.activate_ignoring_other_apps(!headless);
    #[cfg(feature = "lab")]
    let builder = builder.invoke_handler(commands!(apply, set_value, set_previews, previews, default_shader));
    #[cfg(not(feature = "lab"))]
    let builder = builder.invoke_handler(commands!());
    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut app = builder
        .manage(App { bench: Mutex::new(None), ring: listen::ring(), listening: Mutex::new(None), audio: Default::default(), library, seed: AtomicU64::new(1) })
        .manage(workshop_media::MediaStore::default())
        .manage(workshop_dig::DigHost::default())
        .manage(deck)
        .manage(userlib::Store::open(userlib::default_file()))
        .register_asynchronous_uri_scheme_protocol(catalog::SCHEME, |ctx, request, responder| {
            // Off the main thread, so a grid asking for many thumbnails doesn't stall it.
            let app = ctx.app_handle().clone();
            std::thread::spawn(move || responder.respond(catalog::serve(&app, &request)));
        })
        .setup(move |app| {
            crash::start(app.handle());
            menu::install(app)?;
            if let Some(starter) = pack::starter(app.handle()) {
                app.state::<actions::Deck>().store.lock().unwrap().add_folder(starter);
            }
            pack::start(app.handle());
            actions::start_auto(app.handle().clone());
            link::start(app.handle().clone());
            updater::start(app.handle().clone());
            // The 0.9 lanes' own start-up: the quality (#101), reduced motion (#100), and
            // reopening where the show was (#99).
            quality::start(app.handle());
            access::start(app.handle());
            resume::start(app.handle());
            #[cfg(not(target_os = "macos"))]
            app.get_webview_window("main").expect("main window").show()?;
            #[cfg(target_os = "macos")]
            {
                // Keep the controls window hidden until Workshop opens it. The
                // bench uses its surface for rendering the embedded preview.
                let window = app.get_webview_window("main").expect("main window");
                dev::size(&window);
                dev::frost(&window);
                if headless {
                    window.with_webview(|webview| {
                        let mtm = objc2::MainThreadMarker::new().expect("main thread");
                        // SAFETY: tauri hands over the live WKWebView and NSWindow, on the main thread.
                        unsafe {
                            dev::keep_drawing(webview.inner());
                            dev::park(mtm, &*(webview.ns_window() as *const objc2_app_kit::NSWindow));
                        }
                    })?;
                }
                let instance = wgpu::Instance::default();
                let surface = unsafe { bench::view::create(window.ns_window()?, &instance) };
                let state = app.state::<App>();
                output::init(app.handle().clone(), instance.clone());
                let effects = app.state::<actions::Deck>().fx.clone();
                dev::send_fx(app.handle());
                let thread = bench::start(instance, surface, (1, 1), state.ring.clone(), effects);
                *state.bench.lock().unwrap() = Some(thread);
                // The opt-in camera experiment must never resume a saved microphone or system-audio source.
                if !(cfg!(feature = "dev-bridge") && std::env::var("VISUALS_CAMERA_LAB").as_deref() == Ok("1")) {
                    listen::start(app.handle());
                }
                dev::capture(app.handle());
            }
            // `npm run dev`: the page in a browser, over a local bridge (`VISUALS_BRIDGE`).
            #[cfg(feature = "dev-bridge")]
            bridge::start(app.handle())?;
            #[cfg(target_os = "macos")]
            if !headless {
                bandroom::create(app.handle())?;
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("visual[flow]");
    // Headless: no Dock icon or menu bar, and the app can't be made active.
    #[cfg(target_os = "macos")]
    if headless {
        app.set_activation_policy(tauri::ActivationPolicy::Prohibited);
    }
    #[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
    app.run(|app, event| match event {
        // ⌘W hides the controls window so the bench can keep rendering.
        #[cfg(target_os = "macos")]
        tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::CloseRequested { api, .. }, .. } if label == "main" => {
            api.prevent_close();
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.hide();
            }
        }
        tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::CloseRequested { api, .. }, .. } if label == bandroom::LABEL => {
            api.prevent_close();
            app.exit(0);
        }
        tauri::RunEvent::Exit => {
            app.state::<workshop_dig::DigHost>().close();
            app.state::<workshop_media::MediaStore>().close_session();
        }
        tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::Destroyed, .. } if label == bandroom::LABEL => {
            app.state::<App>().send(bench::Cmd::WorkshopAudioMode(false));
            app.state::<workshop_media::MediaStore>().close_overlay();
        }
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => {
            if let Some(w) = app.get_webview_window(bandroom::LABEL) {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }
        _ => {}
    });
}
