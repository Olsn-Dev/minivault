//! Writing the small JSON files in the userData folder the way 1.x does: a `.tmp` file first,
//! then a rename, so a crash never leaves half a file.
use std::fs;
use std::io::Write;
use std::path::Path;

/// `fs.writeFileSync(tmp, text); fs.renameSync(tmp, file)` (settings.ts).
pub fn write_atomic(file: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = tmp_of(file);
    fs::write(&tmp, text)?;
    fs::rename(&tmp, file)
}

/// The same, readable only by the user (mode 0600), then chmod again in case the file existed
/// (token-store.ts, google-store.ts). On Windows the AppData folder is private to the user.
pub fn write_private(file: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = tmp_of(file);
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(&tmp)?.write_all(text.as_bytes())?;
    fs::rename(&tmp, file)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Not supported on every file system; the folder is private to the user anyway.
        let _ = fs::set_permissions(file, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// `fs.rmSync(file, { force: true })`.
pub fn remove(file: &Path) {
    let _ = fs::remove_file(file);
}

fn tmp_of(file: &Path) -> std::path::PathBuf {
    let mut s = file.as_os_str().to_owned();
    s.push(".tmp");
    s.into()
}
