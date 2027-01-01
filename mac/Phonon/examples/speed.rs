//! Time the decoder exactly as the apps load it. On a quiet machine, from mac/Phonon:
//! cargo run --locked --release --target-dir ../.build/toby --example speed -- MODEL_DIR [LANGUAGE]
#[allow(dead_code)]
#[path = "../src/lib.rs"]
mod toby;

use std::{
    ffi::CString,
    ptr,
    time::{Duration, Instant},
};

const RUNS: usize = 15;
const PROMPTS: [(&str, &str); 3] = [
    ("short", "Done. The tests pass."),
    ("medium", "I checked the calendar and moved the review to Thursday at ten, so the morning stays free for writing."),
    ("long", "The build finished without errors, but two browser tests failed. The first cuts off a long title on a narrow screen. The second leaves a queued message visible after it was sent. Neither blocks the release, so I would fix them this week and ship the update today."),
];

fn median(mut values: Vec<f64>) -> (f64, f64) {
    values.sort_by(f64::total_cmp);
    (values[values.len() / 2], values[(values.len() * 9).div_ceil(10) - 1])
}

fn main() {
    let mut args = std::env::args().skip(1);
    let dir = args.next().expect("model directory");
    let language = CString::new(args.next().unwrap_or("en".into())).unwrap();
    let bundled = std::path::Path::new(&dir).join("voices/Toby.safetensors").is_file();
    let path = CString::new(dir).unwrap();

    let start = Instant::now();
    let model = unsafe { toby::toby_load(path.as_ptr(), language.as_ptr(), bundled as u8, ptr::null()) };
    assert!(!model.is_null(), "model did not load");
    println!("load {:.0} ms", start.elapsed().as_secs_f64() * 1000.0);

    for (name, prompt) in PROMPTS {
        let prompt = CString::new(prompt).unwrap();
        let (mut first, mut speed, mut seconds) = (vec![], vec![], 0.0);
        for run in 0..=RUNS {
            let mut buffer = [0f32; 1920];
            let (start, mut heard, mut samples) = (Instant::now(), Duration::ZERO, 0);
            let stream = unsafe { toby::toby_start(model, prompt.as_ptr()) };
            assert!(!stream.is_null(), "stream did not start");
            loop {
                let count = unsafe { toby::toby_next(stream, buffer.as_mut_ptr(), 1920) };
                assert!(count >= 0, "decoder failed");
                if count == 0 {
                    break;
                }
                if samples == 0 {
                    heard = start.elapsed();
                }
                samples += count;
            }
            let total = start.elapsed().as_secs_f64();
            unsafe { toby::toby_stop(stream) };
            seconds = samples as f64 / 24000.0;
            if run > 0 {
                // The first run only warms up caches.
                first.push(heard.as_secs_f64() * 1000.0);
                speed.push(seconds / total);
            }
        }
        let ((first, slow), (speed, _)) = (median(first), median(speed));
        println!("{name}: first audio {first:.0} ms (p90 {slow:.0}), {speed:.1}x real time, {seconds:.1} s of audio");
    }
    unsafe { toby::toby_free(model) };
}
