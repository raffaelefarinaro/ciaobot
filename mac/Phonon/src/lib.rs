//! The Swift actor owns one Synth and pulls one 80 ms frame at a time.
//! Keep the upstream workers' bounded backpressure and join them on drop.
use ptts::synth::{DeviceKind, Quant, SpeechStream, Synth, SynthBuilder};
use std::{
    ffi::{c_char, CStr},
    panic::{catch_unwind, AssertUnwindSafe},
    path::Path,
    ptr,
};

fn load(dir: &Path) -> Result<Synth, Box<dyn std::error::Error>> {
    xn::set_num_threads(4);
    let config = ptts::checkpoint::read_config(&dir.join("config.json"))?;
    let synth = SynthBuilder::new(
        config,
        dir.join("model.q8.gguf"),
        "en".parse::<ptts::preprocess::Normalize>()?,
    )
    .tokenizer_file(dir.join("tokenizer.json"))
    .device(DeviceKind::Cpu)
    .quant(Quant::Q80)
    .add_voice("Toby", dir.join("voices/Toby.safetensors"))
    .voice("Toby")
    .seed(42)
    .build()?;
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
/// `path` must be a valid NUL-terminated path to the verified model.
#[no_mangle]
pub unsafe extern "C" fn toby_load(path: *const c_char) -> *mut Synth {
    handle(|| load(Path::new(CStr::from_ptr(path).to_str().ok()?)).ok())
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
