//! The Google Drive transfer agent on its own, for tests (the app runs it as `minivault --drive-agent`).
fn main() {
    let args: Vec<String> = std::env::args().collect();
    std::process::exit(minivault_core::drive_agent::main_with_args(&args));
}
