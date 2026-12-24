//! The Swift actor owns one Synth and pulls one 80 ms frame at a time.
//! Keep the upstream workers' bounded backpressure and join them on drop.
use ptts::synth::{DeviceKind, Quant, SpeechStream, Synth, SynthBuilder};
use std::{
    ffi::{c_char, CStr},
    panic::{catch_unwind, AssertUnwindSafe},
    path::Path,
    ptr,
};

fn load(
    dir: &Path,
    language: &str,
    bundled: bool,
    voice: Option<&str>,
) -> Result<Synth, Box<dyn std::error::Error>> {
    xn::set_num_threads(4);
    let config = ptts::checkpoint::read_config(&dir.join("config.json"))?;
    if !config.languages.iter().any(|code| code == language) {
        return Err("Unsupported checkpoint language".into());
    }
    let built_in = !config.voices.is_empty();
    if let Some(name) = voice {
        if bundled || !config.voices.iter().any(|v| v.name == name) {
            return Err("Unknown built-in voice".into());
        }
    }
    let mut builder = SynthBuilder::new(
        config,
        dir.join("model.q8.gguf"),
        language.parse::<ptts::preprocess::Normalize>()?,
    )
    .tokenizer_file(dir.join("tokenizer.json"))
    .device(DeviceKind::Cpu)
    .quant(Quant::Q80)
    .seed(42);
    if let Some(name) = voice {
        builder = builder.voice(name);
    } else if bundled {
        builder = builder
            .add_voice("Toby", dir.join("voices/Toby.safetensors"))
            .voice("Toby");
    } else if !built_in {
        let voice = dir.join("default-voice.safetensors");
        if voice.is_file() {
            builder = builder.add_voice("default", voice).voice("default");
        }
    }
    let synth = builder.build()?;
    if synth.sample_rate() != 24000 {
        return Err("Unexpected sample rate".into());
    }
    Ok(synth)
}

fn handle<T>(create: impl FnOnce() -> Option<T>) -> *mut T {
    catch_unwind(AssertUnwindSafe(create))
        .ok()
        .flatten()
        .map_or(ptr::null_mut(), |object| Box::into_raw(Box::new(object)))
}

/// # Safety
/// `path` and `language` must be NUL-terminated UTF-8 for a verified model.
/// `voice` is a NUL-terminated UTF-8 built-in name or null for the model default.
#[no_mangle]
pub unsafe extern "C" fn toby_load(
    path: *const c_char,
    language: *const c_char,
    bundled: u8,
    voice: *const c_char,
) -> *mut Synth {
    handle(|| {
        let dir = Path::new(CStr::from_ptr(path).to_str().ok()?);
        let language = CStr::from_ptr(language).to_str().ok()?;
        let voice = if voice.is_null() {
            None
        } else {
            Some(CStr::from_ptr(voice).to_str().ok()?)
        };
        load(dir, language, bundled != 0, voice).ok()
    })
}

pub struct Stream {
    upstream: SpeechStream,
    remaining: std::vec::IntoIter<f32>,
}

/// # Safety
/// Use a live model and NUL-terminated UTF-8 prompt, one stream at a time.
#[no_mangle]
pub unsafe extern "C" fn toby_start(model: *const Synth, text: *const c_char) -> *mut Stream {
    handle(|| {
        Some(Stream {
            upstream: (*model).stream(CStr::from_ptr(text).to_str().ok()?).ok()?,
            remaining: Default::default(),
        })
    })
}

/// # Safety
/// Exclusive access to a live stream and `capacity` writable floats.
#[no_mangle]
pub unsafe extern "C" fn toby_next(stream: *mut Stream, output: *mut f32, capacity: u32) -> i32 {
    catch_unwind(AssertUnwindSafe(|| {
        let stream = &mut *stream;
        // The postprocessor may emit no samples or flush multiple frames.
        while stream.remaining.len() == 0 {
            match stream.upstream.next() {
                None => return 0,
                Some(Ok(frame)) => stream.remaining = frame.into_iter(),
                Some(Err(_)) => return -1,
            }
        }
        let count = stream.remaining.len().min(capacity as usize);
        for (i, sample) in stream.remaining.by_ref().take(count).enumerate() {
            if !sample.is_finite() {
                return -1;
            }
            output.add(i).write(sample);
        }
        count as i32
    }))
    .unwrap_or(-1)
}

/// # Safety
/// Consume a live handle from toby_start exactly once.
#[no_mangle]
pub unsafe extern "C" fn toby_stop(stream: *mut Stream) {
    drop(Box::from_raw(stream));
}

/// # Safety
/// Consume a live handle from toby_load exactly once after all streams stop.
#[no_mangle]
pub unsafe extern "C" fn toby_free(model: *mut Synth) {
    drop(Box::from_raw(model));
}
